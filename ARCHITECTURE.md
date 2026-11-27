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
      │ /chat/completions│   │ + permission gate │
      └──────────────────┘   └───────────────────┘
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

## Permission model

`ToolContext.can(request)` is the single gate. The agent decides:

- read-only tools + `todo` are allowed in `auto`,
- `bash` is allowed when `classifyCommand()` says the whole command is safe,
- everything else goes to the approval handler, which either prompts
  (interactive), allows workspace writes (one-shot `auto`), or denies.

`Tool.run` is responsible for calling `can()` before mutating; tools that
forget cannot mutate anything because path resolution is jailed to the
workspace root by `resolveInside()`.

## Adding features

| need | change |
| --- | --- |
| a new tool | `src/tools/*.ts` + register in `workspace.ts` |
| a new provider dialect | implement `Provider`, register in `provider/index.ts` |
| a new frontend | subscribe to `AgentBus`, call `Agent.send()` |
| a new event | extend `AgentEvents` in `core/events.ts` |

No file outside the touched layer needs to know about the change.
