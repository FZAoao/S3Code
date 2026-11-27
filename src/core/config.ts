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

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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

export function userConfigDir(): string {
  return process.env.S3CODE_HOME?.trim() || join(homedir(), ".s3code");
}

export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const cwd = resolve(overrides.cwd ?? process.cwd());
  loadDotEnv(cwd);

  const fileConfig = {
    ...(readJson(join(userConfigDir(), "config.json")) ?? {}),
    ...(readJson(join(cwd, ".s3code.json")) ?? {}),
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

  const configDir = userConfigDir();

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
    ...(configDir ? {} : {}),
  };
}

export function sessionsDir(): string {
  return join(userConfigDir(), "sessions");
}

export function ensureParent(path: string): string {
  return dirname(path);
}
