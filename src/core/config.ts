/**
 * S3Code — configuration resolution.
 *
 * Precedence (highest first):
 *   1. CLI flags
 *   2. environment variables
 *   3. project `.s3code.json` in the working directory
 *   4. user `~/.s3code/config.json`
 *   5. built-in defaults
 */

import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_BASE_URL = "https://s3.ink/v1";
export const DEFAULT_MODEL = "deepseek-v4.1-flash";

export type PermissionMode = "yolo" | "auto" | "plan";

export interface Config {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
  temperature: number;
  /** Maximum assistant→tool round trips per user turn. */
  maxTurns: number;
  permissionMode: PermissionMode;
  /** Directory the agent operates in. */
  cwd: string;
  /** Extra directories the agent may touch (future use). */
  extraDirs: string[];
  color: boolean;
  /** Persist sessions to ~/.s3code/sessions. */
  saveSessions: boolean;
  /** Per-invocation bash timeout in ms. */
  bashTimeoutMs: number;
  requestTimeoutMs: number;
  /** Directories to expose as MCP tool servers. */
  mcpServers: McpServerConfig[];
  /** Disable every MCP server without editing the config file. */
  mcpDisabled: boolean;
  /** Max subagents running at once. */
  subagentConcurrency: number;
  /** Max turns per subagent. */
  subagentMaxTurns: number;
  /** Model used by subagents (defaults to the main model). */
  subagentModel?: string;
  /** Register the browser (computer-use) tool. */
  browserEnabled: boolean;
  /** Chromium/Chrome binary; auto-detected when empty. */
  browserExecutable?: string;
  browserWidth: number;
  browserHeight: number;
}

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Namespaced prefix for the tools this server exposes. */
  prefix?: string;
  /** Directory of the config file this server came from, for relative paths. */
  source?: string;
}

export interface ConfigOverrides {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  maxTurns?: number;
  permissionMode?: PermissionMode;
  cwd?: string;
  color?: boolean;
  saveSessions?: boolean;
  temperature?: number;
  mcpServers?: McpServerConfig[];
  mcpDisabled?: boolean;
  browserEnabled?: boolean;
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Minimal `.env` loader — S3Code does not depend on dotenv. */
export function loadDotEnv(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = join(dir, ".env");
  if (!existsSync(file)) return;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (env[key] === undefined) env[key] = value;
  }
}

function num(value: unknown, fallback: number): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (/^(1|true|yes|on)$/i.test(value)) return true;
    if (/^(0|false|no|off)$/i.test(value)) return false;
  }
  return fallback;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function mode(value: unknown): PermissionMode | undefined {
  const v = str(value)?.toLowerCase();
  if (v === "yolo" || v === "auto" || v === "plan") return v;
  return undefined;
}

/** Preferred config dir, before the write probe: env override, else `~/.s3code`. */
export function userConfigDir(): string {
  return process.env.S3CODE_HOME?.trim() || join(homedir(), ".s3code");
}

/**
 * Pick a directory we can actually create and write into.
 *
 * This is not paranoia: on locked-down or sandboxed machines `$HOME` is
 * frequently read-only (EROFS), which silently broke session persistence and
 * made `s3code sessions` always print "no saved sessions". We probe once,
 * cache the result, and fall back to the workspace and then the temp dir.
 */
let resolvedStateDir: string | undefined;

export function stateDir(workspace?: string): string {
  if (resolvedStateDir) return resolvedStateDir;
  const candidates = [
    process.env.S3CODE_HOME?.trim(),
    join(homedir(), ".s3code"),
    workspace ? join(workspace, ".s3code") : undefined,
    join(tmpdir(), "s3code"),
  ].filter((dir): dir is string => !!dir);

  for (const dir of candidates) {
    if (canWrite(dir)) {
      resolvedStateDir = dir;
      return dir;
    }
  }
  // Nothing is writable: keep the preferred path so errors name something real.
  resolvedStateDir = candidates[0] ?? join(tmpdir(), "s3code");
  return resolvedStateDir;
}

/** Reset the cached probe result — used by tests. */
export function resetStateDir(): void {
  resolvedStateDir = undefined;
}

function canWrite(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    const probe = join(dir, `.write-probe-${process.pid}`);
    writeFileSync(probe, "");
    unlinkQuiet(probe);
    return true;
  } catch {
    return false;
  }
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* best effort */
  }
}

export function configFile(): string {
  return join(stateDir(), "config.json");
}

