#!/usr/bin/env node
/**
 * Subagent benchmark (needs a live API key).
 *
 * Asks the model to answer three independent questions about this very
 * repository. A correct run shows parallel `subagent` dispatch and a final
 * answer containing all three facts.
 */
import { loadConfig } from "../dist/core/config.js";
import { Session } from "../dist/core/session.js";
import { Agent } from "../dist/core/agent.js";
import { createProvider } from "../dist/core/provider/index.js";
import { createWorkspaceTools } from "../dist/tools/workspace.js";
import { ToolRegistry } from "../dist/tools/index.js";

const config = loadConfig({});
const provider = createProvider({ config });
const registry = new ToolRegistry();
const started = Date.now();
const runs = [];

/** @type {import("../dist/tools/workspace.js").SubagentOptions} */
const subagents = {
  config,
  provider,
  registry,
  maxConcurrency: 3,
  maxTurns: 8,
  onEvent: (_kind, event) => {
    if (event.type !== "tool") return;
    if (event.detail === "starting") {
      runs.push({ name: event.name, at: Date.now() - started, end: undefined });
    } else {
      const run = runs.find((r) => r.name === event.name && r.end === undefined);
      if (run) run.end = Date.now() - started;
    }
    process.stderr.write(`  [${event.name}] ${event.detail}\n`);
  },
};
registry.registerAll(createWorkspaceTools({ bashTimeoutMs: 5000, subagents }));
subagents.registry = registry;

const agent = new Agent({
  config,
  session: new Session({ cwd: config.cwd, model: config.model }),
  provider,
  registry,
  approve: async () => "allow",
});

const result = await agent.send(
  "Use the subagent tool with three explore tasks running concurrently to find out, in this repository:\n" +
    "1) which file defines the permission modes and their names\n" +
    "2) the exact HTTP method and path the provider uses to detect models\n" +
    "3) the name of the module that plans context compaction\n" +
    "Then list the three answers with file:line references.",
);

console.log(result.text);
const overlaps = runs.some((a) => runs.some((b) => a !== b && a.at < (b.end ?? Infinity) && b.at < (a.end ?? Infinity)));
const text = result.text.toLowerCase();
const ok = overlaps && text.includes("compaction") && /models|get/.test(text) && /auto|yolo|plan/.test(text);
console.log(`runs: ${runs.length}, overlapped: ${overlaps}, total ${Date.now() - started}ms`);
console.log(ok ? "PASS: parallel subagents produced a combined answer" : "FAIL: expected overlap and the three facts");
process.exit(ok ? 0 : 1);
