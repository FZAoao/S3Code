/**
 * S3Code — core type definitions.
 *
 * These types are the contract between the agent loop, the model providers and
 * the tool layer. Everything here is provider-agnostic and UI-agnostic.
 */

export type Role = "system" | "user" | "assistant" | "tool";

/** A single tool invocation requested by the model. */
export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string as produced by the model (may be partial while streaming). */
  arguments: string;
}

/**
 * A piece of user-visible content. Text is the common case; images let tool
 * results (screenshots) be fed straight back to a vision-capable model.
 */
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string };

/** One entry of the conversation history. */
export interface Message {
  role: Role;
  content: string | null;
  /**
   * Optional structured content. When set, it takes precedence over `content`
   * for the provider. Only ever attached to `user` messages.
   */
  parts?: ContentPart[];
  /** Assistant-only: tool invocations. */
  toolCalls?: ToolCall[];
  /** Tool-only: id of the call this message answers. */
  toolCallId?: string;
  /** Tool-only: tool name. */
  name?: string;
  /** Assistant-only: provider reasoning/thinking text, kept for transparency. */
  reasoning?: string;
}

/** JSON Schema subset used to describe tool inputs. */
export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ToolResult {
  ok: boolean;
  /** Text handed back to the model. */
  output: string;
  /** Short one-line summary shown to the user in the transcript. */
  summary?: string;
  /** Optional images handed back alongside the text (screenshots, plots…). */
  images?: Array<{ mediaType: string; data: string; caption?: string }>;
}

/** Size and cost accounting attached to a tool result for the frontend. */
export interface ToolImageEvent {
  mediaType: string;
  bytes: number;
  caption?: string;
  path?: string;
}

/** Permission decisions, ordered from most to least permissive. */
export type PermissionMode = "yolo" | "auto" | "plan";

export type PermissionVerdict = "allow" | "deny" | "always";

export interface PermissionRequest {
  tool: string;
  /** Human readable description of what is about to happen. */
  detail: string;
  /** Preview shown to the user before approving (diff, command, path...). */
  preview?: string;
}

export type ApprovalHandler = (
  request: PermissionRequest,
) => Promise<PermissionVerdict>;

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  /** Ask the user / policy for permission. */
  can(request: PermissionRequest): Promise<PermissionVerdict>;
  /** Session-scoped scratch state shared between tools (e.g. todos). */
  state: Record<string, unknown>;
  /** Emit a progress line to the user while the tool is running. */
  notify(message: string): void;
}

export interface Tool {
  spec: ToolSpec;
  /** Read-only tools are auto-approved in `auto` mode. */
  readOnly?: boolean;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ModelRequest {
  model: string;
  messages: Message[];
  tools: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  system?: string;
  signal: AbortSignal;
}

export type ProviderDelta =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "done";
      content: string;
      reasoning?: string;
      toolCalls: ToolCall[];
      usage?: Usage;
      finishReason?: string;
    };

export interface Provider {
  readonly id: string;
  /**
   * Stream a completion. Yields deltas; the final `done` delta carries the
   * fully assembled assistant message.
   */
  stream(request: ModelRequest): AsyncGenerator<ProviderDelta, void, void>;
  /** Best-effort model discovery for `s3code models`. */
  listModels(signal?: AbortSignal): Promise<string[]>;
}
