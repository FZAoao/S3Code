/**
 * S3Code — the agent loop.
 *
 * One `send()` call = one user turn. Inside a turn the loop:
 *   1. streams an assistant message from the provider,
 *   2. executes every tool call it asked for (in order, honouring permissions),
 *   3. feeds the results back and repeats until the model stops asking for
 *      tools or `maxTurns` is reached.
 *
 * Everything observable is published on the bus; the loop itself never writes
 * to stdout.
 */

import type {
  ApprovalHandler,
  Message,
  PermissionRequest,
  PermissionVerdict,
  Provider,
  ToolCall,
  ToolContext,
  ToolResult,
} from "./types.js";
import type { Config } from "./config.js";
import { AgentBus } from "./events.js";
import { Session } from "./session.js";
import { buildCompactionPrompt, buildSystemPrompt } from "./prompt.js";
import { planCompaction, summaryMessage, transcriptForSummary } from "./compaction.js";
import { sessionsDir } from "./config.js";
import type { ToolRegistry } from "../tools/index.js";
import { isSafeCommand } from "../tools/bash.js";

export interface AgentOptions {
  config: Config;
  session: Session;
  provider: Provider;
  registry: ToolRegistry;
  bus?: AgentBus;
  approve: ApprovalHandler;
  /** Called when the conversation exceeds this many estimated tokens. */
  compactThreshold?: number;
}

export interface SendResult {
  text: string;
  turns: number;
  stopReason: "stop" | "max_turns" | "aborted" | "error" | "length";
}

const DEFAULT_COMPACT_THRESHOLD = 140_000;

export class Agent {
  readonly bus: AgentBus;
  readonly session: Session;
  readonly config: Config;
  private readonly provider: Provider;
  private readonly registry: ToolRegistry;
  private readonly approve: ApprovalHandler;
  private readonly toolState: Record<string, unknown> = {};
  private readonly alwaysAllow = new Set<string>();
  private readonly compactThreshold: number;
  /** Set once compaction can no longer shrink the history; avoids retry loops. */
  private compactionExhausted = false;
  private abortController: AbortController | undefined;

  constructor(options: AgentOptions) {
    this.config = options.config;
    this.session = options.session;
    this.provider = options.provider;
    this.registry = options.registry;
    this.bus = options.bus ?? new AgentBus();
    this.approve = options.approve;
    this.compactThreshold = options.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD;
  }

  get signal(): AbortSignal {
    return this.abortController?.signal ?? new AbortController().signal;
  }

  /** Scratch state shared across tool invocations in this session. */
  get toolStateRef(): Record<string, unknown> {
    return this.toolState;
  }

  /**
   * Summarise the oldest part of the conversation with the model.
   * Returns the resulting message count, or undefined when nothing to do.
   */
  async compact(signal?: AbortSignal): Promise<number | undefined> {
    const applied = await this.applyCompaction(signal ?? new AbortController().signal);
    return applied ? this.session.messages.length : undefined;
  }

  abort(): void {
    this.abortController?.abort();
    this.abortController = undefined;
  }

  get busy(): boolean {
    return !!this.abortController;
  }

