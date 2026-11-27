/**
 * S3Code — context compaction.
 *
 * A long agent session eventually exceeds the model window. Rather than
 * truncating blindly (which makes the model re-read files it already knows),
 * we summarise the oldest part of the conversation with the model itself and
 * splice the summary in as a single synthetic message.
 *
 * The compaction is deterministic and frontend-neutral: `planCompaction()`
 * decides *what* to cut, `Agent` decides *when* and performs the model call.
 */

import type { Message } from "./types.js";

export interface CompactionPlan {
  /** Messages to be replaced by the summary. */
  toSummarize: Message[];
  /** Messages kept verbatim after the summary. */
  toKeep: Message[];
}

export interface CompactionOptions {
  /** Estimated token ceiling for the history. */
  maxTokens: number;
  /** Always keep at least this many trailing messages. */
  keepRecent?: number;
  /** Never summarise more than this fraction of history in one pass. */
  maxFraction?: number;
  /** Recent messages reproduced verbatim in the summary prompt (default 12). */
  verbatimRecent?: number;
}

/** Characters per token, calibrated for mixed English/CJK agent traffic. */
export const CHARS_PER_TOKEN = 3.2;

export function estimateMessageTokens(message: Message): number {
  let chars = (message.content ?? "").length;
  if (message.parts) {
    for (const part of message.parts) {
      // An image costs a few hundred tokens in a vision model; use a flat
      // estimate so screenshots cannot blow the budget silently.
      chars += part.type === "text" ? part.text.length : 800 * CHARS_PER_TOKEN;
    }
  }
  if (message.toolCalls) {
    for (const call of message.toolCalls) {
      chars += call.name.length + call.arguments.length + 8;
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + 4;
}

export function estimateTokens(messages: Message[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/**
 * Decide what to summarise.
 *
 * The transcript is walked in *conversational units* (a user message plus
 * everything it triggered). Units are never split, which keeps the kept part
 * structurally valid for the provider:
 *  - it always starts with a user message,
 *  - a tool result is never separated from the assistant call that produced it.
 *
 * The oldest unit is always summarised, even when it is the whole prompt —
 * facts stated up front ("the token is X", "we chose Y") are exactly the ones
 * a naive tail-only summary loses.
 */
export function planCompaction(messages: Message[], options: CompactionOptions): CompactionPlan | undefined {
  const keepRecent = options.keepRecent ?? 8;
  if (messages.length <= keepRecent + 2) return undefined;
  if (estimateTokens(messages) <= options.maxTokens) return undefined;

  const units = splitUnits(messages);
  if (units.length < 2) return undefined;

  const maxFraction = options.maxFraction ?? 0.7;
  let budget = Math.max(1, Math.min(units.length - 1, Math.floor(units.length * maxFraction)));
  // Leave at least `keepRecent` messages (or one unit) untouched.
  let kept = 0;
  for (let i = units.length - 1; i >= 0; i--) {
    kept += units[i]!.length;
    if (kept >= keepRecent) {
      budget = Math.min(budget, i);
      break;
    }
  }
  if (budget < 1) budget = 1;

  const toSummarize = units.slice(0, budget).flat();
  const toKeep = units.slice(budget).flat();
  if (!toSummarize.length || !toKeep.length) return undefined;
  return { toSummarize, toKeep };
}

/**
 * Split history into units that each begin with a user message.
 * A leading orphan (system/assistant/tool before any user message) stays with
 * the first unit so nothing is ever dropped.
 */
export function splitUnits(messages: Message[]): Message[][] {
  const units: Message[][] = [];
  let current: Message[] = [];
  for (const message of messages) {
    const startsUnit = message.role === "user" && current.some((m) => m.role === "user");
    if (startsUnit) {
      units.push(current);
      current = [message];
    } else {
      current.push(message);
    }
  }
  if (current.length) units.push(current);
  return units;
}

/**
 * Serialise messages for the summariser prompt.
 *
 * The oldest 4 messages (the opening request and what was said immediately
 * after it) are reproduced in full; everything else is truncated so a single
 * huge tool output cannot crowd out the conversation. The whole thing is
 * bounded by `maxChars`, trimming the middle rather than the start so the
 * opening context always survives.
 */
export function transcriptForSummary(messages: Message[], maxChars = 60_000): string {
  const headSize = 4;
  const parts = messages.map((message, index) => {
    const full = index < headSize;
    const limit = full ? 8_000 : message.role === "tool" ? 800 : 1_500;
    const content = (message.content ?? "").slice(0, limit);
    if (message.role === "user") {
      const images = message.parts?.filter((part) => part.type === "image").length ?? 0;
      const note = images ? `\n[${images} image(s) attached — not reproduced]` : "";
      return `## User\n${content}${note}`;
    }
    if (message.role === "assistant") {
      const calls = message.toolCalls
        ?.map((c) => `  → ${c.name}(${truncate(c.arguments, 300)})`)
        .join("\n");
      return `## Assistant\n${content}${calls ? `\n${calls}` : ""}`;
    }
    if (message.role === "tool") return `## Tool result: ${message.name ?? "?"}\n${content}`;
    return `## ${message.role}\n${content}`;
  });

  const text = parts.join("\n\n");
  if (text.length <= maxChars) return text;
  // Keep the beginning (user goals, decisions) and the most recent context.
  const tailChars = Math.floor(maxChars * 0.35);
  const headChars = maxChars - tailChars;
  return `${text.slice(0, headChars)}\n\n[… middle of transcript omitted for length …]\n\n${text.slice(-tailChars)}`;
}

/** Message that replaces the summarised prefix. */
export function summaryMessage(summary: string): Message {
  return {
    role: "user",
    content:
      "[S3Code conversation summary — the earlier part of this session was compacted]\n\n" +
      summary.trim() +
      "\n\n[End of summary. Continue from here; re-read files if you need their current contents.]",
  };
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}