export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const cwd = resolve(overrides.cwd ?? process.cwd());
  loadDotEnv(cwd);

  // Project config comes from the workspace, and from the directories above it
  // up to the git root, so a nested `s3code` run inherits the repo's servers.
  const project = findProjectConfig(cwd);
  const projectConfig = project.config;
  const fileConfig = {
    ...(readJson(join(userConfigDir(), "config.json")) ?? {}),
    ...projectConfig,
  };

  const env = process.env;
  const apiKey =
    overrides.apiKey ??
    str(env.S3_API_KEY) ??
    str(env.S3CODE_API_KEY) ??
    str(env.OPENAI_API_KEY) ??
    str(fileConfig.apiKey) ??
    "";

  const baseUrl = (
    overrides.baseUrl ??
    str(env.S3_BASE_URL) ??
    str(env.S3CODE_BASE_URL) ??
    str(fileConfig.baseUrl) ??
    DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  const model =
    overrides.model ??
    str(env.S3_MODEL) ??
    str(env.S3CODE_MODEL) ??
    str(fileConfig.model) ??
    DEFAULT_MODEL;

  const permissionMode =
    overrides.permissionMode ??
    mode(env.S3CODE_PERMISSION_MODE) ??
    mode(fileConfig.permissionMode) ??
    "auto";

  return {
    apiKey,
    baseUrl,
    model,
    maxTokens: num(overrides.maxTokens ?? env.S3CODE_MAX_TOKENS ?? fileConfig.maxTokens, 8192),
    temperature: num(overrides.temperature ?? env.S3CODE_TEMPERATURE ?? fileConfig.temperature, 0.3),
    maxTurns: num(overrides.maxTurns ?? env.S3CODE_MAX_TURNS ?? fileConfig.maxTurns, 40),
    permissionMode,
    cwd,
    extraDirs: Array.isArray(fileConfig.extraDirs)
      ? fileConfig.extraDirs.filter((d): d is string => typeof d === "string")
      : [],
    color: overrides.color ?? bool(env.S3CODE_COLOR, true),
    saveSessions:
      overrides.saveSessions ?? bool(env.S3CODE_SAVE_SESSIONS ?? fileConfig.saveSessions, true),
    bashTimeoutMs: num(env.S3CODE_BASH_TIMEOUT_MS ?? fileConfig.bashTimeoutMs, 120_000),
    requestTimeoutMs: num(env.S3CODE_REQUEST_TIMEOUT_MS ?? fileConfig.requestTimeoutMs, 600_000),
    mcpServers: parseMcpServers(fileConfig.mcpServers ?? fileConfig.mcp, project.dir ?? cwd),
    mcpDisabled: overrides.mcpDisabled ?? bool(env.S3CODE_MCP_DISABLED, false),
    subagentConcurrency: num(env.S3CODE_SUBAGENT_CONCURRENCY ?? fileConfig.subagentConcurrency, 3),
    subagentMaxTurns: num(env.S3CODE_SUBAGENT_MAX_TURNS ?? fileConfig.subagentMaxTurns, 25),
    browserEnabled: overrides.browserEnabled ?? bool(env.S3CODE_BROWSER ?? fileConfig.browser, true),
    browserWidth: num(env.S3CODE_BROWSER_WIDTH ?? fileConfig.browserWidth, 1280),
    browserHeight: num(env.S3CODE_BROWSER_HEIGHT ?? fileConfig.browserHeight, 800),
    ...(() => {
      const exe = str(env.S3CODE_BROWSER_PATH) ?? str(fileConfig.browserExecutable);
      return exe ? { browserExecutable: exe } : {};
    })(),
    ...(() => {
      const model = str(env.S3CODE_SUBAGENT_MODEL) ?? str(fileConfig.subagentModel);
      return model ? { subagentModel: model } : {};
    })(),
  };
}

/**
 * Read `.s3code.json` from `cwd` and its ancestors, stopping at a git root.
 * The closer file wins on conflicting keys.
 */
export function findProjectConfig(cwd: string): { config: Record<string, unknown>; dir?: string } {
  let dir = resolve(cwd);
  for (let depth = 0; depth < 12; depth++) {
    const file = join(dir, ".s3code.json");
    if (existsSync(file)) return { config: readJson(file) ?? {}, dir };
    if (existsSync(join(dir, ".git"))) return { config: {} };
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return { config: {} };
}

function parseMcpServers(value: unknown, source: string): McpServerConfig[] {
  if (!value) return [];
  // Accept either an array or a `{ name: {...} }` map, like other MCP clients.
  const entries: Array<[string | undefined, unknown]> = Array.isArray(value)
    ? value.map((entry) => [undefined, entry])
    : Object.entries(value as Record<string, unknown>);
  const servers: McpServerConfig[] = [];
  for (const [key, entry] of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (!command) continue;
    const name = (key ?? (typeof record.name === "string" ? record.name : command)).trim();
    const args = Array.isArray(record.args) ? record.args.map(String) : [];
    const env =
      record.env && typeof record.env === "object"
        ? Object.fromEntries(
            Object.entries(record.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : undefined;
    servers.push({
      name,
      command,
      source,
      args,
      ...(env ? { env } : {}),
      ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
      ...(typeof record.prefix === "string" ? { prefix: record.prefix } : {}),
    });
  }
  return servers;
}

export function sessionsDir(workspace?: string): string {
  return join(stateDir(workspace), "sessions");
}
