/**
 * S3Code — filesystem helpers shared by the workspace tools.
 *
 * Every tool funnels user/model supplied paths through `resolveInside`, so a
 * model can never silently reach outside the session workspace unless the user
 * configured `extraDirs`.
 */

import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

export class ToolError extends Error {
  readonly hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "ToolError";
    if (hint) this.hint = hint;
  }
}

export function displayPath(cwd: string, absolute: string): string {
  const rel = relative(cwd, absolute);
  if (!rel) return ".";
  return rel.startsWith("..") ? absolute : rel;
}

export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

export function resolveInside(cwd: string, input: string | undefined, extraDirs: string[] = []): string {
  const raw = (input ?? "").trim();
  const candidate = raw ? (isAbsolute(raw) ? normalize(raw) : resolve(cwd, raw)) : cwd;
  const roots = [cwd, ...extraDirs.map((d) => resolve(d))];
  if (roots.some((root) => isInside(root, candidate))) return candidate;
  throw new ToolError(
    `path escapes the workspace: ${raw}`,
    `S3Code only operates inside ${cwd}. Use a relative path, or add the directory to "extraDirs" in .s3code.json.`,
  );
}

export interface WalkEntry {
  path: string;
  absolute: string;
  isDirectory: boolean;
  size: number;
}

const DEFAULT_IGNORES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".DS_Store",
]);

export interface WalkOptions {
  maxEntries?: number;
  maxDepth?: number;
  includeHidden?: boolean;
  ignore?: string[];
}

export async function walk(root: string, cwd: string, options: WalkOptions = {}): Promise<WalkEntry[]> {
  const maxEntries = options.maxEntries ?? 4000;
  const maxDepth = options.maxDepth ?? 12;
  const ignores = new Set([...DEFAULT_IGNORES, ...(options.ignore ?? [])]);
  const results: WalkEntry[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (queue.length) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxEntries) return results;
      const name = entry.name;
      if (ignores.has(name)) continue;
      if (!options.includeHidden && name.startsWith(".")) continue;
      const absolute = join(current.dir, name);
      const isDirectory = entry.isDirectory();
      if (isDirectory) {
        if (current.depth < maxDepth) queue.push({ dir: absolute, depth: current.depth + 1 });
        results.push({ path: displayPath(cwd, absolute), absolute, isDirectory, size: 0 });
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = (await stat(absolute)).size;
        } catch {
          size = 0;
        }
        results.push({ path: displayPath(cwd, absolute), absolute, isDirectory, size });
      }
    }
  }
  return results;
}

/** Convert a glob pattern into an anchored RegExp. Supports `*`, `**`, `?`, `{a,b}`. */
export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  while (i < normalized.length) {
    const char = normalized[i]!;
    if (char === "*") {
      if (normalized[i + 1] === "*") {
        const next = normalized[i + 2];
        if (next === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (char === "{") {
      const end = normalized.indexOf("}", i);
      if (end !== -1) {
        const options = normalized.slice(i + 1, end).split(",");
        out += `(?:${options.map(escapeRegExp).join("|")})`;
        i = end + 1;
        continue;
      }
    }
    out += escapeRegExp(char);
    i += 1;
  }
  out += "$";
  return new RegExp(out);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function truncateLines(text: string, maxLines: number, maxBytes = 200_000): string {
  const lines = text.split(/\r?\n/);
  let out = lines.slice(0, maxLines).join("\n");
  if (out.length > maxBytes) out = out.slice(0, maxBytes);
  if (lines.length > maxLines) {
    out += `\n… (${lines.length - maxLines} more lines truncated)`;
  }
  return out;
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
