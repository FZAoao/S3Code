/**
 * S3Code — transcript renderer.
 *
 * Consumes agent bus events and paints the terminal. It is deliberately the
 * only module that writes to stdout during a turn, so the output stays
 * consistent when new event types are added.
 */

import { glyphs, Theme } from "./theme.js";
import type { AgentBus } from "../core/events.js";
import type { ToolCall } from "../core/types.js";

export interface RendererOptions {
  theme: Theme;
  verbose: boolean;
  showReasoning: boolean;
}

interface ToolLine {
  name: string;
  detail: string;
}

const TOOL_VERB: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Update",
  ls: "List",
  glob: "Find",
  grep: "Search",
  bash: "Bash",
  todo: "Todo",
  delete: "Delete",
};

export class Renderer {
  private readonly theme: Theme;
  private readonly verbose: boolean;
  private readonly showReasoning: boolean;
  private readonly disposers: Array<() => void> = [];
  private streaming = false;
  private reasoningBuffer = "";
  private textBuffer = "";
  private toolStart = 0;
  private spinnerTimer: NodeJS.Timeout | undefined;
  private spinnerFrame = 0;
  private lastToolLine: ToolLine | undefined;

  constructor(private readonly bus: AgentBus, options: RendererOptions) {
    this.theme = options.theme;
    this.verbose = options.verbose;
    this.showReasoning = options.showReasoning;
  }

  attach(): void {
    const t = this.theme;
    this.disposers.push(
      this.bus.on("turn:start", () => this.clearSpinner()),
      this.bus.on("assistant:reasoning", ({ text }) => {
        if (!this.showReasoning) return;
        this.reasoningBuffer += text;
        this.clearSpinner();
        process.stdout.write(t.gray(text));
      }),
      this.bus.on("assistant:text", ({ text }) => {
        this.clearSpinner();
        if (!this.streaming) {
          this.streaming = true;
          this.textBuffer = "";
          process.stdout.write("\n" + t.bold(t.cyan("s3code")) + t.gray(" › ") + "");
        }
        this.textBuffer += text;
        process.stdout.write(text);
      }),
      this.bus.on("tool:start", ({ call, parsed }) => {
        this.endStream();
        this.clearSpinner();
        const verb = TOOL_VERB[call.name] ?? call.name;
        const detail = summarizeToolInput(call.name, parsed);
        this.lastToolLine = { name: call.name, detail };
        this.toolStart = Date.now();
        process.stdout.write(
          "\n" + t.gray(glyphs.vline) + " " + t.bullet("magenta") + " " + t.bold(verb) +
            (detail ? t.gray("(" + detail + ")") : ""),
        );
        if (call.name === "bash") this.startSpinner("running");
        else process.stdout.write("\n");
      }),
      this.bus.on("tool:end", ({ ok, summary, output, images }) => {
        this.stopSpinner();
        const elapsed = Date.now() - this.toolStart;
        const mark = ok ? t.green(glyphs.success) : t.red(glyphs.failure);
        const line = summary ? ` ${mark} ${t.gray(summary)} ${t.gray(`(${formatDuration(elapsed)})`)}` : ` ${mark}`;
        process.stdout.write(`\n  ${t.gray(glyphs.corner)}${line}\n`);
        if (images?.length) {
          for (const image of images) {
            process.stdout.write(
              `     ${t.gray(glyphs.vline)} ${t.cyan(`[image ${image.mediaType}, ${formatBytes(image.bytes)}]`)} ${t.gray(image.caption ?? "")}\n`,
            );
          }
        }
        if (this.verbose && output) {
          const trimmed = output.trim();
          const shown = trimmed.length > 4000 ? trimmed.slice(0, 4000) + "\n… (truncated)" : trimmed;
          for (const line of shown.split("\n")) {
            process.stdout.write(t.gray(`     ${glyphs.vline} `) + t.dim(line) + "\n");
          }
        } else if (!ok && output) {
          const first = output.split("\n").slice(0, 6).join("\n");
          for (const line of first.split("\n")) {
            process.stdout.write(t.gray(`     ${glyphs.vline} `) + t.red(line) + "\n");
          }
        }
      }),
      this.bus.on("tool:denied", ({ reason }) => {
        process.stdout.write(`  ${this.theme.gray(glyphs.corner)} ${this.theme.red("denied")} ${this.theme.gray(reason)}\n`);
      }),
      this.bus.on("notice", ({ message }) => {
        // Notices can arrive mid-stream; start a fresh line if we are printing text.
        if (this.streaming) process.stdout.write("\n");
        process.stdout.write(`  ${this.theme.gray(glyphs.vline)} ${this.theme.dim(message)}\n`);
      }),
      this.bus.on("usage", ({ usage }) => {
        if (!this.verbose) return;
        this.endStream();
        process.stdout.write(
          this.theme.gray(
            `  ${glyphs.vline} tokens in=${usage.promptTokens} out=${usage.completionTokens}\n`,
          ),
        );
      }),
      this.bus.on("error", ({ error }) => {
        this.endStream();
        this.clearSpinner();
        process.stdout.write(`\n${this.theme.red("error: " + error.message)}\n`);
      }),
    );
  }

  private spinnerTimerActive = false;

  private startSpinner(label: string): void {
    const t = this.theme;
    this.clearSpinner();
    if (!t.isInteractive) return; // no cursor control: keep the transcript clean
    this.spinnerTimerActive = true;
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    this.spinnerTimer = setInterval(() => {
      const frame = frames[this.spinnerFrame++ % frames.length]!;
      process.stdout.write(`\r${t.cyan(frame)} ${t.gray(label + "…")}`);
    }, 90);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
      process.stdout.write("\r\u001b[K");
    }
    this.spinnerTimerActive = false;
  }

  private clearSpinner(): void {
    this.stopSpinner();
  }

  endStream(): void {
    if (!this.streaming) return;
    this.streaming = false;
    process.stdout.write("\n");
    this.textBuffer = "";
  }

  get streamedText(): string {
    return this.textBuffer;
  }

  get reasoningText(): string {
    return this.reasoningBuffer;
  }

  reset(): void {
    this.reasoningBuffer = "";
    this.textBuffer = "";
    this.lastToolLine = undefined;
  }

  dispose(): void {
    this.clearSpinner();
    for (const dispose of this.disposers) dispose();
    this.disposers.length = 0;
  }
}

export function summarizeToolInput(
  name: string,
  parsed: Record<string, unknown> | undefined,
): string {
  if (!parsed) return "";
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  switch (name) {
    case "bash": {
      const command = pick("command").replace(/\s+/g, " ");
      return truncate(command, 70);
    }
    case "read":
    case "write":
    case "edit":
    case "delete":
      return truncate(pick("file_path"), 70);
    case "ls":
      return truncate(pick("path") || ".", 40);
    case "glob":
      return truncate(pick("pattern") + (pick("path") ? ` in ${pick("path")}` : ""), 60);
    case "grep":
      return truncate(pick("pattern") + (pick("include") ? ` *.${pick("include")}` : ""), 60);
    case "todo":
      return Array.isArray(parsed.todos) ? `${parsed.todos.length} items` : "";
    default:
      return truncate(JSON.stringify(parsed), 60);
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function truncate(text: string, max: number): string {
  if (!text) return "";
  return text.length > max ? text.slice(0, max - 1) + glyphs.ellipsis : text;
}

export type { ToolCall };
