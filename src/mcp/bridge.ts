/**
 * S3Code — MCP tool bridge.
 *
 * Turns every tool exposed by an MCP server into an S3Code `Tool`, namespaced
 * as `mcp__<server>__<tool>` so names never collide with built-ins or with
 * each other. MCP tools are treated as mutating (they can do anything), so the
 * permission gate always applies.
 */

import type { JsonSchema, Tool, ToolResult } from "../core/types.js";
import { McpClient, type McpToolInfo } from "./client.js";
import type { McpServerConfig } from "../core/config.js";

export interface McpBridgeResult {
  tools: Tool[];
  clients: McpClient[];
  errors: Array<{ server: string; error: string }>;
}

export function namespacedToolName(prefix: string, toolName: string): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");
  return `mcp__${safe(prefix)}__${safe(toolName)}`;
}

const MAX_DESCRIPTION = 900;

function toSchema(info: McpToolInfo): JsonSchema | undefined {
  const schema = info.inputSchema;
  if (!schema || typeof schema !== "object") return undefined;
  const properties =
    schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  return {
    type: "object",
    properties,
    ...(Array.isArray(schema.required) ? { required: schema.required } : {}),
  };
}

function bridgeTool(client: McpClient, info: McpToolInfo, originalName: string, exposedName: string): Tool {
  const description = (info.description ?? `${originalName} (from MCP server ${client.name})`).slice(
    0,
    MAX_DESCRIPTION,
  );
  return {
    spec: {
      name: exposedName,
      description: `${description}\n\n[MCP server: ${client.name}]`,
      parameters: toSchema(info) ?? { type: "object", properties: {} },
    },
    async run(input, ctx): Promise<ToolResult> {
      const verdict = await ctx.can({
        tool: exposedName,
        detail: `call ${client.name}/${originalName}`,
        preview: `${originalName}(${JSON.stringify(input).slice(0, 500)})`,
      });
      if (verdict === "deny") return { ok: false, output: "User denied the MCP tool call.", summary: "denied" };

      const result = await client.callTool(originalName, input);
      const text = result.text.length > 60_000 ? result.text.slice(0, 60_000) + "\n… (truncated)" : result.text;
      return {
        ok: result.ok,
        output: text,
        summary: `${client.name}/${originalName}${result.ok ? "" : " (error)"}`,
      };
    },
  };
}

/**
 * Connect to every configured server and bridge its tools.
 * A failing server never aborts startup: its error is reported instead.
 */
export async function bridgeMcpServers(
  servers: McpServerConfig[],
  options: { log?: (message: string) => void; requestTimeoutMs?: number } = {},
): Promise<McpBridgeResult> {
  const tools: Tool[] = [];
  const clients: McpClient[] = [];
  const errors: Array<{ server: string; error: string }> = [];

  await Promise.all(
    servers.map(async (config) => {
      const client = new McpClient(config, {
        ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
        stderr: (line) => options.log?.(line),
      });
      try {
        const infos = await client.listTools();
        clients.push(client);
        const prefix = config.prefix ?? config.name;
        for (const info of infos) {
          if (!info?.name) continue;
          const exposed = namespacedToolName(prefix, info.name);
          tools.push(bridgeTool(client, info, info.name, exposed));
        }
        options.log?.(`MCP "${config.name}": ${infos.length} tool(s)`);
      } catch (error) {
        errors.push({ server: config.name, error: (error as Error).message });
        options.log?.(`MCP "${config.name}" unavailable: ${(error as Error).message}`);
        await client.close().catch(() => undefined);
      }
    }),
  );

  return { tools, clients, errors };
}