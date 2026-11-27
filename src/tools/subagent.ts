/**
 * S3Code — subagent dispatch.
 *
 * A subagent is a second `Agent` with its own conversation, its own tool set
 * and its own abort signal. The parent only ever sees the final report, which
 * is the point: a subagent can read twenty files and the main conversation
 * pays for one paragraph instead of twenty thousand tokens.
 *
 * Two kinds are exposed:
 *   explore  — read-only, fast, for reconnaissance and question answering
 *   general  — full tool set, for a self-contained implementation task
 */

import { Agent } from "../core/agent.js";
import { AgentBus } from "../core/events.js";
import { Session } from "../core/session.js";
import { ToolRegistry } from "./index.js";
import type { Config } from "../core/config.js";
import type { Provider, Tool, ToolResult } from "../core/types.js";

export type SubagentKind = "explore" | "general";

export interface SubagentResult {
  kind: SubagentKind;
  prompt: string;
  text: string;
  ok: boolean;
  turns: number;
  stopReason: string;
}

export interface SubagentRunnerOptions {
  config: Config;
  provider: Provider;
  /** Parent registry; the runner derives the child registry from it. */
  registry: ToolRegistry;
  /** Maximum number of subagents running at once (default 3). */
  maxConcurrency?: number;
  /** Hard cap on subagent turns (default 25). */
  maxTurns?: number;
  /** Model override for subagents, e.g. a cheaper one. */
  model?: string;
  /** Observe a subagent's activity (tool starts, text). */
  onEvent?: (kind: SubagentKind, event: SubagentBusEvent) => void;
}

export type SubagentBusEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; detail: string }
  | { type: "done"; ok: boolean };

const READ_ONLY_TOOLS = new Set(["read", "ls", "glob", "grep"]);

export class SubagentRunner {
  private readonly options: SubagentRunnerOptions;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly usedNames = new Set<string>();

  constructor(options: SubagentRunnerOptions) {
    this.options = options;
  }

  get concurrency(): number {
    return this.options.maxConcurrency ?? 3;
  }

  get running(): number {
    return this.active;
  }

  /** Create the `subagent` tool bound to this runner. */
  tool(): Tool {
    const runner = this;
    return {
      spec: {
        name: "subagent",
        description:
          "Delegate a self-contained task to a subagent that runs in parallel with its own context. " +
          "Use it to explore a large codebase, answer several independent questions at once, or implement " +
          "an isolated change. The subagent returns only its final report, so ask for exactly what you need. " +
          "`explore` subagents are read-only; `general` subagents can edit files and run commands.",
        parameters: {
          type: "object",
          properties: {
            tasks: {
              type: "array",
              description: "One or more independent tasks; they run concurrently.",
              items: {
                type: "object",
                properties: {
                  name: {
                    type: "string",
                    description: "Short unique label used in progress output, e.g. `auth-flow`.",
                  },
                  prompt: {
                    type: "string",
                    description: "Complete, standalone instructions. The subagent cannot see this conversation.",
                  },
                  kind: {
                    type: "string",
                    enum: ["explore", "general"],
                    description: "explore = read-only reconnaissance (default), general = may modify files.",
                  },
                },
                required: ["prompt"],
              },
            },
          },
          required: ["tasks"],
          additionalProperties: false,
        },
      },
      async run(input, ctx): Promise<ToolResult> {
        const tasks = Array.isArray(input.tasks) ? (input.tasks as Array<Record<string, unknown>>) : [];
        if (!tasks.length) return { ok: false, output: "tasks must be a non-empty array." };
        if (tasks.length > 8) return { ok: false, output: "at most 8 tasks per call." };

        // General subagents can modify files, so they need the same gate as edit.
        const hasGeneral = tasks.some((task) => task.kind === "general");
        const verdict = await ctx.can({
          tool: "subagent",
          detail: `${tasks.length} subagent(s)${hasGeneral ? " (may modify files)" : " (read-only)"}`,
          preview: tasks
            .map((task, index) => `${index + 1}. [${String(task.kind ?? "explore")}] ${String(task.prompt ?? "").slice(0, 160)}`)
            .join("\n"),
        });
        if (verdict === "deny") return { ok: false, output: "User denied subagent dispatch.", summary: "denied" };

        const results = await Promise.all(
          tasks.map((task, index) =>
            runner.run(
              {
                name: typeof task.name === "string" ? task.name : `task-${index + 1}`,
                prompt: String(task.prompt ?? ""),
                kind: task.kind === "general" ? "general" : "explore",
              },
              ctx.signal,
            ),
          ),
        );

        const report = results
          .map(
            (result) =>
              `## Subagent ${result.name} [${result.kind}]${result.ok ? "" : " — FAILED"} ` +
              `(${result.turns} turn(s), ${result.stopReason})\n${result.text || "(no output)"}`,
          )
          .join("\n\n");
        const failures = results.filter((result) => !result.ok).length;
        return {
          ok: failures === 0,
          summary: `${results.length} subagent(s)${failures ? `, ${failures} failed` : ""}`,
          output: report,
        };
      },
    };
  }

