/**
 * S3Code — session state.
 *
 * A session owns the conversation history, usage accounting and (optionally)
 * its persistence under `~/.s3code/sessions/<id>.json`.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Message, Usage } from "./types.js";
import { sessionsDir } from "./config.js";

export interface SessionMeta {
  id: string;
  cwd: string;
  model: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSnapshot extends SessionMeta {
  messages: Message[];
  usage: Usage;
}

function newId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export class Session {
  readonly id: string;
  readonly createdAt: string;
  updatedAt: string;
  readonly cwd: string;
  model: string;
  messages: Message[];
  usage: Usage;

  constructor(init: {
    cwd: string;
    model: string;
    messages?: Message[];
    id?: string;
    createdAt?: string;
    usage?: Usage;
  }) {
    this.id = init.id ?? newId();
    this.cwd = init.cwd;
    this.model = init.model;
    this.messages = init.messages ?? [];
    this.createdAt = init.createdAt ?? new Date().toISOString();
    this.updatedAt = this.createdAt;
    this.usage = init.usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  }

  get meta(): SessionMeta {
    return {
      id: this.id,
      cwd: this.cwd,
      model: this.model,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  addUsage(usage: Usage | undefined): void {
    if (!usage) return;
    this.usage.promptTokens += usage.promptTokens || 0;
    this.usage.completionTokens += usage.completionTokens || 0;
    this.usage.totalTokens += usage.totalTokens || 0;
    this.touch();
  }

  push(message: Message): void {
    this.messages.push(message);
    this.touch();
  }

  pushMany(messages: Message[]): void {
    this.messages.push(...messages);
    this.touch();
  }

  /**
   * Drop everything after the last real user message, so an interrupted turn
   * can be retried without leaving half-written tool state behind.
   */
  rewindToLastUser(): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i]?.role === "user") {
        this.messages.length = i;
        this.touch();
        return;
      }
    }
    this.messages = [];
    this.touch();
  }

  clear(): void {
    this.messages = [];
    this.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    this.touch();
  }

  /** Rough token estimate used for the status bar (no tokenizer dependency). */
  estimateTokens(): number {
    let chars = 0;
    for (const m of this.messages) {
      chars += (m.content ?? "").length;
      if (m.toolCalls) chars += JSON.stringify(m.toolCalls).length;
    }
    return Math.ceil(chars / 3.2);
  }

  touch(): void {
    this.updatedAt = new Date().toISOString();
  }

  snapshot(): SessionSnapshot {
    return { ...this.meta, messages: this.messages, usage: this.usage };
  }

  save(dir: string = sessionsDir(this.cwd)): string | undefined {
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${this.id}.json`);
      writeFileSync(file, JSON.stringify(this.snapshot(), null, 2), "utf8");
      return file;
    } catch {
      return undefined;
    }
  }

  static load(id: string, dir: string = sessionsDir()): Session | undefined {
    try {
      const raw = readFileSync(join(dir, `${id}.json`), "utf8");
      const snap = JSON.parse(raw) as SessionSnapshot;
      if (!Array.isArray(snap.messages)) return undefined;
      return new Session({
        id: snap.id,
        cwd: snap.cwd,
        model: snap.model,
        messages: snap.messages,
        createdAt: snap.createdAt,
        usage: snap.usage,
      });
    } catch {
      return undefined;
    }
  }

  static list(dir: string = sessionsDir()): SessionMeta[] {
    try {
      return readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          try {
            const snap = JSON.parse(readFileSync(join(dir, f), "utf8")) as SessionSnapshot;
            return {
              id: snap.id,
              cwd: snap.cwd,
              model: snap.model,
              createdAt: snap.createdAt,
              updatedAt: snap.updatedAt,
            } satisfies SessionMeta;
          } catch {
            return undefined;
          }
        })
        .filter((m): m is SessionMeta => !!m)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    } catch {
      return [];
    }
  }
}
