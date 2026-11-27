/**
 * S3Code — OpenAI-compatible streaming provider.
 *
 * s3.ink exposes `/v1/chat/completions` (OpenAI dialect) and a models list.
 * This provider only needs `fetch` + SSE parsing; it keeps the raw tool_call
 * fragments and assembles them at the end so we never lose partial arguments.
 */

import type {
  Message,
  ModelRequest,
  Provider,
  ProviderDelta,
  ToolCall,
  Usage,
} from "../types.js";

interface StreamChoice {
  delta?: {
    content?: string | null;
    reasoning_content?: string | null;
    reasoning?: string | null;
    tool_calls?: Array<{
      index?: number;
      id?: string;
      type?: string;
      function?: { name?: string; arguments?: string };
    }>;
  };
  finish_reason?: string | null;
}

interface StreamChunk {
  choices?: StreamChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string; code?: string };
}

export interface OpenAIClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Extra headers, e.g. for proxies. */
  headers?: Record<string, string>;
}

/** Encode content parts in the OpenAI `content: string | part[]` dialect. */
export function toWireContent(
  message: Message,
): string | Array<Record<string, unknown>> {
  if (message.parts?.length) {
    const parts: Array<Record<string, unknown>> = [];
    for (const part of message.parts) {
      if (part.type === "text") {
        parts.push({ type: "text", text: part.text });
      } else {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${part.mediaType};base64,${part.data}` },
        });
      }
    }
    return parts;
  }
  return message.content ?? "";
}

function toWireMessage(message: Message): Record<string, unknown> {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content ?? "" };
    case "user":
      return { role: "user", content: toWireContent(message) };
    case "assistant": {
      const wire: Record<string, unknown> = { role: "assistant", content: message.content ?? "" };
      if (message.toolCalls?.length) {
        wire.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments || "{}" },
        }));
        // Some gateways reject `content: ""` alongside tool calls.
        if (!message.content) wire.content = null;
      }
      return wire;
    }
    case "tool":
      return {
        role: "tool",
        tool_call_id: message.toolCallId ?? "",
        name: message.name ?? undefined,
        content: message.content ?? "",
      };
    default:
      return { role: "user", content: message.content ?? "" };
  }
}

export class OpenAICompatibleProvider implements Provider {
  readonly id = "openai-compatible";
  private readonly options: OpenAIClientOptions;

  constructor(options: OpenAIClientOptions) {
    this.options = options;
  }

  private url(path: string): string {
    return `${this.options.baseUrl.replace(/\/+$/, "")}${path}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${this.options.apiKey}`,
      ...this.options.headers,
      ...extra,
    };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetch(this.url("/models"), {
      method: "GET",
      headers: this.headers(),
      signal,
    });
    if (!res.ok) throw new Error(`models request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return (body.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string" && !!id)
      .sort();
  }

  async *stream(request: ModelRequest): AsyncGenerator<ProviderDelta, void, void> {
    const messages: Record<string, unknown>[] = [];
    if (request.system) messages.push({ role: "system", content: request.system });
    for (const m of request.messages) messages.push(toWireMessage(m));

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: request.temperature ?? 0.3,
      max_tokens: request.maxTokens ?? 8192,
    };
    if (request.tools.length) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      body.tool_choice = "auto";
    }

    const res = await fetch(this.url("/chat/completions"), {
      method: "POST",
      headers: this.headers({ accept: "text/event-stream" }),
      body: JSON.stringify(body),
      signal: request.signal,
    });

    if (!res.ok) {
      const detail = await safeText(res);
      throw new ProviderHttpError(res.status, detail);
    }
    if (!res.body) throw new Error("empty response body");

    let content = "";
    let reasoning = "";
    let finishReason: string | undefined;
    let usage: Usage | undefined;
    const calls = new Map<number, { id: string; name: string; arguments: string }>();

    const decoder = new TextDecoder();
    let buffer = "";

    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary = findBoundary(buffer);
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + boundaryLength(buffer, boundary));
        boundary = findBoundary(buffer);

        const dataLines = rawEvent
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (!dataLines.length) continue;
        const data = dataLines.join("\n").trim();
        if (!data) continue;
        if (data === "[DONE]") continue;

        let parsed: StreamChunk;
        try {
          parsed = JSON.parse(data) as StreamChunk;
        } catch {
          continue;
        }
        if (parsed.error) {
          throw new Error(parsed.error.message || "stream error");
        }
        if (parsed.usage) {
          usage = {
            promptTokens: parsed.usage.prompt_tokens ?? 0,
            completionTokens: parsed.usage.completion_tokens ?? 0,
            totalTokens: parsed.usage.total_tokens ?? 0,
          };
        }
        for (const choice of parsed.choices ?? []) {
          const delta = choice.delta ?? {};
          const think = delta.reasoning_content ?? delta.reasoning;
          if (think) {
            reasoning += think;
            yield { type: "reasoning", text: think };
          }
          if (delta.content) {
            content += delta.content;
            yield { type: "text", text: delta.content };
          }
          for (const tc of delta.tool_calls ?? []) {
            const index = tc.index ?? 0;
            const entry = calls.get(index) ?? { id: "", name: "", arguments: "" };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.arguments += tc.function.arguments;
            calls.set(index, entry);
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      }
    }

    // Flush any trailing event that did not end with a blank line.
    if (buffer.trim()) {
      const tail = buffer
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("");
      if (tail && tail !== "[DONE]") {
        try {
          const parsed = JSON.parse(tail) as StreamChunk;
          for (const choice of parsed.choices ?? []) {
            if (choice.delta?.content) content += choice.delta.content;
          }
        } catch {
          /* ignore malformed tail */
        }
      }
    }

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, call]) => ({
        id: call.id || `call_${index}_${Math.random().toString(36).slice(2, 8)}`,
        name: call.name,
        arguments: call.arguments || "{}",
      }))
      .filter((call) => call.name);

    yield {
      type: "done",
      content,
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  }
}

export class ProviderHttpError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(`HTTP ${status}: ${detail || "request failed"}`);
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 600);
  } catch {
    return "";
  }
}

function findBoundary(buffer: string): number {
  const a = buffer.indexOf("\n\n");
  const b = buffer.indexOf("\r\n\r\n");
  if (a === -1) return b;
  if (b === -1) return a;
  return Math.min(a, b);
}

function boundaryLength(buffer: string, index: number): number {
  return buffer.startsWith("\r\n\r\n", index) ? 4 : 2;
}
