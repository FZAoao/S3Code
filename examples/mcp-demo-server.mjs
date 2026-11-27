#!/usr/bin/env node
/**
 * A tiny MCP server used by S3Code's tests and by `npm run demo:mcp`.
 * Speaks newline-delimited JSON-RPC 2.0 on stdio. No dependencies.
 *
 * Tools:
 *   system_info  – platform, arch, node version
 *   echo         – returns the text it was given
 *   fail_always  – returns isError to exercise the error path
 */

let buffer = "";

const TOOLS = [
  {
    name: "system_info",
    description: "Return basic information about the machine S3Code is running on.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "echo",
    description: "Echo back the provided text.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "Text to echo." } },
      required: ["text"],
    },
  },
  {
    name: "fail_always",
    description: "Always fails. Useful for testing error handling.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

function handle(message) {
  const { id, method, params } = message;
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (code, msg) => send({ jsonrpc: "2.0", id, error: { code, message: msg } });

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "s3code-demo", version: "1.0.0" },
      });
    case "notifications/initialized":
      return;
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (name === "system_info") {
        const text = `${process.platform} ${process.arch}, node ${process.version}, pid ${process.pid}`;
        return reply({ content: [{ type: "text", text }] });
      }
      if (name === "echo") {
        return reply({ content: [{ type: "text", text: String(args.text ?? "") }] });
      }
      if (name === "fail_always") {
        return reply({ content: [{ type: "text", text: "this tool always fails" }], isError: true });
      }
      return fail(-32602, `unknown tool: ${name}`);
    }
    case "ping":
      return reply({});
    default:
      if (id !== undefined) return fail(-32601, `method not found: ${method}`);
      return;
  }
}

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) {
      try {
        handle(JSON.parse(line));
      } catch (error) {
        process.stderr.write(`bad request: ${error.message}\n`);
      }
    }
    index = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));