  /**
   * Run one user turn to completion.
   * `tools: false` runs a text-only turn (used to force a final report).
   */
  async send(userInput: string, options: { tools?: boolean } = {}): Promise<SendResult> {
    if (this.abortController) throw new Error("agent is already running a turn");
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const userMessage: Message = { role: "user", content: userInput };
    this.session.push(userMessage);

    const system = buildSystemPrompt(this.config, { toolNames: this.registry.names() });
    let turns = 0;
    let lastText = "";
    let stopReason: SendResult["stopReason"] = "stop";

    try {
      while (turns < this.config.maxTurns) {
        if (signal.aborted) {
          stopReason = "aborted";
          break;
        }
        turns += 1;
        this.bus.emit("turn:start", { turn: turns });

        await this.maybeCompact(signal);
        const history = this.session.messages;
        const assistant = await this.streamAssistant(history, system, signal, options.tools !== false);

        if (assistant.text) {
          lastText = assistant.text;
          this.bus.emit("assistant:message", { content: assistant.text });
        }
        this.session.addUsage(assistant.usage);
        if (assistant.usage) {
          this.bus.emit("usage", { usage: assistant.usage, total: this.session.usage });
        }

        const message: Message = {
          role: "assistant",
          content: assistant.text || (assistant.toolCalls.length ? null : ""),
          ...(assistant.toolCalls.length ? { toolCalls: assistant.toolCalls } : {}),
          ...(assistant.reasoning ? { reasoning: assistant.reasoning } : {}),
        };
        this.session.push(message);

        if (!assistant.toolCalls.length) {
          stopReason = assistant.finishReason === "length" ? "length" : "stop";
          this.bus.emit("turn:end", { turn: turns, stopReason });
          break;
        }

        const results = await this.runTools(assistant.toolCalls, signal);
        for (const result of results) {
          this.session.push(result);
        }
        this.bus.emit("turn:end", { turn: turns, stopReason: "tool_calls" });

        if (signal.aborted) {
          stopReason = "aborted";
          break;
        }
        if (turns >= this.config.maxTurns) {
          stopReason = "max_turns";
        }
      }
    } catch (error) {
      if (signal.aborted) {
        stopReason = "aborted";
      } else {
        stopReason = "error";
        this.bus.emit("error", { error: error as Error });
        // Roll back the partial assistant output so the next turn starts clean.
        this.session.rewindToLastUser();
      }
    } finally {
      this.abortController = undefined;
    }

    this.bus.emit("done", { reason: stopReason });
    if (this.config.saveSessions && !this.session.save()) {
      this.bus.emit("notice", {
        message: `could not persist the session to ${sessionsDir(this.config.cwd)} (set S3CODE_SAVE_SESSIONS=0 to silence)`,
      });
    }
    return { text: lastText, turns, stopReason };
  }

  private async streamAssistant(
    history: Message[],
    system: string,
    signal: AbortSignal,
    allowTools = true,
  ): Promise<{
    text: string;
    reasoning?: string;
    toolCalls: ToolCall[];
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
    finishReason?: string;
  }> {
    const stream = this.provider.stream({
      model: this.config.model,
      messages: history,
      tools: allowTools ? this.registry.specs() : [],
      system,
      temperature: this.config.temperature,
      maxTokens: this.config.maxTokens,
      signal,
    });

    let text = "";
    let reasoning = "";
    let done: Awaited<ReturnType<typeof collectDone>> | undefined;

    function collectDone(delta: {
      content: string;
      reasoning?: string;
      toolCalls: ToolCall[];
      usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
      finishReason?: string;
    }) {
      return delta;
    }

    for await (const delta of stream) {
      switch (delta.type) {
        case "text":
          text += delta.text;
          this.bus.emit("assistant:text", { text: delta.text });
          break;
        case "reasoning":
          reasoning += delta.text;
          this.bus.emit("assistant:reasoning", { text: delta.text });
          break;
        case "done":
          done = collectDone(delta);
          break;
      }
    }

    return {
      text: done?.content || text,
      ...(done?.reasoning || reasoning ? { reasoning: done?.reasoning || reasoning } : {}),
      toolCalls: done?.toolCalls ?? [],
      ...(done?.usage ? { usage: done.usage } : {}),
      ...(done?.finishReason ? { finishReason: done.finishReason } : {}),
    };
  }

  private async runTools(calls: ToolCall[], signal: AbortSignal): Promise<Message[]> {
    const messages: Message[] = [];
    for (const call of calls) {
      if (signal.aborted) {
        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: "Aborted by the user before this tool ran.",
        });
        continue;
      }
      const tool = this.registry.get(call.name);
      const parsed = parseArguments(call.arguments);

      this.bus.emit("tool:start", { call, parsed: parsed.ok ? parsed.value : undefined });

