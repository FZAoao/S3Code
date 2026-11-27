/**
 * S3Code — provider factory.
 *
 * S3Code speaks the OpenAI chat-completions dialect (`/v1/chat/completions`,
 * streaming SSE, `tools` / `tool_calls`), which is what s3.ink exposes. Any
 * other gateway that is OpenAI-compatible works by pointing `S3_BASE_URL` at
 * it, so no extra adapter is required.
 */

import { OpenAICompatibleProvider } from "./openai.js";
import type { Provider } from "../types.js";
import type { Config } from "../config.js";

export type ProviderKind = "openai";

export interface ProviderFactoryOptions {
  kind?: ProviderKind;
  config: Config;
}

export function createProvider({ kind = "openai", config }: ProviderFactoryOptions): Provider {
  switch (kind) {
    case "openai":
      return new OpenAICompatibleProvider({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
      });
    default: {
      const exhaustive: never = kind;
      throw new Error(`unknown provider kind: ${String(exhaustive)}`);
    }
  }
}
