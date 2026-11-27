import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { McpClient } from "../src/mcp/client.ts";
import { bridgeMcpServers, namespacedToolName } from "../src/mcp/bridge.ts";
import {
  estimateTokens,
  planCompaction,
  splitUnits,
  summaryMessage,
  transcriptForSummary,
} from "../src/core/compaction.ts";
import type { Message } from "../src/core/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = join(here, "..", "examples", "mcp-demo-server.mjs");

function server(): { name: string; command: string; args: string[] } {
  return { name: "demo", command: process.execPath, args: [serverPath] };
}

test("mcp client initialises and lists tools", async () => {
  const client = new McpClient(server());
  try {
    const tools = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["echo", "fail_always", "system_info"]);
  } finally {
    await client.close();
  }
});

test("mcp client calls tools and surfaces isError", async () => {
  const client = new McpClient(server());
  try {
    const echo = await client.callTool("echo", { text: "hello mcp" });
    assert.equal(echo.ok, true);
    assert.equal(echo.text, "hello mcp");

    const failing = await client.callTool("fail_always", {});
    assert.equal(failing.ok, false);
  } finally {
    await client.close();
  }
});

test("bridge renders tools as S3Code tools and runs them", async () => {
  const bridged = await bridgeMcpServers([server()]);
  try {
    assert.deepEqual(bridged.errors, []);
    const names = bridged.tools.map((t) => t.spec.name).sort();
    assert.ok(names.includes(namespacedToolName("demo", "echo")));

    const echo = bridged.tools.find((t) => t.spec.name === namespacedToolName("demo", "echo"))!;
    const result = await echo.run(
      { text: "through the bridge" },
      {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        state: {},
        notify: () => {},
        can: async () => "allow",
      },
    );
    assert.equal(result.ok, true);
    assert.match(result.output, /through the bridge/);
  } finally {
    await Promise.all(bridged.clients.map((c) => c.close()));
  }
});

test("bridge reports a bad server without throwing", async () => {
  const bridged = await bridgeMcpServers([
    { name: "broken", command: "/definitely/not/a/binary" },
  ]);
  assert.equal(bridged.tools.length, 0);
  assert.equal(bridged.errors.length, 1);
  assert.equal(bridged.errors[0]!.server, "broken");
});

function buildConversation(turns: number): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `question ${i} `.repeat(20) });
    messages.push({
      role: "assistant",
      content: null,
      toolCalls: [{ id: `c${i}`, name: "read", arguments: '{"file_path":"a.ts"}' }],
    });
    messages.push({ role: "tool", toolCallId: `c${i}`, name: "read", content: `file body ${i} `.repeat(50) });
    messages.push({ role: "assistant", content: `answer ${i} `.repeat(20) });
  }
  return messages;
}

test("estimateTokens grows with content", () => {
  const small = estimateTokens([{ role: "user", content: "hi" }]);
  const big = estimateTokens([{ role: "user", content: "hi".repeat(3200) }]);
  assert.ok(big > small);
});

test("planCompaction does nothing under budget", () => {
  const messages = buildConversation(2);
  assert.equal(planCompaction(messages, { maxTokens: 1_000_000 }), undefined);
});

test("planCompaction keeps history structurally valid", () => {
  const messages = buildConversation(20);
  const plan = planCompaction(messages, { maxTokens: 100, keepRecent: 8 });
  assert.ok(plan, "expected a plan");

  // Kept part must start with a user message (never a dangling tool result).
  assert.equal(plan.toKeep[0]?.role, "user");
  // No orphan tool results at the head of the kept part.
  assert.ok(!plan.toKeep.some((m, i) => i < 2 && m.role === "tool"));
  // Summarised + kept reconstructs the original, nothing lost or duplicated.
  assert.equal(plan.toSummarize.length + plan.toKeep.length, messages.length);
  assert.deepEqual([...plan.toSummarize, ...plan.toKeep], messages);
});

test("planCompaction summarises from the start of the history", () => {
  // The first user message carries the key instruction; it must be summarised,
  // not skipped, otherwise the agent forgets it.
  const messages = buildConversation(20);
  messages.unshift({ role: "user", content: "KEY INSTRUCTION: the token is ZEBRA-42" });
  messages.splice(1, 0, { role: "assistant", content: "Understood." });
  const plan = planCompaction(messages, { maxTokens: 100, keepRecent: 8 });
  assert.ok(plan);
  assert.equal(plan.toSummarize[0]?.content, "KEY INSTRUCTION: the token is ZEBRA-42");
});

test("splitUnits never separates a user message from its tool traffic", () => {
  const messages = buildConversation(4);
  const units = splitUnits(messages);
  assert.equal(units.length, 4);
  for (const unit of units) {
    assert.equal(unit[0]?.role, "user");
    assert.ok(unit.some((m) => m.role === "tool"));
  }
  assert.deepEqual(units.flat(), messages);
  // Units are never split, so the smallest valid cut is "everything except
  // the most recent unit" — never a half unit.
  const plan = planCompaction(messages, { maxTokens: 1 });
  assert.ok(plan);
  assert.equal(plan.toKeep[0]?.role, "user");
  assert.ok(!plan.toKeep.some((m) => m.role === "tool" && !plan.toKeep.some((a) => a.toolCalls?.some((c) => c.id === m.toolCallId))));
});

test("transcriptForSummary keeps the opening in full when trimming", () => {
  const messages: Message[] = [
    { role: "user", content: "FIRST: the staging token is ZEBRA-42 " + "x".repeat(50) },
    ...buildConversation(30),
  ];
  const text = transcriptForSummary(messages, 3000);
  assert.ok(text.length <= 3000 + 100);
  assert.match(text.slice(0, 200), /ZEBRA-42/);
  assert.match(text, /middle of transcript omitted/);
});

test("transcriptForSummary includes tools and truncates", () => {
  const text = transcriptForSummary(buildConversation(3), 2000);
  assert.ok(text.length <= 2000 + 120, `got ${text.length}`);
  assert.match(text, /Assistant/);
  assert.match(text, /→ read\(/);
});

test("summaryMessage is a user message the provider accepts", () => {
  const message = summaryMessage("did some work");
  assert.equal(message.role, "user");
  assert.match(String(message.content), /did some work/);
});