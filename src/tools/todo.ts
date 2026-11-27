/**
 * S3Code — todo tool.
 *
 * Gives the model the same structured plan the user sees, which measurably
 * improves multi-step coding behaviour. State lives in the session scratch
 * space, not on disk.
 */

import type { Tool, ToolResult } from "../core/types.js";
import { ToolError } from "./fs-utils.js";

export interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export const TODO_STATE_KEY = "todos";

export function readTodos(state: Record<string, unknown>): TodoItem[] {
  const value = state[TODO_STATE_KEY];
  return Array.isArray(value) ? (value as TodoItem[]) : [];
}

export function formatTodos(items: TodoItem[]): string {
  if (!items.length) return "(no todos)";
  const mark = { pending: "[ ]", in_progress: "[~]", completed: "[x]" } as const;
  return items.map((item) => `${mark[item.status]} ${item.id}. ${item.content}`).join("\n");
}

export const todoTool: Tool = {
  spec: {
    name: "todo",
    description:
      "Create or replace the session task list. Send the complete list every call. Use it to plan multi-step work and keep the user informed.",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "The complete task list, in order.",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "Short imperative description." },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "completed"],
              },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
  },
  async run(input, ctx): Promise<ToolResult> {
    const raw = input.todos;
    if (!Array.isArray(raw)) throw new ToolError("todos must be an array");
    const items: TodoItem[] = raw.map((entry, index) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      const status = String(record.status ?? "pending");
      if (!["pending", "in_progress", "completed"].includes(status)) {
        throw new ToolError(`invalid status "${status}" on todo ${index + 1}`);
      }
      return {
        id: String(index + 1),
        content: String(record.content ?? "").slice(0, 300),
        status: status as TodoItem["status"],
      };
    });
    ctx.state[TODO_STATE_KEY] = items;
    const done = items.filter((i) => i.status === "completed").length;
    return {
      ok: true,
      summary: `todos ${done}/${items.length} done`,
      output: formatTodos(items),
    };
  },
};

export const todoTools: Tool[] = [todoTool];