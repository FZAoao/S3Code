/**
 * S3Code — file tools: read, write, edit, ls, glob, grep.
 *
 * Design notes:
 *  - `read` returns line-numbered content, matching what `edit` expects.
 *  - `edit` is strict: it refuses ambiguous or missing matches, which is what
 *    keeps a model from silently corrupting a file.
 *  - mutating tools are never `readOnly`, so the permission layer gates them.
 */

import { open, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { Tool, ToolResult } from "../core/types.js";
import {
  ToolError,
  displayPath,
  escapeRegExp,
  formatBytes,
  globToRegExp,
  resolveInside,
  truncateLines,
  walk,
} from "./fs-utils.js";

const MAX_READ_BYTES = 512 * 1024;
const MAX_READ_LINES = 2000;

function numberLines(text: string, startLine: number): string {
  const lines = text.split("\n");
  const width = String(startLine + lines.length).length;
  return lines
    .map((line, index) => `${String(startLine + index).padStart(width, " ")}\t${line}`)
    .join("\n");
}

async function looksBinary(path: string): Promise<boolean> {
  try {
    const handle = await open(path, "r");
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buf, 0, 4096, 0);
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0) return true;
      }
      return false;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

export const readTool: Tool = {
  readOnly: true,
  spec: {
    name: "read",
    description:
      "Read a text file from the workspace. Returns line-numbered content. Supports optional 1-based offset and limit for large files.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path relative to the workspace root." },
        offset: { type: "number", description: "1-based first line to return." },
        limit: { type: "number", description: "Maximum number of lines to return (default 2000)." },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInside(ctx.cwd, String(input.file_path ?? ""));
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new ToolError(`file not found: ${displayPath(ctx.cwd, target)}`);
    if (info.isDirectory()) throw new ToolError(`${displayPath(ctx.cwd, target)} is a directory, use \`ls\``);
    if (info.size > MAX_READ_BYTES) {
      throw new ToolError(
        `file is too large (${formatBytes(info.size)} > ${formatBytes(MAX_READ_BYTES)})`,
        "Use `offset`/`limit` to read a slice, or `grep` to find what you need.",
      );
    }
    if (await looksBinary(target)) {
      throw new ToolError(`${displayPath(ctx.cwd, target)} looks like a binary file`);
    }
    const raw = await readFile(target, "utf8");
    const allLines = raw.split("\n");
    const offset = Math.max(1, Number(input.offset ?? 1) || 1);
    const limit = Math.max(1, Math.min(Number(input.limit ?? MAX_READ_LINES) || MAX_READ_LINES, MAX_READ_LINES));
    const slice = allLines.slice(offset - 1, offset - 1 + limit).join("\n");
    const header =
      offset === 1 && allLines.length <= limit
        ? ""
        : `[showing lines ${offset}-${Math.min(offset + limit - 1, allLines.length)} of ${allLines.length}]\n`;
    const rel = displayPath(ctx.cwd, target);
    return {
      ok: true,
      summary: `read ${rel} (${allLines.length} lines)`,
      output: `${header}${numberLines(slice, offset)}`,
    };
  },
};

export const writeTool: Tool = {
  spec: {
    name: "write",
    description:
      "Create or fully overwrite a text file. Prefer `edit` for small changes to existing files. Parent directories are created automatically.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path relative to the workspace root." },
        content: { type: "string", description: "Complete new file content." },
      },
      required: ["file_path", "content"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInside(ctx.cwd, String(input.file_path ?? ""));
    const content = String(input.content ?? "");
    const rel = displayPath(ctx.cwd, target);
    const existing = await stat(target).catch(() => undefined);
    if (existing?.isDirectory()) throw new ToolError(`${rel} is a directory`);
    const verdict = await ctx.can({
      tool: "write",
      detail: existing ? `overwrite ${rel}` : `create ${rel}`,
      preview: content.length > 4000 ? content.slice(0, 4000) + "\n… (truncated)" : content,
    });
    if (verdict === "deny") return { ok: false, output: "User denied the write.", summary: "denied" };
    await writeFile(target, content, "utf8");
    const lines = content ? content.split("\n").length : 0;
    return {
      ok: true,
      summary: `${existing ? "updated" : "created"} ${rel} (${lines} lines)`,
      output: `Wrote ${formatBytes(Buffer.byteLength(content))} to ${rel} (${lines} lines).`,
    };
  },
};

