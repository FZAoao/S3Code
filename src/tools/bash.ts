/**
 * S3Code — bash tool.
 *
 * Runs a shell command inside the workspace with a hard timeout, a bounded
 * output buffer and an explicit permission prompt. This is the most dangerous
 * tool in the set, so it is never auto-approved in `plan` mode and it always
 * documents the exact command before running.
 */

import { spawn } from "node:child_process";
import type { Tool, ToolResult } from "../core/types.js";
import { ToolError, displayPath, resolveInside } from "./fs-utils.js";

const MAX_OUTPUT = 60_000;

export type CommandRisk = "safe" | "risky";

/** Binaries whose routine invocations are normal agent work. */
const SAFE_BINARIES = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "which", "whoami",
  "cd", "true", "date", "env", "basename", "dirname", "realpath", "test",
  "find", "rg", "grep", "sort", "uniq", "cut", "column", "file", "stat", "tree", "diff",
  "node", "npx", "npm", "pnpm", "yarn", "bun", "deno", "tsc", "tsx", "eslint",
  "prettier", "vitest", "jest", "pytest", "python", "python3", "ruff", "mypy",
  "go", "cargo", "rustc", "make", "cmake", "gcc", "g++", "clang", "java",
  "javac", "mvn", "gradle", "dotnet", "swift", "ruby", "bundle", "rake",
  "git", "gh", "docker", "jq", "awk", "sed", "md5sum", "shasum",
]);

/** Substrings that turn an otherwise safe binary into a destructive one. */
const DANGEROUS = [
  /\brm\b/, /\bsudo\b/, /\bdd\b/, /\bmkfs\b/, /\bshutdown\b/, /\breboot\b/,
  /\bchmod\s+777\b/, /\bkill(all)?\b/, /\bsystemctl\b/, /\bmount\b/,
  /--force\b/, /\s-f\b/, /--hard\b/, /--global\b/, /\s-g\b/,
  /\bpush\b.*--force/, /\bgit\s+clean\s+-\w*f/, /\breset\s+--hard\b/,
  /\bnpm\s+(i|install|add)\b/, /\bpnpm\s+(i|install|add)\b/, /\byarn\s+(add|install)\b/,
  /\bcurl\b/, /\bwget\b/, /\bnc\b/, /\bssh\b/, /\bscp\b/, /\brsync\b/,
  /\bnode\s+(-e|--eval|-p|--print)\b/, /\bpython3?\s+-c\b/, /\bperl\s+-e\b/,
  /\bgit\s+push\b/, /\bgcloud\b/, /\baws\b/, /\bkubectl\b/, /\bterraform\b/,
  /\b(sudo|su|chown|chmod|ln|mv|cp)\b/,
];

/** Segments separated by these operators are each checked on their own. */
const SEGMENT_SPLIT = /(\|\||&&|;|\|)/;

/**
 * Classify a command.
 *
 * `safe` means every segment (split on `;`, `&&`, `||`, `|`) starts with a
 * known binary and none of them carries a destructive flag. Backticks, `$( )`,
 * redirections other than `>/dev/null` and unknown binaries make it `risky`.
 */
export function classifyCommand(command: string): CommandRisk {
  const raw = command.trim().replace(/\s+/g, " ");
  if (!raw) return "risky";
  if (/`|\$\(/.test(raw)) return "risky";

  // Drop the harmless output-suppression redirects before analysing.
  const stripped = raw
    .replace(/[12]?>>?\s*\/dev\/null/g, " ")
    .replace(/[12]?>&\s*[12]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Any remaining redirection writes a file we are not tracking.
  if (/[<>]/.test(stripped)) return "risky";

  const segments = stripped.split(SEGMENT_SPLIT).filter((part) => part.trim() !== "");
  if (!segments.length) return "risky";

  for (const segment of segments) {
    const text = segment.trim();
    if (/^(\|\||&&|;|\|)$/.test(text)) continue; // the operator itself
    const lower = text.toLowerCase();
    if (DANGEROUS.some((re) => re.test(lower))) return "risky";
    const binary = lower.split(" ")[0] ?? "";
    const base = binary.split("/").pop() ?? binary;
    if (!SAFE_BINARIES.has(base)) return "risky";
  }
  return "safe";
}

export function isSafeCommand(command: string): boolean {
  return classifyCommand(command) === "safe";
}

interface RunOutcome {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  truncated: boolean;
}

function runShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<RunOutcome> {
  return new Promise((resolve, reject) => {
    const shell = process.env.SHELL || "/bin/bash";
    const child = spawn(shell, ["-lc", command], {
      cwd,
      env: { ...process.env, S3CODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", onAbort, { once: true });

    const collect = (chunk: Buffer, target: "stdout" | "stderr") => {
      if (stdout.length + stderr.length > MAX_OUTPUT) {
        truncated = true;
        return;
      }
      const text = chunk.toString("utf8");
      if (target === "stdout") stdout += text;
      else stderr += text;
    };

    child.stdout?.on("data", (c: Buffer) => collect(c, "stdout"));
    child.stderr?.on("data", (c: Buffer) => collect(c, "stderr"));

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });

    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code, signal: sig, timedOut, truncated });
    });
  });
}

export function createBashTool(defaultTimeoutMs: number): Tool {
  return {
    spec: {
      name: "bash",
      description:
        "Run a shell command in the workspace and return its output. Use for builds, tests, git and any CLI workflow. Long-running or interactive commands should be avoided.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to execute." },
          description: {
            type: "string",
            description: "Short explanation of why this command is being run.",
          },
          timeout_ms: { type: "number", description: "Timeout in milliseconds (default 120000)." },
          cwd: { type: "string", description: "Working directory relative to the workspace root." },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
    async run(input, ctx): Promise<ToolResult> {
      const command = String(input.command ?? "").trim();
      if (!command) throw new ToolError("command is required");
      const cwd = resolveInside(ctx.cwd, input.cwd === undefined ? "" : String(input.cwd));
      const timeoutMs = Math.max(1000, Math.min(Number(input.timeout_ms ?? defaultTimeoutMs) || defaultTimeoutMs, 600_000));

      const verdict = await ctx.can({
        tool: "bash",
        detail: String(input.description ?? "run a shell command"),
        preview: `$ ${command}\n(cwd: ${displayPath(ctx.cwd, cwd)})`,
      });
      if (verdict === "deny") {
        return { ok: false, output: "User denied running this command.", summary: "denied" };
      }

      const outcome = await runShell(command, cwd, timeoutMs, ctx.signal);
      const parts: string[] = [];
      if (outcome.stdout.trim()) parts.push(outcome.stdout.trimEnd());
      if (outcome.stderr.trim()) parts.push(`[stderr]\n${outcome.stderr.trimEnd()}`);
      if (outcome.timedOut) parts.push(`[timed out after ${timeoutMs}ms]`);
      if (outcome.signal) parts.push(`[killed by ${outcome.signal}]`);
      if (outcome.truncated) parts.push("[output truncated]");
      if (!parts.length) parts.push("(no output)");
      parts.push(`[exit code: ${outcome.code ?? "none"}]`);

      return {
        ok: outcome.code === 0 && !outcome.timedOut,
        summary: outcome.timedOut
          ? "timed out"
          : `exit ${outcome.code ?? "?"}${outcome.truncated ? " (output truncated)" : ""}`,
        output: parts.join("\n\n"),
      };
    },
  };
}