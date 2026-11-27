/**
 * S3Code — public library surface.
 *
 * Importing `s3code` gives you the agent loop, the session store and the tool
 * registry, so a different frontend (web UI, IDE bridge, MCP server) only needs
 * to supply a provider + approval handler.
 */

export * from "./core/types.js";
export { loadConfig, DEFAULT_BASE_URL, DEFAULT_MODEL, userConfigDir, sessionsDir } from "./core/config.js";
export type { Config, ConfigOverrides } from "./core/config.js";
export { Session } from "./core/session.js";
export type { SessionMeta, SessionSnapshot } from "./core/session.js";
export { AgentBus } from "./core/events.js";
export type { AgentEvents } from "./core/events.js";
export { Agent } from "./core/agent.js";
export type { AgentOptions, SendResult } from "./core/agent.js";
export { buildSystemPrompt } from "./core/prompt.js";
export { createProvider } from "./core/provider/index.js";
export { OpenAICompatibleProvider, ProviderHttpError } from "./core/provider/openai.js";
export { ToolRegistry } from "./tools/index.js";
export { createWorkspaceTools, fileTools, createBashTool, todoTools, isSafeCommand } from "./tools/workspace.js";
export { ToolError } from "./tools/fs-utils.js";
