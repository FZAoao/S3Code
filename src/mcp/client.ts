/**
 * S3Code — minimal MCP client (stdio transport).
 *
 * Implements just enough of the Model Context Protocol to discover a server's
 * tools and call them:
 *
 *   initialize → notifications/initialized → tools/list → tools/call
 *
 * Transport is newline-delimited JSON-RPC 2.0 over the child process's
 * stdin/stdout, which is the transport every MCP server implements. No SDK
 * dependency, no schema validation beyond the shape we need.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig } from "../core/config.js";

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
}

export interface McpCallResult {
  ok: boolean;
  text: string;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface McpClientOptions {
  requestTimeoutMs?: number;
  stderr?: (line: string) => void;
}

const PROTOCOL_VERSION = "2024-11-05";

export class McpClient {
  readonly config: McpServerConfig;
  private readonly options: McpClientOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closing = false;

  constructor(config: McpServerConfig, options: McpClientOptions = {}) {
    this.config = config;
    this.options = options;
  }

  get name(): string {
    return this.config.name;
  }

  async connect(): Promise<void> {
    if (this.child) return;
    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...process.env, ...(this.config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) this.options.stderr?.(`[${this.name}] ${line}`);
      }
    });

    child.on("exit", (code, signal) => {
      const reason = `MCP server "${this.name}" exited (${signal ?? `code ${code}`})`;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
      }
      this.pending.clear();
      this.child = undefined;
    });

    child.on("error", (error) => {
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
      this.pending.clear();
    });

    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "s3code", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolInfo[]> {
    await this.connect();
    const result = (await this.request("tools/list", {})) as { tools?: McpToolInfo[] } | undefined;
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.connect();
    const result = (await this.request("tools/call", { name, arguments: args })) as
      | {
          content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
          isError?: boolean;
        }
      | undefined;
    const text = (result?.content ?? [])
      .map((item) => {
        if (typeof item?.text === "string") return item.text;
        return JSON.stringify(item);
      })
      .join("\n");
    return { ok: !result?.isError, text: text || "(no content)" };
  }

  /** Synchronous hard kill — safe to call from a `process.on("exit")` handler. */
  dispose(): void {
    const child = this.child;
    this.child = undefined;
    this.closing = true;
    if (!child) return;
    try {
      child.stdin.end();
      child.kill("SIGKILL");
      child.unref();
    } catch {
      /* already gone */
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    child.stdin.end();
    // Give the server a moment to exit cleanly, then be firm.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 1500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onMessage(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private onMessage(line: string): void {
    let message: JsonRpcResponse & { method?: string; params?: unknown };
    try {
      message = JSON.parse(line);
    } catch {
      // Servers sometimes print banners to stdout; ignore non-JSON lines.
      return;
    }
    if (message.method && message.id !== undefined) {
      // Server → client request (e.g. sampling, roots). Answer with a clean
      // "method not supported" so the server does not hang.
      this.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `unsupported callback: ${message.method}` },
      });
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(`${message.error.message} (code ${message.error.code})`));
    } else {
      pending.resolve(message.result);
    }
  }

  private send(payload: unknown): void {
    if (!this.child?.stdin.writable) throw new Error(`MCP server "${this.name}" is not running`);
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    const timeout = this.options.requestTimeoutMs ?? 20_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.name}" ${method} timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}