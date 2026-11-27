import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserTool } from "../src/browser/tool.ts";
import { findBrowserExecutable } from "../src/browser/cdp.ts";
import { shutdownBrowsers } from "../src/browser/tool.ts";
import { toWireContent } from "../src/core/provider/openai.ts";
import { SubagentRunner } from "../src/tools/subagent.ts";
import { ToolRegistry } from "../src/tools/index.ts";
import type { Message, Provider, ProviderDelta, ToolContext } from "../src/core/types.ts";
import type { Config } from "../src/core/config.ts";

const hasBrowser = !!findBrowserExecutable();
const maybe = hasBrowser ? test : test.skip;

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: process.cwd(),
    signal: new AbortController().signal,
    state: {},
    notify: () => {},
    can: async () => "allow",
    ...overrides,
  };
}

// ---- image plumbing -------------------------------------------------------

test("toWireContent encodes text-only messages as a plain string", () => {
  const message: Message = { role: "user", content: "hi" };
  assert.equal(toWireContent(message), "hi");
});

test("toWireContent encodes image parts as OpenAI image_url data URLs", () => {
  const message: Message = {
    role: "user",
    content: "look",
    parts: [
      { type: "text", text: "look" },
      { type: "image", mediaType: "image/png", data: "AAAA" },
    ],
  };
  const wire = toWireContent(message) as Array<Record<string, unknown>>;
  assert.equal(wire.length, 2);
  assert.equal(wire[0]!.type, "text");
  assert.deepEqual(wire[1], { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
});

// ---- browser tool ---------------------------------------------------------

test("browser tool rejects unknown actions without launching anything", async () => {
  const tool = createBrowserTool({ stateDir: mkdtempSync(join(tmpdir(), "s3code-br-")) });
  await assert.rejects(
    () => tool.run({ action: "teleport" }, ctx()),
    /unknown action/,
  );
});

test("browser tool honours a permission denial", async () => {
  const tool = createBrowserTool({ stateDir: mkdtempSync(join(tmpdir(), "s3code-br-")) });
  const result = await tool.run({ action: "navigate", url: "https://example.com" }, ctx({ can: async () => "deny" }));
  assert.equal(result.ok, false);
  assert.match(result.output, /denied/);
});

maybe("browser tool drives a page end to end and returns screenshots", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "s3code-br-"));
  const tool = createBrowserTool({ stateDir, width: 800, height: 600 });
  const html = encodeURIComponent(
    `<!doctype html><title>Counter</title><body>
     <input id="name" placeholder="name">
     <button onclick="document.getElementById('out').textContent='hi '+document.getElementById('name').value">Greet</button>
     <p id="out"></p></body>`,
  );

  const nav = await tool.run({ action: "navigate", url: `data:text/html;charset=utf-8,${html}` }, ctx());
  assert.equal(nav.ok, true);
  assert.match(nav.output, /Counter/);
  assert.equal(nav.images?.[0]?.mediaType, "image/png");
  assert.ok((nav.images?.[0]?.data.length ?? 0) > 1000, "screenshot should carry real bytes");

  const elements = await tool.run({ action: "elements" }, ctx());
  assert.match(elements.output, /\[0\] <input>/);
  assert.match(elements.output, /<button> "Greet"/);

  const clickInput = await tool.run({ action: "click_index", index: 0 }, ctx());
  assert.equal(clickInput.ok, true);
  assert.ok(clickInput.images?.length);

  await tool.run({ action: "type", text: "alice" }, ctx());
  await tool.run({ action: "click_index", index: 1 }, ctx());

  const text = await tool.run({ action: "text" }, ctx());
  assert.match(text.output, /hi alice/);
  void stateDir;

  const evaluated = await tool.run({ action: "evaluate", text: "document.getElementById('out').textContent" }, ctx());
  assert.equal(evaluated.output, "hi alice");

  const scroll = await tool.run({ action: "scroll", delta_y: 300 }, ctx());
  assert.equal(scroll.ok, true);

  // Tear the browser down: a leaked Chromium keeps the test runner alive.
  await shutdownBrowsers();
});

// ---- subagents ------------------------------------------------------------

