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
import { parseArgs, HELP_TEXT } from "./args.js";
import { Theme } from "./theme.js";
import { Renderer } from "./renderer.js";
import { createNonInteractiveApproval } from "./approval.js";
import { Repl } from "./repl.js";
import { loadConfig, sessionsDir, type Config } from "../core/config.js";
import { Session } from "../core/session.js";
import { Agent } from "../core/agent.js";
import { createProvider } from "../core/provider/index.js";
import { ToolRegistry } from "../tools/index.js";
import { createWorkspaceTools } from "../tools/workspace.js";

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

function buildRegistry(config: Config): ToolRegistry {
  return new ToolRegistry().registerAll(
    createWorkspaceTools({ bashTimeoutMs: config.bashTimeoutMs }),
  );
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
    const list = Session.list();
    if (!list.length) {
      process.stdout.write(theme.gray(`no saved sessions in ${sessionsDir()}\n`));
      return 0;
    }
    for (const meta of list.slice(0, 30)) {
      process.stdout.write(
        `  ${theme.bold(meta.id)}  ${theme.gray(meta.model)}  ${theme.gray(meta.updatedAt)}\n    ${theme.gray(meta.cwd)}\n`,
      );
    }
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

  const registry = buildRegistry(config);

  if (args.prompt) {
    const session = args.resume ? Session.load(args.resume) : undefined;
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

  const session = (args.resume ? Session.load(args.resume) : undefined) ??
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
