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
│   ├── agent.ts              the loop: stream → tools → repeat
│   └── provider/
│       ├── index.ts          provider factory
│       └── openai.ts         OpenAI-compatible SSE + tool_calls assembly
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
- One-shot (`-p`) sessions auto-approve workspace file writes in `auto` mode —
  that is the point of `-p "fix this"` — but deny risky shell commands.
  Add `--yolo` for full autonomy, or `--read-only` to forbid all mutations.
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

Inspect what was resolved:

```bash
s3code config
```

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
/tools /todos /verbose /reasoning /save /exit`.

## Development

```bash
npm run dev              # tsx, no build step
npm run typecheck
npm test                 # node:test, provider mocked
npm run build
```

The test suite covers the pure pieces (glob→regex, path jail, session
rewinding, argument parsing, command safety). The agent loop is exercised
against the live API by the one-shot mode.

## Roadmap

- [ ] Web UI on top of `AgentBus`
- [ ] MCP client for external tools
- [ ] Subagent dispatch
- [ ] Real tokenizer-based context compaction
- [ ] Image/PDF input

## License

MIT