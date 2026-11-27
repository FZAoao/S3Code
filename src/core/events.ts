/**
 * S3Code — event bus.
 *
 * The agent publishes typed events; the CLI (or any future frontend) consumes
 * them to render. Keeping this explicit makes adding a web/TUI frontend cheap.
 */

import { EventEmitter } from "node:events";
import type { ToolCall, Usage } from "./types.js";

export interface AgentEvents {
  "turn:start": { turn: number };
  "turn:end": { turn: number; stopReason: string };
  "assistant:text": { text: string };
  "assistant:reasoning": { text: string };
  "assistant:message": { content: string };
  "tool:start": { call: ToolCall; parsed: Record<string, unknown> | undefined };
  "tool:end": {
    call: ToolCall;
    ok: boolean;
    summary?: string;
    output: string;
    /** Images returned by the tool (already handed to the model). */
    images?: Array<{ mediaType: string; bytes: number; caption?: string }>;
  };
  "tool:denied": { call: ToolCall; reason: string };
  notice: { message: string };
  usage: { usage: Usage; total: Usage };
  error: { error: Error };
  done: { reason: string };
}

type Listener<T> = (payload: T) => void;

export class AgentBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  on<K extends keyof AgentEvents>(event: K, listener: Listener<AgentEvents[K]>): () => void {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return () => this.off(event, listener);
  }

  once<K extends keyof AgentEvents>(event: K, listener: Listener<AgentEvents[K]>): () => void {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return () => this.off(event, listener);
  }

  off<K extends keyof AgentEvents>(event: K, listener: Listener<AgentEvents[K]>): void {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
  }

  emit<K extends keyof AgentEvents>(event: K, payload: AgentEvents[K]): void {
    this.emitter.emit(event, payload);
  }
}
