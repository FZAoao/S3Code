# S3Code

An agentic terminal coding assistant, built from scratch on top of the
[s3.ink](https://s3.ink) OpenAI-compatible API.

S3Code is a small, dependency-free framework: a provider-agnostic agent loop,
a tool layer with real permission gating, and a terminal frontend. It is
designed so the same core can later drive a web UI, an IDE bridge or an MCP
server without touching the agent logic.

```
❯ fix the failing test

s3code › I'll start by finding the test and reading the source.
│ ● Find(**/*.test.*)
  └ ✓ glob **/*.test.* → 1 files (2ms)
│ ● Read(test.js)
  └ ✓ read test.js (4 lines) (1ms)
│ ● Update(calc.js)
  └ ✓ edited calc.js (+1 chars) (0ms)
│ ● Bash(node test.js)
  └ ✓ exit 0 (48ms)

Fixed `calc.js:2` — `add()` returned `a - b`. The test now passes.
```

## Quick start

```bash
npm install
npm run build

cp .env.example .env      # then put your s3.ink token in S3_API_KEY

node dist/cli/index.js "describe this repository"
```

Or install it globally and use the `s3code` command:

```bash
npm link          # exposes `s3code` on your PATH
s3code "explain the build pipeline"
```

### Interactive session

```bash
s3code
```

```
s3code › read src/core/agent.ts and tell me how tool calls are looped
```

Ctrl+C cancels the running turn (twice exits), Ctrl+D exits.

## Architecture

```
src/
├── cli.ts → cli/index.ts     entrypoint: flags → config → mode dispatch
├── cli/
│   ├── args.ts               zero-dependency flag parser + help text
│   ├── theme.ts              ANSI styling, CJK-aware width
│   ├── renderer.ts           agent-bus → terminal transcript
│   ├── input.ts              readline (TTY) / line reader (pipes)
│   ├── approval.ts           permission prompts (interactive + one-shot)
│   ├── markdown.ts           markdown-lite for non-streamed blocks
│   └── repl.ts               interactive session, slash commands
├── core/
│   ├── types.ts              messages, tools, provider contract
│   ├── config.ts             flags → env → .s3code.json → ~/.s3code
│   ├── events.ts             typed event bus (the frontend contract)
│   ├── session.ts            history, usage, persistence
│   ├── prompt.ts             system prompt
│   ├── compaction.ts         context budget + summarisation planning
│   ├── agent.ts              the loop: stream → tools → repeat
│   └── provider/
│       ├── index.ts          provider factory
│       └── openai.ts         OpenAI-compatible SSE + tool_calls + image parts
└── tools/
    ├── index.ts              registry
    ├── workspace.ts          which tools exist (single source of truth)
    ├── files.ts              read / write / edit / ls / glob / grep / delete
    ├── bash.ts               shell with timeout + output cap
    ├── todo.ts               session task list
    └── fs-utils.ts           path jail, walking, globbing
```

### The loop

`Agent.send(prompt)` is one user turn:

1. stream an assistant message from the provider (text, reasoning, tool calls),
2. run each tool call in order, honouring the permission policy,
3. append tool results and repeat,
4. stop when the model stops asking for tools, hits `maxTurns`, or the user
   aborts.

Anything observable is emitted on `AgentBus`, never written to stdout from the
core — which is what makes a second frontend cheap.

### Adding a provider

Implement the `Provider` interface in `src/core/types.ts`:

```ts
interface Provider {
  readonly id: string;
  stream(request: ModelRequest): AsyncGenerator<ProviderDelta, void, void>;
  listModels(signal?: AbortSignal): Promise<string[]>;
}
```

then register it in `src/core/provider/index.ts`.

### Adding a tool

Implement `Tool` and add it to `createWorkspaceTools` in
`src/tools/workspace.ts`. A tool receives the parsed JSON input and a
`ToolContext` with `cwd`, an abort signal, session `state`, and `can()` — the
permission gate it must call before mutating anything.

```ts
export const echoTool: Tool = {
  readOnly: true,
  spec: {
    name: "echo",
    description: "Echo text back.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  async run(input, ctx) {
    return { ok: true, output: String(input.text ?? ""), summary: "echoed" };
  },
};
```

## Permissions

| mode | reads | file writes | bash | use it for |
| --- | --- | --- | --- | --- |
| `auto` (default) | allow | ask (interactive) / allow (one-shot) | safe commands allow, others ask | normal work |
| `plan` | allow | ask | ask | reviewing before changes |
| `yolo` | allow | allow | allow | sandboxes, CI |

- Interactive sessions prompt in the terminal (`y` / `N` / `a` = always allow
  that tool for the session).
- One-shot (`-p`) sessions auto-approve workspace file writes, MCP tools and
  the local headless browser in `auto` mode — all are explicit or scoped to
  this machine — but deny risky shell commands. Add `--yolo` for full autonomy,
  or `--read-only` to forbid all mutations.
- Paths are jailed to the workspace root (`extraDirs` in `.s3code.json` widens
  the jail if you really need it).

## Configuration

Resolution order: CLI flags → environment → `.s3code.json` (project) →
`~/.s3code/config.json` → defaults. `.env` in the working directory is loaded
too.

| variable | default | meaning |
| --- | --- | --- |
| `S3_API_KEY` | — | s3.ink token (required) |
| `S3_BASE_URL` | `https://s3.ink/v1` | API base URL |
| `S3_MODEL` | `deepseek-v4.1-flash` | default model |
| `S3CODE_PERMISSION_MODE` | `auto` | `auto` \| `plan` \| `yolo` |
| `S3CODE_MAX_TOKENS` | `8192` | max output tokens per response |
| `S3CODE_MAX_TURNS` | `40` | tool round trips per user turn |
| `S3CODE_BASH_TIMEOUT_MS` | `120000` | default bash timeout |
| `S3CODE_HOME` | `~/.s3code` | config + session directory |
| `S3CODE_SAVE_SESSIONS` | `true` | persist sessions to disk |
| `S3CODE_MCP_DISABLED` | `false` | ignore every configured MCP server |
| `S3CODE_SUBAGENT_CONCURRENCY` | `3` | parallel subagents |
| `S3CODE_SUBAGENT_MAX_TURNS` | `25` | turn budget per subagent |
| `S3CODE_SUBAGENT_MODEL` | main model | model used by subagents |
| `S3CODE_BROWSER` | `true` | register the browser tool |
| `S3CODE_BROWSER_PATH` | auto | Chromium/Chrome executable |

Inspect what was resolved:

```bash
s3code config
```

### Where sessions live

`S3CODE_HOME` (default `~/.s3code`), falling back to `<workspace>/.s3code` and
then `$TMPDIR/s3code` when the preferred directory is read-only — which is
common in containerised or sandboxed environments. `s3code sessions` prints the
directory actually in use.

```bash
s3code sessions                  # list, with ids
s3code --resume <id>             # continue a session (restores its cwd too)
```

## MCP servers

S3Code is an MCP client for the stdio transport. Add servers to
`.s3code.json` (project) or `~/.s3code/config.json` (global):

```json
{
  "mcpServers": {
    "demo": { "command": "node", "args": ["examples/mcp-demo-server.mjs"] },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "…" }
    }
  }
}
```

A `{ "name": { … } }` map and a `[{ name, command, … }]` array are both
accepted. Each server's tools appear as `mcp__<server>__<tool>`, always go
through the permission gate, and a server that fails to start only logs a
warning — it never blocks the session. `/mcp` lists what is connected.

There is a dependency-free demo server in `examples/mcp-demo-server.mjs`:

```bash
node dist/cli/index.js -p "call the demo system_info tool"
```

## Subagents

The `subagent` tool lets the model fan work out to child agents that run in
parallel, each with its own conversation and context window:

```json
{ "tasks": [
  { "name": "auth", "prompt": "How does login flow through src/…?", "kind": "explore" },
  { "name": "db",   "prompt": "Which migrations touch users?",         "kind": "explore" }
] }
```

- `explore` children get **read-only** tools only (`read ls glob grep`).
- `general` children get the full tool set and are gated like an `edit`.
- At most `subagentConcurrency` run at once (default 3); the rest queue.
- The parent receives **only the reports**, never the children's transcripts —
  which is the whole point: three subagents can read fifty files and the main
  conversation pays for three paragraphs.
- If a child burns its turn budget without writing a report, it gets one forced
  text-only turn to summarise what it found.
- Children cannot spawn children.

Tuning: `S3CODE_SUBAGENT_CONCURRENCY`, `S3CODE_SUBAGENT_MAX_TURNS`,
`S3CODE_SUBAGENT_MODEL` (e.g. a cheaper model for children).

## Computer use (browser)

When a Chromium binary is present, the `browser` tool is registered and the
model can drive a real headless page: `navigate`, `screenshot`, `elements`,
`click`, `click_index`, `type`, `press`, `scroll`, `evaluate`, `text`, `back`.

Every acting action returns a fresh screenshot, so the loop is *see → act →
see*. Screenshots are also saved under `<stateDir>/screenshots/` for auditing.

This works because s3.ink's OpenAI-compatible endpoint accepts image parts:
screenshots are sent as `data:image/png;base64,…` in a follow-up user message
after the tool result, so any vision-capable model can close the loop.

```bash
npm run bench:computer-use     # drives a page and checks the resulting state
```

Requirements: Chromium or Chrome on `PATH`, or set `S3CODE_BROWSER`. Disable
with `S3CODE_BROWSER=0` / `"browser": false` in `.s3code.json`.

**Scope note.** This is *browser* computer use, not desktop control. Driving
arbitrary desktop apps needs a real X11/display server plus `xdotool`-style
input injection; the same `screenshot → model → click(type)` loop would apply,
but headless containers without an X server cannot run it today.

## Context compaction

When the estimated history exceeds the budget (140k tokens by default), the
oldest part of the conversation is summarised *by the model* and spliced in as
a single message, rather than blind truncation, which would make the agent
re-read files it already knows. The cut always lands on a user-message
boundary, so a tool result never gets separated from the call that produced it.
`/compact` triggers it on demand. Compaction failures are non-fatal, and once
the history can no longer be folded (a single unit left) the agent stops
retrying.

The cut is made on *conversational units* (a user message plus everything it
triggered), and the oldest unit is always included — the up-front instruction
is exactly what a tail-only summary would lose. `npm run bench:compaction`
plants a fact at the start of a long session, compacts, and checks the model
can still recall it.

## CLI reference

```
s3code                          interactive session
s3code "prompt"                 one-shot
s3code -p "prompt"              one-shot, explicit
echo "prompt" | s3code          read the prompt from stdin
s3code models                   list models available to your token
s3code sessions                 list saved sessions
s3code config                   print resolved configuration
```

Useful flags: `-m/--model`, `-C/--cwd`, `--auto|--plan|--yolo`,
`--max-turns`, `--max-tokens`, `--reasoning`, `--verbose`, `--json`,
`--read-only`, `--resume <id>`, `--no-color`.

Slash commands inside a session: `/help /model /mode /clear /compact /cost
/tools /todos /mcp /verbose /reasoning /save /exit`.

## Development

```bash
npm run dev              # tsx, no build step
npm run typecheck
npm test                 # node:test, provider mocked
npm run build
```

The test suite covers the pure pieces (glob→regex, path jail, session
rewinding, argument parsing, command safety, compaction planning) and drives a
real MCP server over stdio. The agent loop itself is exercised against the live
API by the one-shot mode.

```bash
npm run demo:mcp              # runs the MCP demo server directly
npm run bench:compaction      # live check that summarisation keeps key facts
npm run bench:subagents       # three parallel subagents answer repo questions
npm run bench:computer-use    # drives a real page and verifies the outcome
```

## Roadmap

- [ ] Web UI on top of `AgentBus`
- [ ] Desktop computer use (X11 + xdotool) where a display server exists
- [ ] Real tokenizer-based context compaction
- [ ] PDF input
## License

MIT