function applyReplacement(source: string, oldString: string, newString: string, replaceAll: boolean): string {
  if (oldString === newString) throw new ToolError("old_string and new_string are identical");
  const occurrences = source.split(oldString).length - 1;
  if (occurrences === 0) {
    throw new ToolError(
      "old_string was not found in the file",
      "Re-read the file and copy the exact text, including indentation.",
    );
  }
  if (occurrences > 1 && !replaceAll) {
    throw new ToolError(
      `old_string appears ${occurrences} times`,
      "Add surrounding context to make it unique, or pass replace_all: true.",
    );
  }
  return replaceAll ? source.split(oldString).join(newString) : source.replace(oldString, newString);
}

export const editTool: Tool = {
  spec: {
    name: "edit",
    description:
      "Replace an exact string in an existing file. `old_string` must match the file byte-for-byte and be unique unless `replace_all` is true.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path relative to the workspace root." },
        old_string: { type: "string", description: "Exact text to replace." },
        new_string: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace every occurrence (default false)." },
      },
      required: ["file_path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInside(ctx.cwd, String(input.file_path ?? ""));
    const rel = displayPath(ctx.cwd, target);
    const source = await readFile(target, "utf8").catch(() => {
      throw new ToolError(`file not found: ${rel}`);
    });
    const oldString = String(input.old_string ?? "");
    if (!oldString) throw new ToolError("old_string must not be empty");
    const updated = applyReplacement(source, oldString, String(input.new_string ?? ""), input.replace_all === true);
    const verdict = await ctx.can({
      tool: "edit",
      detail: `edit ${rel}`,
      preview: buildDiffPreview(oldString, String(input.new_string ?? "")),
    });
    if (verdict === "deny") return { ok: false, output: "User denied the edit.", summary: "denied" };
    await writeFile(target, updated, "utf8");
    const delta = updated.length - source.length;
    return {
      ok: true,
      summary: `edited ${rel} (${delta >= 0 ? "+" : ""}${delta} chars)`,
      output: `Applied edit to ${rel}.`,
    };
  },
};

function buildDiffPreview(oldString: string, newString: string): string {
  const removed = oldString.split("\n").map((l) => `- ${l}`).join("\n");
  const added = newString.split("\n").map((l) => `+ ${l}`).join("\n");
  const text = `${removed}\n${added}`;
  return text.length > 3000 ? text.slice(0, 3000) + "\n… (truncated)" : text;
}

export const lsTool: Tool = {
  readOnly: true,
  spec: {
    name: "ls",
    description: "List the contents of a directory (non-recursive) with sizes.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path, defaults to the workspace root." },
      },
      required: [],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInside(ctx.cwd, input.path === undefined ? "" : String(input.path));
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new ToolError(`not found: ${displayPath(ctx.cwd, target)}`);
    if (!info.isDirectory()) {
      return { ok: true, summary: `ls ${displayPath(ctx.cwd, target)}`, output: `${basename(target)} (${formatBytes(info.size)})` };
    }
    const entries = await readdir(target, { withFileTypes: true });
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    if (!entries.length) {
      return { ok: true, summary: `ls ${displayPath(ctx.cwd, target)} (empty)`, output: "(empty directory)" };
    }
    const lines: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        lines.push(`${entry.name}/`);
      } else {
        const size = await stat(join(target, entry.name)).then((s) => s.size).catch(() => 0);
        lines.push(`${entry.name}  (${formatBytes(size)})`);
      }
    }
    return {
      ok: true,
      summary: `ls ${displayPath(ctx.cwd, target)} (${entries.length} entries)`,
      output: lines.join("\n"),
    };
  },
};

export const globTool: Tool = {
  readOnly: true,
  spec: {
    name: "glob",
    description:
      "Find files by glob pattern, e.g. `**/*.ts` or `src/**/*.{js,jsx}`. Returns paths relative to the workspace root, newest first.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern." },
        path: { type: "string", description: "Directory to search in (default: workspace root)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const pattern = String(input.pattern ?? "").trim();
    if (!pattern) throw new ToolError("pattern is required");
    const root = resolveInside(ctx.cwd, input.path === undefined ? "" : String(input.path));
    const regex = globToRegExp(pattern);
    const entries = await walk(root, ctx.cwd, { maxEntries: 8000 });
    const matches = entries.filter((e) => !e.isDirectory && regex.test(e.path));
    if (!matches.length) {
      return { ok: true, summary: `glob ${pattern} → 0 files`, output: "No files matched." };
    }
    const withTime = await Promise.all(
      matches.map(async (m) => ({ ...m, mtime: await stat(m.absolute).then((s) => s.mtimeMs).catch(() => 0) })),
    );
    withTime.sort((a, b) => b.mtime - a.mtime);
    const lines = withTime.slice(0, 300).map((m) => m.path);
    const suffix = withTime.length > lines.length ? `\n… (${withTime.length - lines.length} more)` : "";
    return {
      ok: true,
      summary: `glob ${pattern} → ${withTime.length} files`,
      output: lines.join("\n") + suffix,
    };
  },
};

