#!/usr/bin/env node
/**
 * Compaction recall benchmark (needs a live API key).
 *
 * Plants a fact at the very start of a long session, forces compaction, then
 * asks for the fact back. A summary that loses the opening context fails this.
 *
 *   node scripts/bench-compaction.mjs
 */
import { loadConfig } from "../dist/core/config.js";
import { Session } from "../dist/core/session.js";
import { Agent } from "../dist/core/agent.js";
import { createProvider } from "../dist/core/provider/index.js";
import { ToolRegistry } from "../dist/tools/index.js";

const FACT = "ZEBRA-42";
const config = loadConfig({});
const session = new Session({ cwd: config.cwd, model: config.model });

session.push({
  role: "user",
  content: `Remember this: the deploy token for staging is ${FACT} and the release window is Tuesday 03:00 UTC. Reply just OK.`,
});
session.push({ role: "assistant", content: "OK." });
for (let i = 0; i < 40; i++) {
  session.push({ role: "user", content: `Look at chunk ${i} please.` });
  session.push({ role: "assistant", content: "filler: " + "the quick brown fox jumps over the lazy dog. ".repeat(200) });
  session.push({ role: "assistant", content: `Read chunk ${i}.`.repeat(30) });
}

console.log(`history: ${session.messages.length} messages, ~${session.estimateTokens()} tokens`);
const agent = new Agent({
  config,
  session,
  provider: createProvider({ config }),
  registry: new ToolRegistry(),
  approve: async () => "allow",
  compactThreshold: 12_000,
});
agent.bus.on("notice", ({ message }) => console.log("notice:", message));

const after = await agent.compact();
console.log(`after compaction: ${after} messages, ~${session.estimateTokens()} tokens`);

const result = await agent.send("What is the staging deploy token? Answer with just the token.");
const answer = result.text.trim();
console.log("answer:", answer);
console.log(answer.includes(FACT) ? "PASS: fact survived compaction" : `FAIL: fact lost (expected ${FACT})`);
process.exit(answer.includes(FACT) ? 0 : 1);
