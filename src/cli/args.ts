/**
 * S3Code — argument parsing.
 *
 * Hand-rolled so the CLI has zero runtime dependencies. Supports the common
 * Surface: -p/--print one-shot, --yolo, --plan, -m, --resume…
 */

export type Command = "run" | "help" | "version" | "models" | "sessions" | "config";

export interface Args {
  command: Command;
  /** One-shot prompt from `-p` or the first bare argument. */
  prompt?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  permissionMode?: "auto" | "yolo" | "plan";
  cwd?: string;
  maxTurns?: number;
  maxTokens?: number;
  verbose: boolean;
  showReasoning: boolean;
  json: boolean;
  readOnly: boolean;
  color?: boolean;
  resume?: string;
  sessionId?: string;
  helpFor?: string;
}

export interface ParseResult {
  args: Args;
  errors: string[];
}

const BOOLEAN_FLAGS = new Set([
  "verbose",
  "json",
  "help",
  "version",
  "no-color",
  "reasoning",
  "read-only",
  "yolo",
  "plan",
  "auto",
]);

export function parseArgs(argv: string[]): ParseResult {
  const args: Args = {
    command: "run",
    verbose: false,
    showReasoning: false,
    json: false,
    readOnly: false,
  };
  const errors: string[] = [];
  const positional: string[] = [];

  const takeValue = (flag: string, index: number, inline?: string): string | undefined => {
    if (inline !== undefined) return inline;
    const next = argv[index + 1];
    if (next === undefined || (next.startsWith("-") && next !== "-")) {
      errors.push(`missing value for ${flag}`);
      return undefined;
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);

    if (BOOLEAN_FLAGS.has(flag.slice(2))) {
      switch (flag) {
        case "--verbose":
          args.verbose = true;
          break;
        case "--json":
          args.json = true;
          break;
        case "--help":
          args.helpFor = inline;
          args.command = "help";
          break;
        case "--version":
          args.command = "version";
          break;
        case "--no-color":
          args.color = false;
          break;
        case "--reasoning":
          args.showReasoning = true;
          break;
        case "--read-only":
          args.readOnly = true;
          break;
        case "--yolo":
          args.permissionMode = "yolo";
          break;
        case "--plan":
          args.permissionMode = "plan";
          break;
        case "--auto":
          args.permissionMode = "auto";
          break;
        default:
          errors.push(`unknown flag: ${flag}`);
      }
      continue;
    }

    switch (flag) {
      case "-p":
      case "--print": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          args.prompt = value;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "-m":
      case "--model": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          args.model = value;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "--base-url": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          args.baseUrl = value;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "--api-key": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          args.apiKey = value;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "-C":
      case "--cwd": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          args.cwd = value;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "--max-turns": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          const n = Number(value);
          if (!Number.isFinite(n) || n < 1) errors.push(`invalid --max-turns: ${value}`);
          else args.maxTurns = n;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "--max-tokens": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          const n = Number(value);
          if (!Number.isFinite(n) || n < 1) errors.push(`invalid --max-tokens: ${value}`);
          else args.maxTokens = n;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "--resume": {
        const value = takeValue(flag, i, inline);
        if (value !== undefined) {
          args.resume = value;
          i += inline === undefined ? 1 : 0;
        }
        break;
      }
      case "--color": {
        args.color = true;
        break;
      }
      default:
        errors.push(`unknown flag: ${flag}`);
    }
  }

  if (!args.prompt && positional.length) args.prompt = positional.join(" ");
  const [first] = positional;
  if (positional.length === 1 && !argv.some((a) => a === "-p" || a === "--print")) {
    if (first === "models") args.command = "models";
    else if (first === "sessions") args.command = "sessions";
    else if (first === "config") args.command = "config";
    else if (first === "help") args.command = "help";
    else if (first === "version") args.command = "version";
  }
  if (args.command !== "run" && positional.length === 1) args.prompt = undefined;

  return { args, errors };
}

export const HELP_TEXT = `S3Code — a terminal coding agent powered by the s3.ink API

Usage
  s3code                          start an interactive session
  s3code "fix the failing test"   one-shot prompt, then exit
  s3code -p "…"                   same, explicit
  echo "…" | s3code               read the prompt from stdin

Options
  -m, --model <name>     model id (default: $S3_MODEL or deepseek-v4.1-flash)
  -p, --print <prompt>   run a single prompt non-interactively
  -C, --cwd <dir>        workspace root (default: current directory)
      --auto             auto-approve reads and safe commands (default)
      --yolo             never ask for permission
      --plan             ask before every write/bash call
      --max-turns <n>    max assistant↔tool round trips per turn (default 40)
      --max-tokens <n>   max output tokens per response (default 8192)
      --read-only        never modify files, even in --auto mode
      --reasoning        stream the model's reasoning text
      --verbose          show tool output in the transcript
      --json             machine-readable event stream (one-shot mode)
      --no-color         disable ANSI colors
      --resume <id>      resume a saved session
      --api-key <key>    override S3_API_KEY
      --base-url <url>   override the API base URL
  -h, --help             show this help
  -v, --version          show the version

Commands
  s3code models          list models available to your token
  s3code sessions        list saved sessions
  s3code config          print the resolved configuration

Environment
  S3_API_KEY             API token for s3.ink
  S3_BASE_URL            API base URL (default https://s3.ink/v1)
  S3_MODEL               default model
  S3CODE_HOME            config/session directory (default ~/.s3code)

Inside a session
  /help  /model  /mode  /clear  /compact  /cost  /tools  /verbose
  /reasoning  /save  /exit
  Ctrl+C cancels the running turn; twice exits. Ctrl+D exits.`;

export const SLASH_HELP = `Slash commands
  /help               show this help
  /model [name]       show or switch the model
  /mode [auto|yolo|plan]   show or switch the permission mode
  /clear              clear the conversation history
  /compact            drop old messages to free context
  /cost               show token usage for this session
  /tools              list the available tools
  /verbose            toggle tool output
  /reasoning          toggle reasoning stream
  /mcp                list configured MCP servers and their tools
  /save               save the session to ~/.s3code/sessions
  /exit               quit (Ctrl+D works too)`;