function fakeProvider(
  answer: (prompt: string, request: { toolNames: string[] }) => string,
): Provider & { calls: Message[][]; toolCounts: number[] } {
  const calls: Message[][] = [];
  const toolCounts: number[] = [];
  return {
    id: "fake",
    calls,
    toolCounts,
    async listModels() {
      return ["fake"];
    },
    async *stream(request): AsyncGenerator<ProviderDelta, void, void> {
      calls.push(request.messages);
      toolCounts.push(request.tools.length);
      const last = request.messages[request.messages.length - 1];
      const text = answer(String(last?.content ?? ""), { toolNames: request.tools.map((tool) => tool.name) });
      yield { type: "text", text };
      yield { type: "done" as const, content: text, toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
  };
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    apiKey: "test",
    baseUrl: "http://localhost",
    model: "fake-model",
    maxTokens: 1024,
    temperature: 0,
    maxTurns: 5,
    permissionMode: "auto",
    cwd: process.cwd(),
    extraDirs: [],
    color: false,
    saveSessions: false,
    bashTimeoutMs: 1000,
    requestTimeoutMs: 1000,
    mcpServers: [],
    mcpDisabled: true,
    subagentConcurrency: 2,
    subagentMaxTurns: 4,
    browserEnabled: false,
    browserWidth: 800,
    browserHeight: 600,
    ...overrides,
  };
}

test("subagent tool runs tasks concurrently and returns only their reports", async () => {
  const registry = new ToolRegistry();
  const provider = fakeProvider((prompt) => `report for ${prompt.split("\n")[0]}`);

  const runner = new SubagentRunner({ config: config(), provider, registry, maxConcurrency: 2 });
  const tool = runner.tool();
  const result = await tool.run(
    {
      tasks: [
        { name: "a", prompt: "task A", kind: "explore" },
        { name: "b", prompt: "task B", kind: "explore" },
        { name: "c", prompt: "task C" },
      ],
    },
    ctx(),
  );

  assert.equal(result.ok, true);
  assert.equal(runner.concurrency, 2);
  assert.equal(provider.calls.length, 3);
  for (const name of ["a", "b", "c"]) assert.match(result.output, new RegExp(`## Subagent ${name}`));
  assert.match(result.output, /report for task A/);
  // The parent only receives the reports, not the children's transcripts.
  assert.ok(result.output.length < 2000);
});

test("explore subagents get a read-only tool set and cannot spawn subagents", async () => {
  const registry = new ToolRegistry();
  const seen: string[][] = [];
  const provider: Provider = {
    id: "fake",
    async listModels() {
      return [];
    },
    async *stream(request): AsyncGenerator<ProviderDelta, void, void> {
      seen.push(request.tools.map((tool) => tool.name).sort());
      yield { type: "done", content: "ok", toolCalls: [] };
    },
  };
  const runner = new SubagentRunner({ config: config(), provider, registry, maxConcurrency: 1 });
  // Every tool in the registry, so the filter has something to drop.
  const { fileTools } = await import("../src/tools/files.ts");
  registry.registerAll(fileTools);
  registry.register(runner.tool());

  await runner.run({ name: "r", prompt: "look around", kind: "explore" }, new AbortController().signal);
  await runner.run({ name: "g", prompt: "do work", kind: "general" }, new AbortController().signal);

  assert.deepEqual(seen[0], ["glob", "grep", "ls", "read"]);
  assert.ok(!seen[1]!.includes("subagent"), "subagents must not recurse");
  assert.ok(seen[1]!.includes("write"));
});

test("a subagent that exhausts its turns still returns a report", async () => {
  const fs = await import("node:fs");
  const dir = fs.mkdtempSync(join(tmpdir(), "s3code-sub-"));
  fs.writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");

  const registry = new ToolRegistry();
  const { fileTools } = await import("../src/tools/files.ts");
  registry.registerAll(fileTools);

  let turn = 0;
  const provider: Provider = {
    id: "fake",
    async listModels() {
      return [];
    },
    async *stream(request): AsyncGenerator<ProviderDelta, void, void> {
      turn += 1;
      // Tool-enabled turns only ever ask for tool calls, so the turn budget is
      // exhausted with no report written. The forced final call disables tools.
      if (request.tools.length === 0) {
        yield { type: "text", text: "REPORT: found the thing at a.ts:1" };
        yield { type: "done", content: "REPORT: found the thing at a.ts:1", toolCalls: [] };
        return;
      }
      yield {
        type: "done",
        content: "",
        toolCalls: [{ id: `c${turn}`, name: "read", arguments: '{"file_path":"a.ts"}' }],
      };
    },
  };

  const runner = new SubagentRunner({
    config: config({ cwd: dir }),
    provider,
    registry,
    maxTurns: 2,
  });
  const result = await runner.run(
    { name: "r", prompt: "find it", kind: "explore" },
    new AbortController().signal,
  );

  assert.equal(result.stopReason, "max_turns");
  assert.match(result.text, /REPORT: found the thing/);
  // 3 tool turns to exhaust the budget (2 + the reserved report slot), then
  // exactly one forced report turn with tools disabled.
  assert.equal(turn, 4, "3 tool turns + 1 forced report turn");
});

test("subagent concurrency queue releases slots", async () => {
  const registry = new ToolRegistry();
  const provider = fakeProvider(() => "done");
  const runner = new SubagentRunner({ config: config(), provider, registry, maxConcurrency: 1 });
  const tasks = ["1", "2", "3"].map((id) => runner.run({ name: id, prompt: `p${id}`, kind: "explore" }, new AbortController().signal));
  const results = await Promise.all(tasks);
  assert.equal(results.length, 3);
  assert.equal(runner.running, 0);
  assert.deepEqual(results.map((r) => r.name), ["1", "2", "3"]);
});