export const grepTool: Tool = {
  readOnly: true,
  spec: {
    name: "grep",
    description:
      "Search file contents with a JavaScript regular expression. Returns matching lines with file paths and line numbers.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression source." },
        path: { type: "string", description: "File or directory to search (default: workspace root)." },
        include: { type: "string", description: "Only search files matching this glob, e.g. `*.ts`." },
        ignore_case: { type: "boolean", description: "Case-insensitive search." },
        max_results: { type: "number", description: "Maximum matches to return (default 200)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const source = String(input.pattern ?? "");
    if (!source) throw new ToolError("pattern is required");
    let regex: RegExp;
    try {
      regex = new RegExp(source, input.ignore_case === true ? "i" : "");
    } catch (error) {
      throw new ToolError(`invalid regular expression: ${(error as Error).message}`);
    }
    const maxResults = Math.max(1, Math.min(Number(input.max_results ?? 200) || 200, 1000));
    const root = resolveInside(ctx.cwd, input.path === undefined ? "" : String(input.path));
    const info = await stat(root).catch(() => undefined);
    if (!info) throw new ToolError(`not found: ${displayPath(ctx.cwd, root)}`);

    const includeRegex = typeof input.include === "string" && input.include ? globToRegExp(input.include) : undefined;
    let files: string[];
    if (info.isFile()) {
      files = [root];
    } else {
      const entries = await walk(root, ctx.cwd, { includeHidden: false, maxEntries: 20_000 });
      files = entries
        .filter((e) => !e.isDirectory)
        .filter((e) => !includeRegex || includeRegex.test(e.path) || includeRegex.test(basename(e.path)))
        .filter((e) => e.size < 2_000_000)
        .map((e) => e.absolute);
    }

    const results: string[] = [];
    let truncated = false;
    for (const file of files) {
      if (results.length >= maxResults) {
        truncated = true;
        break;
      }
      if (await looksBinary(file)) continue;
      const rel = displayPath(ctx.cwd, file);
      const stream = createReadStream(file, { encoding: "utf8" });
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      let lineNo = 0;
      try {
        for await (const line of reader) {
          lineNo += 1;
          if (line.length > 2000) continue;
          if (regex.test(line)) {
            results.push(`${rel}:${lineNo}: ${line.trim().slice(0, 300)}`);
            if (results.length >= maxResults) {
              truncated = true;
              break;
            }
          }
        }
      } finally {
        reader.close();
        stream.destroy();
      }
    }

    if (!results.length) {
      return { ok: true, summary: `grep /${source}/ → 0 matches`, output: "No matches found." };
    }
    return {
      ok: true,
      summary: `grep /${source}/ → ${results.length}${truncated ? "+" : ""} matches`,
      output: results.join("\n") + (truncated ? "\n… (results truncated)" : ""),
    };
  },
};

export const deleteTool: Tool = {
  spec: {
    name: "delete",
    description: "Delete a single file from the workspace. Directories are refused.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "File path relative to the workspace root." },
      },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const target = resolveInside(ctx.cwd, String(input.file_path ?? ""));
    const rel = displayPath(ctx.cwd, target);
    const info = await stat(target).catch(() => undefined);
    if (!info) throw new ToolError(`file not found: ${rel}`);
    if (info.isDirectory()) throw new ToolError("refusing to delete a directory");
    const verdict = await ctx.can({ tool: "delete", detail: `delete ${rel}`, preview: rel });
    if (verdict === "deny") return { ok: false, output: "User denied the delete.", summary: "denied" };
    await unlink(target);
    return { ok: true, summary: `deleted ${rel}`, output: `Deleted ${rel}.` };
  },
};

export const fileTools: Tool[] = [readTool, writeTool, editTool, lsTool, globTool, grepTool, deleteTool];

export { escapeRegExp, truncateLines };
