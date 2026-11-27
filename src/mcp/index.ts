/**
 * S3Code — MCP integration.
 */

export { McpClient } from "./client.js";
export type { McpClientOptions, McpCallResult, McpToolInfo } from "./client.js";
export { bridgeMcpServers, namespacedToolName } from "./bridge.js";
export type { McpBridgeResult } from "./bridge.js";