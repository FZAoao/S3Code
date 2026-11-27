/**
 * S3Code — tool registry.
 */

import type { Tool, ToolSpec } from "../core/types.js";

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    this.tools.set(tool.spec.name, tool);
    return this;
  }

  registerAll(tools: Tool[]): this {
    for (const tool of tools) this.register(tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((tool) => tool.spec);
  }

  /** Tools that never mutate the workspace (auto-approved in `auto` mode). */
  isReadOnly(name: string): boolean {
    return this.tools.get(name)?.readOnly === true;
  }
}

