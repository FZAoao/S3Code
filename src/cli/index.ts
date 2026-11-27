#!/usr/bin/env node
/**
 * S3Code — CLI entrypoint.
 *
 * Responsibilities are deliberately narrow: parse flags, resolve config,
 * construct the pieces, dispatch to a mode (REPL / one-shot / utility command).
 * The framework lives in `src/core` and `src/tools`, so an alternate frontend
 * (web, TUI, IDE) can reuse everything below this file.
 */

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, HELP_TEXT, type Args } from "./args.js";
import { Theme } from "./theme.js";
import { Renderer } from "./renderer.js";
import { createNonInteractiveApproval } from "./approval.js";
import { Repl } from "./repl.js";
import { loadConfig, sessionsDir, stateDir, type Config } from "../core/config.js";
import { Session } from "../core/session.js";
import { Agent } from "../core/agent.js";
import { createProvider } from "../core/provider/index.js";
import { ToolRegistry } from "../tools/index.js";
import { createWorkspaceTools, type SubagentOptions } from "../tools/workspace.js";
import { bridgeMcpServers } from "../mcp/bridge.js";
import { shutdownBrowsers, browserChildren } from "../browser/tool.js";
import type { McpClient } from "../mcp/client.js";

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const candidate of [join(here, "..", "package.json"), join(here, "..", "..", "package.json")]) {
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, "utf8")) as { version?: string };
        if (pkg.version) return pkg.version;
      }
    }
  } catch {
    /* fall through */
  }
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function fatal(theme: Theme, message: string, hint?: string): never {
  process.stderr.write("\n" + theme.red("s3code: " + message) + "\n");
  if (hint) process.stderr.write(theme.gray(hint) + "\n");
  process.stderr.write("\n");
  process.exit(1);
}

async function buildRegistry(
  config: Config,
  theme: Theme,
  wantsMcp: boolean,
  subagents?: SubagentOptions,
): Promise<{ registry: ToolRegistry; clients: McpClient[] }> {
  const registry = new ToolRegistry().registerAll(
    createWorkspaceTools({
      bashTimeoutMs: config.bashTimeoutMs,
      ...(subagents ? { subagents } : {}),
      ...(config.browserEnabled
        ? {
            browser: {
              stateDir: stateDir(config.cwd),
              ...(config.browserExecutable ? { executable: config.browserExecutable } : {}),
              width: config.browserWidth,
              height: config.browserHeight,
            },
          }
        : {}),
    }),
  );
  if (!wantsMcp || config.mcpDisabled || !config.mcpServers.length) {
    return { registry, clients: [] };
  }
  // Relative paths in an MCP server definition resolve against the config file
  // that declared it, which may be a parent directory of the workspace.
  const servers = config.mcpServers.map((server) => {
    const base = server.source ?? config.cwd;
    return {
      ...server,
      command: server.command.includes("/") ? resolve(base, server.command) : server.command,
      args: (server.args ?? []).map((arg) =>
        arg.startsWith("/") || !arg.includes("/") ? arg : resolve(base, arg),
      ),
      cwd: server.cwd ? resolve(base, server.cwd) : config.cwd,
    };
  });
  const bridged = await bridgeMcpServers(servers, {
    log: (message) => process.stderr.write(theme.dim(message) + "\n"),
    requestTimeoutMs: Math.min(config.requestTimeoutMs, 30_000),
  });
  registry.registerAll(bridged.tools);
  return { registry, clients: bridged.clients };
}

/**
 * Close MCP child processes before the process exits.
 *
 * The `exit` handler must be synchronous — Node will not await a promise
 * there — so it calls `dispose()`, which kills the children immediately.
 * Every code path that knows it is done calls `closeMcp()` to exit cleanly.
 */
function installMcpCleanup(clients: McpClient[]): void {
  if (!clients.length) return;
  const dispose = () => {
    for (const client of clients) client.dispose();
  };
  process.once("exit", dispose);
  process.once("SIGTERM", () => {
    dispose();
    process.exit(143);
  });
}

/** Kill any Chromium this process launched, even if the session crashed. */
function installBrowserCleanup(enabled: boolean): void {
  if (!enabled) return;
  process.once("exit", () => {
    for (const child of browserChildren) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });
  process.once("SIGTERM", () => {
    for (const child of browserChildren) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });
}

