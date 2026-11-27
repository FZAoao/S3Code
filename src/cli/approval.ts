/**
 * S3Code — permission prompts.
 *
 * Permission semantics:
 *
 *   interactive + auto   reads auto-allow, writes and non-trivial bash ask.
 *   interactive + plan   everything that mutates asks (reads still allowed).
 *   interactive + yolo   never asks.
 *
 *   one-shot + auto      reads auto-allow, workspace file writes, MCP tools and
 *                        the local headless browser are allowed (all explicit
 *                        or scoped to this machine), risky bash is denied — use
 *                        --yolo for full autonomy.
 *   one-shot + plan      reads only; every mutation is denied.
 *   one-shot + yolo      never asks.
 */

import type { ApprovalHandler, PermissionRequest, PermissionVerdict } from "../core/types.js";
import type { Theme } from "./theme.js";
import type { Input } from "./input.js";

export type PermissionMode = "auto" | "yolo" | "plan";

/** Tools that only ever touch files inside the workspace. */
const WRITE_TOOLS = new Set(["write", "edit", "delete"]);

export function createInteractiveApproval(
  theme: Theme,
  input: Input,
  mode: () => PermissionMode,
): ApprovalHandler {
  return async (request: PermissionRequest): Promise<PermissionVerdict> => {
    if (!input.tty) return "deny";
    const lines: string[] = [""];
    lines.push(theme.yellow("⌘ permission required") + theme.gray(`  [${mode()}]`));
    lines.push("  " + theme.bold(request.tool) + theme.gray(" · ") + request.detail);
    if (request.preview) {
      for (const line of request.preview.split("\n").slice(0, 24)) {
        lines.push("    " + theme.dim(line));
      }
    }
    process.stdout.write(lines.join("\n") + "\n");

    const answer = (await input.readLine(theme.green("  allow? ") + theme.gray("[y/N/a=always] ")))
      ?.trim()
      .toLowerCase();
    if (answer === "y" || answer === "yes") return "allow";
    if (answer === "a" || answer === "always") return "always";
    return "deny";
  };
}

export interface NonInteractiveOptions {
  mode: PermissionMode;
  /** Deny every mutating tool (used by `--read-only`). */
  readOnly?: boolean;
  log: (message: string) => void;
}

export function createNonInteractiveApproval(options: NonInteractiveOptions): ApprovalHandler {
  const { mode, log } = options;
  return async (request: PermissionRequest): Promise<PermissionVerdict> => {
    if (mode === "yolo") return "allow";
    if (options.readOnly) {
      log(`denied ${request.tool}: ${request.detail} (read-only session)`);
      return "deny";
    }
    if (mode === "auto" && WRITE_TOOLS.has(request.tool)) {
      // Writing inside the workspace is exactly what a one-shot prompt asked
      // for; the agent already cannot escape `cwd`.
      return "allow";
    }
    if (mode === "auto" && request.tool.startsWith("mcp__")) {
      // The user configured this server explicitly, so its tools are trusted
      // to the same degree as workspace writes. Bash is the only gate left.
      return "allow";
    }
    if (mode === "auto" && request.tool === "browser") {
      // The headless browser runs locally against URLs the agent chose; it is
      // reachable only through workspace tooling. Deny stays available via
      // --plan or --read-only.
      return "allow";
    }
    if (mode === "auto" && request.tool === "bash") {
      // `auto` already let every safe command through upstream; reaching here
      // means the command is risky, so deny it rather than silently running it.
      log(`denied bash: ${request.detail} (risky command; re-run with --yolo to allow it)`);
      return "deny";
    }
    log(
      `denied ${request.tool}: ${request.detail} ` +
        `(one-shot session, mode=${mode}; re-run with --yolo to allow it)`,
    );
    return "deny";
  };
}