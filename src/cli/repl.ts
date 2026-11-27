/**
 * S3Code — interactive REPL.
 *
 * Owns the terminal session: banner, prompt, slash commands, Ctrl+C handling
 * and renderer wiring. All model/tool work is delegated to `Agent`.
 */

import { Theme, glyphs } from "./theme.js";
import { Input, isSigint } from "./input.js";
import { Renderer, formatDuration } from "./renderer.js";
import { createInteractiveApproval } from "./approval.js";
import { SLASH_HELP, HELP_TEXT } from "./args.js";
import { renderMarkdown } from "./markdown.js";
import { Agent } from "../core/agent.js";
import type { Session } from "../core/session.js";
import type { Config } from "../core/config.js";
import type { PermissionMode, Provider } from "../core/types.js";
import type { ToolRegistry } from "../tools/index.js";
import { readTodos, formatTodos, TODO_STATE_KEY } from "../tools/todo.js";
import { namespacedToolName } from "../mcp/bridge.js";

export interface ReplOptions {
  config: Config;
  session: Session;
  provider: Provider;
  registry: ToolRegistry;
  version: string;
  verbose?: boolean;
  showReasoning?: boolean;
}

const MODES: PermissionMode[] = ["auto", "yolo", "plan"];

export class Repl {
  private readonly theme: Theme;
  private readonly input = new Input();
  private readonly renderer: Renderer;
  private readonly agent: Agent;
  private readonly config: Config;
  private readonly session: Session;
  private readonly registry: ToolRegistry;
  private readonly provider: Provider;
  private readonly version: string;
  private verbose: boolean;
  private showReasoning: boolean;
  private cancelArmed = false;

  constructor(options: ReplOptions) {
    this.config = options.config;
    this.session = options.session;
    this.provider = options.provider;
    this.registry = options.registry;
    this.version = options.version;
    this.verbose = options.verbose ?? false;
    this.showReasoning = options.showReasoning ?? false;
    this.theme = new Theme({ color: options.config.color });

    this.agent = new Agent({
      config: this.config,
      session: this.session,
      provider: this.provider,
      registry: this.registry,
      approve: createInteractiveApproval(this.theme, this.input, () => this.config.permissionMode),
    });

    this.renderer = new Renderer(this.agent.bus, {
      theme: this.theme,
      verbose: this.verbose,
      showReasoning: this.showReasoning,
    });
    this.renderer.attach();
  }

  private get themeWidth(): number {
    return Math.min(process.stdout.columns ?? 100, 120);
  }

  printBanner(): void {
    const t = this.theme;
    const lines: string[] = [];
    lines.push("");
    lines.push(
      "  " +
        t.bold(t.cyan("S3Code")) +
        t.gray(` v${this.version}`) +
        t.gray("  ·  terminal coding agent on s3.ink"),
    );
    lines.push(
      "  " +
        t.gray("model ") + t.bold(this.config.model) +
        t.gray("  ·  mode ") + t.bold(this.config.permissionMode) +
        t.gray("  ·  cwd ") + t.gray(this.config.cwd),
    );
    lines.push(t.gray("  /help for commands, Ctrl+C to cancel, Ctrl+D to exit"));
    lines.push("");
    process.stdout.write(lines.join("\n") + "\n");
  }

  async run(): Promise<void> {
    this.printBanner();
    if (this.session.messages.length) {
      process.stdout.write(
        this.theme.gray(`  resumed session ${this.session.id} (${this.session.messages.length} messages)\n\n`),
      );
    }

    for (;;) {
      const prompt = this.theme.bold(this.theme.cyan(glyphs.prompt)) + " ";
      const line = await this.input.readLine(prompt, this.theme.gray("… "));
      if (line === null) break;
      if (isSigint(line)) {
        this.shutdown(0);
      }

      const text = line.trim();
      if (!text) continue;

      if (text.startsWith("/")) {
        const exit = await this.handleSlash(text);
        if (exit) break;
        continue;
      }

      await this.runTurn(text);
    }

    this.shutdown();
  }

  private async runTurn(input: string): Promise<void> {
    this.renderer.reset();
    this.cancelArmed = false;
    const startedAt = Date.now();

    const onSigint = () => {
      if (!this.cancelArmed) {
        this.cancelArmed = true;
        process.stdout.write("\n" + this.theme.yellow("  cancelling… (Ctrl+C again to force quit)") + "\n");
        this.agent.abort();
      } else {
        this.shutdown(130);
      }
    };
    process.on("SIGINT", onSigint);

    try {
      const result = await this.agent.send(input);
      this.renderer.endStream();
      const elapsed = Date.now() - startedAt;
      if (result.stopReason === "aborted") {
        process.stdout.write(this.theme.yellow(`\n  turn cancelled after ${formatDuration(elapsed)}\n`));
      } else if (result.stopReason === "max_turns") {
        process.stdout.write(
          this.theme.yellow(
            `\n  stopped: reached max turns (${this.config.maxTurns}). Ask me to continue.\n`,
          ),
        );
      } else if (result.stopReason === "length") {
        process.stdout.write(this.theme.yellow(`\n  stopped: output token limit reached\n`));
      }
      if (this.verbose) {
        const usage = this.session.usage;
        process.stdout.write(
          this.theme.gray(
            `  ${formatDuration(elapsed)} · ${result.turns} turn(s) · tokens ${usage.promptTokens}↑ ${usage.completionTokens}↓\n`,
          ),
        );
      }
      process.stdout.write("\n");
    } finally {
      process.off("SIGINT", onSigint);
      this.renderer.endStream();
      this.renderer.reset();
    }
  }

