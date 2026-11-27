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

export interface WorkspaceToolOptions {
  bashTimeoutMs: number;
  /** Tool names to exclude, e.g. `["bash"]` for a read-mostly session. */
  disabled?: string[];
}

export function createWorkspaceTools(options: WorkspaceToolOptions): Tool[] {
  const disabled = new Set(options.disabled ?? []);
  const tools: Tool[] = [
    ...fileTools,
    createBashTool(options.bashTimeoutMs),
    ...todoTools,
  ];
  return tools.filter((tool) => !disabled.has(tool.spec.name));
}

export { fileTools, createBashTool, todoTools };
export * from "./fs-utils.js";
export { isSafeCommand } from "./bash.js";
export { readTodos, formatTodos, TODO_STATE_KEY } from "./todo.js";
export type { TodoItem } from "./todo.js";