# S3Code architecture

## Layers

```
        ┌──────────────────────────────────────────┐
        │  frontend  (src/cli)                     │
        │  reads AgentBus events, writes stdout    │
        └──────────────┬───────────────────────────┘
                       │ AgentBus (typed events)
        ┌──────────────▼───────────────────────────┐
        │  agent loop  (src/core/agent.ts)         │
        │  stream → tool calls → results → repeat  │
        └───────┬─────────────────────┬────────────┘
                │                     │
      ┌─────────▼────────┐   ┌────────▼──────────┐
      │ provider         │   │ tool registry     │
      │ OpenAI-compatible│   │ fs / bash / todo  │
      │ /chat/completions│   │ + mcp bridge      │
      └──────────────────┘   │ + permission gate │
                             └─────────┬─────────┘
                                       │ JSON-RPC (stdio)
                             ┌─────────▼─────────┐
                             │ MCP servers       │
                             └───────────────────┘
```

The core never prints. A frontend subscribes to `AgentBus` and renders. That is
the whole extension point: a web UI subscribes to the same events and posts
`agent.send()` calls.

## Data flow of one turn

1. `Agent.send(text)` pushes the user message and opens an `AbortController`.
2. Each iteration:
   - `trimHistory()` compacts if the estimated context is over budget,
   - `provider.stream()` yields `text` / `reasoning` deltas, then a `done`
     delta containing the assembled content, tool calls and usage,
   - assistant text and reasoning are re-emitted on the bus for the renderer,
   - if there are tool calls, each one runs through the registry:
     parse JSON → permission gate → `tool.run(input, ctx)` → result message,
   - tool result messages are appended and the loop repeats.
3. The loop ends on: no tool calls, `maxTurns`, abort, or a provider error.
   On error the partial assistant message is rewound so the next turn is clean.
4. If `saveSessions` is on, the session is written to `~/.s3code/sessions`.

## Message model

Messages are a provider-neutral subset of the OpenAI chat format:

```ts
type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  toolCalls?: ToolCall[];     // assistant
  toolCallId?: string;        // tool result
  name?: string;              // tool result
  reasoning?: string;         // assistant (kept for transparency)
};
```

`provider/openai.ts` maps this to the wire format and back. Streaming
`tool_calls` arrive as fragments keyed by `index`; they are accumulated
verbatim and assembled only at the end, so partial JSON never reaches the
tools.

## Context compaction

`core/compaction.ts` holds the pure logic:

- `estimateTokens()` — chars / 3.2, calibrated for mixed English/CJK traffic.
- `planCompaction()` — decides the cut point. It walks forward to the next
  user message so the kept part never starts mid-tool-usage, returns disabled
  when under budget, and caps one pass at a fraction of the history.
- `transcriptForSummary()` — flattens the cut part for the summariser, with
  per-message truncation so one huge tool output cannot dominate.
- `summaryMessage()` — the synthetic `user` message that replaces it.

`Agent.maybeCompact()` runs before every provider call; `Agent.compact()` (the
`/compact` command) forces it. The summary call goes through the same
`Provider`, so it works with any backend.

## MCP integration

```
core/config.ts     McpServerConfig (map or array form in .s3code.json)
      │
mcp/client.ts      McpClient: spawn → initialize → notifications/initialized
      │            → tools/list / tools/call; JSON-RPC ids, timeouts,
      │            stderr forwarding, robust exit handling
mcp/bridge.ts      each MCP tool → Tool named mcp__<server>__<tool>
```

MCP tools are mutating by default: they always pass through `ctx.can()`. A
server that fails to start produces one warning line and zero tools; the
session continues. Child processes are closed on `exit`/`SIGTERM`.

## Permission model

`ToolContext.can(request)` is the single gate. The agent decides:

- read-only tools + `todo` are allowed in `auto`,
- `bash` is allowed when `classifyCommand()` says the whole command is safe,
- everything else goes to the approval handler, which either prompts
  (interactive), allows workspace writes (one-shot `auto`), or denies.

`Tool.run` is responsible for calling `can()` before mutating; tools that
forget cannot mutate anything because path resolution is jailed to the
workspace root by `resolveInside()`.

One-shot sessions apply the same rules minus the prompt: workspace writes and
MCP tools are allowed (both are explicit and scoped), risky bash is denied.

## Adding features

| need | change |
| --- | --- |
| a new tool | `src/tools/*.ts` + register in `workspace.ts` |
| an external tool server | `mcpServers` in `.s3code.json` — no code |
| a new provider dialect | implement `Provider`, register in `provider/index.ts` |
| a new frontend | subscribe to `AgentBus`, call `Agent.send()` |
| a new event | extend `AgentEvents` in `core/events.ts` |

No file outside the touched layer needs to know about the change.