  /** @returns true when the REPL should exit. */
  private async handleSlash(command: string): Promise<boolean> {
    const t = this.theme;
    const [name, ...rest] = command.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();

    switch ((name ?? "").toLowerCase()) {
      case "exit":
      case "quit":
      case "q":
        return true;

      case "help":
        process.stdout.write("\n" + t.gray(SLASH_HELP) + "\n\n");
        return false;

      case "clear":
        this.session.clear();
        process.stdout.write(t.gray("\n  conversation cleared\n\n"));
        return false;

      case "compact": {
        const before = this.session.messages.length;
        process.stdout.write(t.gray("\n  summarising older messages…\n"));
        const after = await this.agent.compact();
        process.stdout.write(
          t.gray(
            after === undefined
              ? `  nothing to compact (${before} messages)\n\n`
              : `  compacted ${before} → ${after} messages\n\n`,
          ),
        );
        return false;
      }

      case "cost": {
        const u = this.session.usage;
        process.stdout.write(
          "\n" +
            t.gray(`  session ${this.session.id}\n`) +
            t.gray(`  prompt tokens      ${u.promptTokens}\n`) +
            t.gray(`  completion tokens  ${u.completionTokens}\n`) +
            t.gray(`  total              ${u.totalTokens}`) +
            t.gray(`\n  context estimate   ~${this.session.estimateTokens()} tokens\n\n`),
        );
        return false;
      }

      case "model": {
        if (!arg) {
          process.stdout.write(t.gray(`\n  model: ${this.config.model}\n\n`));
          return false;
        }
        this.config.model = arg;
        this.session.model = arg;
        process.stdout.write(t.gray(`\n  model → ${arg}\n\n`));
        return false;
      }

      case "mode": {
        if (!arg) {
          process.stdout.write(t.gray(`\n  mode: ${this.config.permissionMode} (auto|yolo|plan)\n\n`));
          return false;
        }
        const next = arg.toLowerCase() as PermissionMode;
        if (!MODES.includes(next)) {
          process.stdout.write(t.red(`\n  unknown mode: ${arg}\n\n`));
          return false;
        }
        this.config.permissionMode = next;
        process.stdout.write(t.gray(`\n  mode → ${next}\n\n`));
        return false;
      }

      case "tools": {
        const lines = this.registry.specs().map((spec) => {
          const ro = this.registry.isReadOnly(spec.name) ? t.gray(" [read-only]") : "";
          return "  " + t.bold(spec.name) + ro + "\n    " + t.gray(firstLine(spec.description));
        });
        process.stdout.write("\n" + lines.join("\n") + "\n\n");
        return false;
      }

      case "todos": {
        const todos = readTodos(this.agent.toolStateRef);
        process.stdout.write("\n" + t.gray(formatTodos(todos)) + "\n\n");
        return false;
      }

      case "verbose":
        this.verbose = !this.verbose;
        process.stdout.write(t.gray(`\n  verbose ${this.verbose ? "on" : "off"}\n\n`));
        return false;

      case "reasoning":
        this.showReasoning = !this.showReasoning;
        process.stdout.write(t.gray(`\n  reasoning ${this.showReasoning ? "on" : "off"}\n\n`));
        return false;

      case "mcp": {
        const servers = this.config.mcpDisabled ? [] : this.config.mcpServers;
        const bridged = this.registry.names().filter((n) => n.startsWith("mcp__"));
        const lines: string[] = [];
        if (!servers.length) lines.push("  no MCP servers configured (see .s3code.json → mcpServers)");
        for (const server of servers) {
          const own = bridged.filter((n) => n.startsWith(namespacedToolName(server.prefix ?? server.name, "")));
          lines.push(`  ${t.bold(server.name)} ${t.gray(server.command + " " + (server.args ?? []).join(" "))}`);
          lines.push(t.gray(`    ${own.length ? own.map((n) => n.split("__").slice(2).join("__")).join(", ") : "no tools (server failed to start?)"}`));
        }
        process.stdout.write("\n" + lines.join("\n") + "\n\n");
        return false;
      }

      case "save": {
        const file = this.session.save();
        process.stdout.write(t.gray(`\n  ${file ? `saved → ${file}` : "save failed"}\n\n`));
        return false;
      }

      case "cwd":
        process.stdout.write(t.gray(`\n  ${this.config.cwd}\n\n`));
        return false;

      default:
        process.stdout.write(t.red(`\n  unknown command: /${name ?? ""}`) + t.gray("  (try /help)\n\n"));
        return false;
    }
  }

  private shutdown(code = 0): never {
    this.renderer.dispose();
    this.input.close();
    process.stdout.write(this.theme.gray("\n  bye\n"));
    process.exit(code);
  }
}

function firstLine(text: string): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > 110 ? line.slice(0, 109) + "…" : line;
}

export { HELP_TEXT, TODO_STATE_KEY };
