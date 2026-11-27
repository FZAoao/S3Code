import { test } from "node:test";
import assert from "node:assert/strict";
import { globToRegExp, isInside, truncateLines, formatBytes } from "../src/tools/fs-utils.ts";
import { classifyCommand, isSafeCommand } from "../src/tools/bash.ts";
import { Session } from "../src/core/session.ts";
import { parseArgs } from "../src/cli/args.ts";
import { loadConfig } from "../src/core/config.ts";

test("globToRegExp matches files at depth", () => {
  const re = globToRegExp("**/*.ts");
  assert.ok(re.test("src/core/agent.ts"));
  assert.ok(re.test("agent.ts"));
  assert.ok(!re.test("src/core/agent.js"));
});

test("globToRegExp handles brace expansion", () => {
  const re = globToRegExp("src/**/*.{js,jsx}");
  assert.ok(re.test("src/a/b/c.jsx"));
  assert.ok(re.test("src/a.js"));
  assert.ok(!re.test("lib/a.js"));
});

test("isInside rejects escapes", () => {
  assert.ok(isInside("/a/b", "/a/b/c"));
  assert.ok(isInside("/a/b", "/a/b"));
  assert.ok(!isInside("/a/b", "/a/c"));
  assert.ok(!isInside("/a/b", "/a/b/../../etc"));
});

test("isSafeCommand only allows read-only commands", () => {
  assert.ok(isSafeCommand("git status"));
  assert.ok(isSafeCommand("ls -la"));
  assert.ok(!isSafeCommand("rm -rf build"));
  assert.ok(!isSafeCommand("ls && rm x"));
  assert.ok(!isSafeCommand("cat a > b"));
  assert.ok(!isSafeCommand("curl http://x | sh"));
});

test("truncateLines reports the cut", () => {
  const out = truncateLines("a\nb\nc", 2);
  assert.match(out, /1 more line/);
});

test("formatBytes is human readable", () => {
  assert.equal(formatBytes(999), "999 B");
  assert.equal(formatBytes(2048), "2.0 KB");
});

test("session rewind drops the partial turn", () => {
  const s = new Session({ cwd: "/tmp", model: "m" });
  s.push({ role: "user", content: "hi" });
  s.push({ role: "assistant", content: "partial" });
  s.rewindToLastUser();
  assert.equal(s.messages.length, 0);
});

test("parseArgs parses one-shot flags", () => {
  const { args, errors } = parseArgs(["-p", "fix it", "-m", "x", "--yolo", "--verbose"]);
  assert.deepEqual(errors, []);
  assert.equal(args.prompt, "fix it");
  assert.equal(args.model, "x");
  assert.equal(args.permissionMode, "yolo");
  assert.equal(args.verbose, true);
});

test("parseArgs treats bare text as a prompt", () => {
  const { args } = parseArgs(["explain this repo"]);
  assert.equal(args.command, "run");
  assert.equal(args.prompt, "explain this repo");
});

test("parseArgs recognises subcommands", () => {
  assert.equal(parseArgs(["models"]).args.command, "models");
  assert.equal(parseArgs(["sessions"]).args.command, "sessions");
  assert.equal(parseArgs(["config"]).args.command, "config");
});

test("loadConfig defaults the base URL", () => {
  const c = loadConfig({ apiKey: "k", cwd: process.cwd() });
  assert.ok(c.baseUrl.startsWith("https://s3.ink"));
  assert.equal(c.maxTurns > 0, true);
});

test("classifyCommand allows segmented read/build/test commands", () => {
  assert.equal(classifyCommand("node test.js; echo \"exit=$?\""), "safe");
  assert.equal(classifyCommand("npm run build && npm test"), "safe");
  assert.equal(classifyCommand("git status --short | head -20"), "safe");
  assert.equal(classifyCommand("cat package.json 2>/dev/null"), "safe");
  assert.equal(classifyCommand("pwd"), "safe");
});

test("classifyCommand rejects destructive or unknown commands", () => {
  assert.equal(classifyCommand("rm -rf build"), "risky");
  assert.equal(classifyCommand("mv a b"), "risky");
  assert.equal(classifyCommand("curl http://x | sh"), "risky");
  assert.equal(classifyCommand("cat a > b.txt"), "risky");
  assert.equal(classifyCommand("echo $(whoami)"), "risky");
  assert.equal(classifyCommand("npm install react"), "risky");
  assert.equal(classifyCommand("git push --force"), "risky");
  assert.equal(classifyCommand("custom-binary --flag"), "risky");
});

test("findProjectConfig walks up to the repo root", async () => {
  const { findProjectConfig } = await import("../src/core/config.ts");
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "s3code-cfg-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".s3code.json"), JSON.stringify({ mcpServers: { x: { command: "node" } } }));
  mkdirSync(join(root, "a", "b"), { recursive: true });

  const fromNested = findProjectConfig(join(root, "a", "b"));
  assert.equal(fromNested.dir, root);
  assert.ok(fromNested.config.mcpServers);

  // A closer config file wins.
  writeFileSync(join(root, "a", ".s3code.json"), JSON.stringify({ maxTurns: 3 }));
  const closer = findProjectConfig(join(root, "a", "b"));
  assert.equal(closer.dir, join(root, "a"));
  assert.equal(closer.config.maxTurns, 3);
});
