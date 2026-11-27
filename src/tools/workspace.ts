/**
 * S3Code — workspace tools barrel.
 *
 * `createWorkspaceTools` is the single place that decides which tools exist.
 * Adding a tool (web search, MCP bridge, subagent dispatch…) means adding it
 * here and nothing else.
 */

import type { Tool } from "../core/types.js";
import { fileTools } from "./files.js";
import { createBashTool } from "./bash.js";
import { todoTools } from "./todo.js";
import { SubagentRunner, type SubagentRunnerOptions } from "./subagent.js";
import { createBrowserTool } from "../browser/tool.js";
import type { Config } from "../core/config.js";
import type { ToolRegistry } from "./index.js";
import type { Provider } from "../core/types.js";

export interface WorkspaceToolOptions {
  bashTimeoutMs: number;
  /** Tool names to exclude, e.g. `["bash"]` for a read-mostly session. */
  disabled?: string[];
  /** Present → the `subagent` tool is registered. */
  subagents?: SubagentOptions;
  /** Present → the `browser` tool is registered. */
  browser?: { stateDir: string; executable?: string; width?: number; height?: number; headless?: boolean };
}

export interface SubagentOptions {
  config: Config;
  provider: Provider;
  registry: ToolRegistry;
  maxConcurrency?: number;
  maxTurns?: number;
  model?: string;
  onEvent?: SubagentRunnerOptions["onEvent"];
}

export function createWorkspaceTools(options: WorkspaceToolOptions): Tool[] {
  const disabled = new Set(options.disabled ?? []);
  const tools: Tool[] = [
    ...fileTools,
    createBashTool(options.bashTimeoutMs),
    ...todoTools,
  ];
  if (options.subagents && !disabled.has("subagent")) {
    tools.push(new SubagentRunner(options.subagents).tool());
  }
  if (options.browser && !disabled.has("browser")) {
    tools.push(createBrowserTool(options.browser));
  }
  return tools.filter((tool) => !disabled.has(tool.spec.name));
}

export { fileTools, createBashTool, todoTools };
export * from "./fs-utils.js";
export { isSafeCommand } from "./bash.js";
export { readTodos, formatTodos, TODO_STATE_KEY } from "./todo.js";
export type { TodoItem } from "./todo.js";
export { SubagentRunner } from "./subagent.js";
export type { SubagentKind, SubagentResult, SubagentRunnerOptions } from "./subagent.js";