      if (!tool) {
        const output = `Unknown tool "${call.name}". Available tools: ${this.registry.names().join(", ")}.`;
        this.bus.emit("tool:end", { call, ok: false, output, summary: "unknown tool" });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: output });
        continue;
      }
      if (!parsed.ok) {
        const output = `Invalid JSON arguments: ${parsed.error}. Re-issue the call with valid JSON.`;
        this.bus.emit("tool:end", { call, ok: false, output, summary: "bad arguments" });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: output });
        continue;
      }

      const ctx: ToolContext = {
        cwd: this.config.cwd,
        signal,
        state: this.toolState,
        can: (request) => this.decide(tool.spec.name, request),
        notify: (message) => this.bus.emit("notice", { message }),
      };

      try {
        const result: ToolResult = await tool.run(parsed.value, ctx);
        const images = result.images ?? [];
        this.bus.emit("tool:end", {
          call,
          ok: result.ok,
          ...(result.summary ? { summary: result.summary } : {}),
          output: result.output,
          ...(images.length
            ? {
                images: images.map((image) => ({
                  mediaType: image.mediaType,
                  bytes: Math.ceil((image.data.length * 3) / 4),
                  ...(image.caption ? { caption: image.caption } : {}),
                })),
              }
            : {}),
        });
        messages.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: result.output,
        });
        // Images are attached as a follow-up user message: the tool message
        // itself stays plain text, which every OpenAI-compatible backend
        // accepts, and the model still sees what the tool "looked at".
        if (images.length) {
          messages.push({
            role: "user",
            content: `Images returned by the ${call.name} tool:`,
            parts: [
              { type: "text", text: `Images returned by the ${call.name} tool${images.length > 1 ? ` (${images.length})` : ""}:` },
              ...images.map((image) => ({
                type: "image" as const,
                mediaType: image.mediaType,
                data: image.data,
              })),
            ],
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const hint = (error as { hint?: string }).hint;
        const output = `Tool error: ${message}${hint ? `\nHint: ${hint}` : ""}`;
        this.bus.emit("tool:end", { call, ok: false, output, summary: "error" });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: output });
      }
    }
    return messages;
  }

  /** Map (mode, tool, request) → verdict. */
  private async decide(toolName: string, request: PermissionRequest): Promise<PermissionVerdict> {
    if (this.alwaysAllow.has(toolName)) return "allow";
    const mode = this.config.permissionMode;
    if (mode === "yolo") return "allow";
    if (mode === "auto") {
      if (this.registry.isReadOnly(toolName)) return "allow";
      if (toolName === "todo") return "allow";
      if (toolName === "bash") {
        const command = String((request.preview ?? "").split("\n")[0] ?? "").replace(/^\$\s*/, "");
        if (isSafeCommand(command)) return "allow";
      }
    }
    const verdict = await this.approve(request);
    if (verdict === "always") {
      this.alwaysAllow.add(toolName);
      this.bus.emit("notice", { message: `always allowing ${toolName} for this session` });
      return "allow";
    }
    if (verdict === "deny") {
      this.bus.emit("tool:denied", { call: { id: "", name: toolName, arguments: "" }, reason: request.detail });
      return "deny";
    }
    return "allow";
  }

  /**
   * Compact when the estimated context exceeds the budget. Failures are
   * non-fatal: the turn continues with the history as-is.
   */
  private async maybeCompact(signal: AbortSignal): Promise<void> {
    if (this.compactionExhausted) return;
    if (this.session.estimateTokens() <= this.compactThreshold) return;
    const before = this.session.messages.length;
    try {
      const applied = await this.applyCompaction(signal);
      if (!applied) {
        // Nothing more to fold away: stop retrying on every turn.
        this.compactionExhausted = true;
        return;
      }
      this.bus.emit("notice", {
        message: `context compacted: ${before} → ${this.session.messages.length} messages`,
      });
    } catch (error) {
      this.bus.emit("notice", {
        message: `context compaction failed (${(error as Error).message}); continuing without it`,
      });
    }
  }

  /** Ask the model for a summary of the oldest messages and splice it in. */
  private async applyCompaction(signal: AbortSignal): Promise<boolean> {
    const plan = planCompaction(this.session.messages, { maxTokens: this.compactThreshold });
    this.compactionExhausted = false;
    if (!plan || !plan.toSummarize.length) return false;

    const stream = this.provider.stream({
      model: this.config.model,
      messages: [
        {
          role: "user",
          content: `${buildCompactionPrompt()}\n\n--- transcript ---\n${transcriptForSummary(plan.toSummarize)}`,
        },
      ],
      tools: [],
      temperature: 0.1,
      maxTokens: 1200,
      signal,
    });

    let summary = "";
    for await (const delta of stream) {
      if (delta.type === "text") summary += delta.text;
      if (delta.type === "done") {
        summary = delta.content || summary;
        this.session.addUsage(delta.usage);
      }
    }
    if (!summary.trim()) return false;

    this.session.messages = [summaryMessage(summary), ...plan.toKeep];
    this.session.touch();
    return true;
  }
}

function parseArguments(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const text = (raw ?? "").trim();
  if (!text) return { ok: true, value: {} };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, error: "arguments must be a JSON object" };
    }
    return { ok: true, value: value as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