async function closeMcp(clients: McpClient[]): Promise<void> {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
}

async function runOneShot(
  prompt: string,
  config: Config,
  registry: ToolRegistry,
  theme: Theme,
  options: { json: boolean; verbose: boolean; showReasoning: boolean; readOnly?: boolean },
): Promise<number> {
  const provider = createProvider({ config });
  const session = new Session({ cwd: config.cwd, model: config.model });
  const agent = new Agent({
    config,
    session,
    provider,
    registry,
    approve: createNonInteractiveApproval({
      mode: config.permissionMode,
      readOnly: options.readOnly,
      log: (message) => process.stderr.write(theme.yellow("  " + message) + "\n"),
    }),
  });

  const renderer = new Renderer(agent.bus, {
    theme,
    verbose: options.verbose || options.json,
    showReasoning: options.showReasoning,
  });
  if (!options.json) renderer.attach();

  const result = await agent.send(prompt);
  if (options.json) {
    process.stdout.write(
      JSON.stringify(
        {
          text: result.text,
          turns: result.turns,
          stopReason: result.stopReason,
          usage: session.usage,
          sessionId: session.id,
          messages: session.messages,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write("\n");
  }
  return result.stopReason === "error" ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const { args, errors } = parseArgs(argv);
  const version = readVersion();
  const colorDefault = args.color ?? true;
  const theme = new Theme({ color: colorDefault });

  if (errors.length) {
    for (const error of errors) process.stderr.write(theme.red("error: " + error) + "\n");
    process.stderr.write(theme.gray("\ntry `s3code --help`\n"));
    return 2;
  }

  if (args.command === "version") {
    process.stdout.write(version + "\n");
    return 0;
  }
  if (args.command === "help") {
    process.stdout.write(HELP_TEXT + "\n");
    return 0;
  }

  if (args.resume && args.command === "run") {
    const saved = Session.load(args.resume, sessionsDir(resolve(args.cwd ?? process.cwd())));
    if (saved?.cwd && existsSync(saved.cwd)) process.chdir(saved.cwd);
  }

  const config = loadConfig({
    ...(args.model ? { model: args.model } : {}),
    ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
    ...(args.apiKey ? { apiKey: args.apiKey } : {}),
    ...(args.cwd ? { cwd: resolve(args.cwd) } : {}),
    ...(args.maxTurns ? { maxTurns: args.maxTurns } : {}),
    ...(args.maxTokens ? { maxTokens: args.maxTokens } : {}),
    ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
    ...(args.color !== undefined ? { color: args.color } : {}),
  });

  if (args.command === "config") {
    process.stdout.write(
      JSON.stringify({ ...config, apiKey: config.apiKey ? maskKey(config.apiKey) : "" }, null, 2) + "\n",
    );
    return 0;
  }

  if (args.command === "sessions") {
    const dir = sessionsDir(config.cwd);
    const list = Session.list(dir);
    if (!list.length) {
      process.stdout.write(theme.gray(`no saved sessions in ${dir}\n`));
      return 0;
    }
    process.stdout.write(theme.gray(`sessions in ${dir}\n`));
    for (const meta of list.slice(0, 30)) {
      process.stdout.write(
        `  ${theme.bold(meta.id)}  ${theme.gray(meta.model)}  ${theme.gray(meta.updatedAt)}  ${theme.gray(meta.cwd)}\n`,
      );
    }
    process.stdout.write(theme.gray(`\nresume with: s3code --resume <id>\n`));
    return 0;
  }

  if (args.command === "models") {
    if (!config.apiKey) fatal(theme, "no API key configured", "Set S3_API_KEY, or run `mkdir -p ~/.s3code && echo '{\"apiKey\":\"sk-...\"}' > ~/.s3code/config.json`");
    const provider = createProvider({ config });
    try {
      const models = await provider.listModels();
      process.stdout.write(models.map((m) => `  ${m}`).join("\n") + "\n");
      return 0;
    } catch (error) {
      fatal(theme, `could not list models: ${(error as Error).message}`);
    }
  }

  // Everything below needs credentials.
  if (!config.apiKey) {
    fatal(
      theme,
      "no API key configured",
      "Set S3_API_KEY in your environment or in .env, or run `s3code config` to inspect resolution.",
    );
  }

  // The subagent tool needs a registry and a provider, so it is wired after
  // the base registry exists: the runner reads tools from it at call time.
  const provider = createProvider({ config });
  const subagents: SubagentOptions = {
    config,
    provider,
    registry: undefined as unknown as ToolRegistry,
    maxConcurrency: config.subagentConcurrency,
    maxTurns: config.subagentMaxTurns,
    ...(config.subagentModel ? { model: config.subagentModel } : {}),
    onEvent: (kind, event) => {
      if (event.type === "tool") {
        process.stderr.write(theme.dim(`  [subagent] ${event.name}: ${event.detail}\n`));
      }
    },
  };
  installBrowserCleanup(config.browserEnabled);
  const { registry, clients } = await buildRegistry(
    config,
    theme,
    args.command === "run" || args.command === "models",
    subagents,
  );
  subagents.registry = registry;
  installMcpCleanup(clients);
  try {
    return await dispatch(args, config, registry, theme, version);
  } finally {
    await shutdownBrowsers();
    await closeMcp(clients);
  }
}

/** Everything after the registry is built. */
async function dispatch(
  args: Args,
  config: Config,
  registry: ToolRegistry,
  theme: Theme,
  version: string,
): Promise<number> {
  if (args.prompt) {
    const session = args.resume ? loadSession(args.resume, config.cwd, theme) : undefined;
    if (session) {
      // One-shot with history: reuse the restored session.
      const provider = createProvider({ config });
      const agent = new Agent({
        config,
        session,
        provider,
        registry,
        approve: createNonInteractiveApproval({
          mode: config.permissionMode,
          readOnly: args.readOnly,
          log: (m) => process.stderr.write(theme.yellow("  " + m) + "\n"),
        }),
      });
      const renderer = new Renderer(agent.bus, {
        theme,
        verbose: args.verbose,
        showReasoning: args.showReasoning,
      });
      if (!args.json) renderer.attach();
      const result = await agent.send(args.prompt);
      if (!args.json) process.stdout.write("\n");
      else process.stdout.write(JSON.stringify({ text: result.text }, null, 2) + "\n");
      return result.stopReason === "error" ? 1 : 0;
    }

    if (!process.stdin.isTTY && args.prompt === "-") {
      args.prompt = await readStdin();
    }
    return runOneShot(args.prompt, config, registry, theme, {
      json: args.json,
      verbose: args.verbose,
      showReasoning: args.showReasoning,
      readOnly: args.readOnly,
    });
  }

  // Interactive: a piped stdin behaves like a one-shot prompt.
  if (!process.stdin.isTTY) {
    const piped = await readStdin();
    if (piped.trim()) {
      return runOneShot(piped, config, registry, theme, {
        json: args.json,
        verbose: args.verbose,
        showReasoning: args.showReasoning,
        readOnly: args.readOnly,
      });
    }
  }

  const session = (args.resume ? loadSession(args.resume, config.cwd, theme) : undefined) ??
    new Session({ cwd: config.cwd, model: config.model });

  const repl = new Repl({
    config,
    session,
    provider: createProvider({ config }),
    registry,
    version,
    verbose: args.verbose,
    showReasoning: args.showReasoning,
  });
  await repl.run();
  return 0;
}

/**
 * Load a session by id. A saved session carries the workspace it was created
 * in; resuming it changes the working directory so relative paths still mean
 * the same thing.
 */
function loadSession(id: string, fallbackCwd: string, theme: Theme): Session | undefined {
  const session = Session.load(id, sessionsDir(fallbackCwd));
  if (!session) {
    process.stderr.write(theme.yellow(`warning: no saved session "${id}"\n`));
    process.stderr.write(theme.gray(`  looked in ${sessionsDir(fallbackCwd)}; run \`s3code sessions\`\n`));
    return undefined;
  }
  if (session.cwd && session.cwd !== fallbackCwd && existsSync(session.cwd)) {
    process.stderr.write(theme.gray(`  resuming in ${session.cwd}\n`));
    process.chdir(session.cwd);
  }
  return session;
}

function maskKey(key: string): string {
  if (key.length <= 12) return "****";
  return key.slice(0, 6) + "…" + key.slice(-4);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

main(process.argv.slice(2))
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`s3code: fatal: ${message}\n`);
    process.exitCode = 1;
  });