  async run(
    task: { name: string; prompt: string; kind: SubagentKind },
    signal: AbortSignal,
  ): Promise<SubagentResult & { name: string }> {
    await this.acquire();
    const name = this.uniqueName(task.name);
    this.options.onEvent?.(task.kind, { type: "tool", name: name, detail: "starting" });
    try {
      const config: Config = {
        ...this.options.config,
        // One extra turn is reserved for the final report request (see below).
        maxTurns: (this.options.maxTurns ?? 25) + 1,
        ...(this.options.model ? { model: this.options.model } : {}),
        // A child never saves sessions of its own and never prompts: it inherits
        // the parent's decision, which was already made for this dispatch.
        saveSessions: false,
        permissionMode: task.kind === "explore" ? "auto" : this.options.config.permissionMode,
      };

      const registry = this.childRegistry(task.kind);
      const bus = new AgentBus();
      bus.on("tool:start", ({ call }) =>
        this.options.onEvent?.(task.kind, { type: "tool", name, detail: call.name }),
      );
      bus.on("assistant:text", ({ text }) => this.options.onEvent?.(task.kind, { type: "text", text }));

      const agent = new Agent({
        config,
        session: new Session({ cwd: this.options.config.cwd, model: config.model }),
        provider: this.options.provider,
        registry,
        bus,
        approve: async () => "allow",
      });

      const result = await agent.send(this.wrapPrompt(task));
      let text = result.text;
      // If the subagent burned its budget on tool calls without ever writing
      // the report, ask once for it with tools disabled. A child that returns
      // nothing is useless to the parent, so this is worth one extra turn.
      if (result.stopReason === "max_turns" && !text.trim()) {
        const followUp = await agent.send(
          "Stop using tools now. Write the final report from what you have already observed, " +
            "using file:line references. If something is unknown, say so explicitly.",
          { tools: false },
        );
        text = followUp.text;
        result.turns += followUp.turns;
      }
      const ok = result.stopReason !== "error" && result.stopReason !== "aborted";
      this.options.onEvent?.(task.kind, { type: "done", ok });
      return {
        name,
        kind: task.kind,
        prompt: task.prompt,
        text,
        ok,
        turns: result.turns,
        stopReason: result.stopReason,
      };
    } finally {
      this.release();
    }
  }

  /** Children get a filtered registry: explore agents cannot mutate anything. */
  private childRegistry(kind: SubagentKind): ToolRegistry {
    const registry = new ToolRegistry();
    for (const spec of this.options.registry.specs()) {
      const tool = this.options.registry.get(spec.name);
      if (!tool) continue;
      // No recursion: subagents cannot spawn subagents.
      if (spec.name === "subagent") continue;
      if (kind === "explore" && !READ_ONLY_TOOLS.has(spec.name)) continue;
      registry.register(tool);
    }
    return registry;
  }

  private wrapPrompt(task: { prompt: string; kind: SubagentKind }): string {
    const boundary =
      task.kind === "explore"
        ? "You have read-only tools (read, ls, glob, grep). Do not attempt to modify anything. " +
          "Investigate and report what you found."
        : "You have the full tool set. Complete the task end-to-end and verify your work.";
    return [
      task.prompt,
      "",
      "---",
      "You are a subagent dispatched by S3Code. You do not see the parent conversation.",
      boundary,
      "Work efficiently: batch independent reads and greps into as few calls as possible instead of one call per question.",
      "You have a limited turn budget. When it is used up you must still answer, so stop investigating once you can answer.",
      "Finish by writing a concise report: findings, file paths with line numbers, and anything the parent must know.",
      "Do not restate the whole task back.",
    ].join("\n");
  }

  private uniqueName(raw: string): string {
    const base = raw.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 24) || "task";
    let name = base;
    let n = 2;
    while (this.usedNames.has(name)) name = `${base}-${n++}`;
    this.usedNames.add(name);
    return name;
  }

  private acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiting.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    const next = this.waiting.shift();
    if (next) next();
  }
}