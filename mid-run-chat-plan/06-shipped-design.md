# 06 — Shipped design (supersedes parts of 02/03)

Goal: a message sent while Kiko is working gets an answer right away, and the running work keeps going. Additions the user
makes ("also make the button green") reach the running agent at its next tool boundary.

Tracing the code changed the plan. pi already has the two primitives the plan rebuilt by hand:

| Plan (02/03) | Shipped | Why |
| --- | --- | --- |
| `tock_midrun_exchanges` SQLite table + `afterEntryId` anchoring | A display-only pi entry, `kind: "kiko.midrun"`, no `model` field | pi entries without `model` are "display or bookkeeping entries". The exchange is persisted, ordered, reload-safe and multi-tab synced by the transcript itself. The model never sees it, so it can't break `tool_use`/`tool_result` adjacency. |
| `<mid_run_exchanges>` prompt section, `afterResponse` delivery marking, `RunSettlement` wake | `harness.submit(input, { whenBusy: "steer" })` | pi joins the input to the running work after the current tool round, atomically. If the run already ended, the same call starts a new run. No settlement race, no retry double-delivery, no dangling `tool_use`. |
| Zombie handoffs after Stop | pi `abort` withdraws queued inputs (default `onAbort: "withdraw"`) and the in-flight side reply is aborted | Stop already means "withdraw everything queued". |
| New dual-stream `ChatStreaming.midrunId` | `ChatStreaming.midrun: Record<operationId, string \| null>` | Optional field; older clients ignore it. Server never bumps `rev` for it, so the main answer's stream is untouched. |
| `Steer now` / `Cancel` for handoffs | The existing `QueueStrip` | A handoff waits in `pi.inbox` until the tool round ends, so it is already a queued send. |

Out of scope for v1: the HTTP `/api/chat` edge loop (not the web app's path), recursive side replies in subagent sessions.

## Data shapes (`packages/protocol/src/midrun.ts`)

```ts
MIDRUN_ENTRY_KIND = "kiko.midrun"        // display-only exchange entry
MIDRUN_STEER_KIND = "kiko.midrun.steer"  // InputEntry kind of a handoff; model sees it as a user message, UI hides it
MidRunRoute = "answer" | "handoff" | "stop"
MidRunStatus = "answered" | "handed_off" | "stopped" | "failed" | "cancelled"
MidRunEntryData = { operationId, text, reply, route, status, at, repliedAt }
```

## Server flow (`apps/server/src/do/midrun/`)

1. `chat.send` computes `midRunDecision({ busy, answeredAsk, text, enabled })` (pure). `side` only when a run is live, the
   send is not answering an ask, the text is not a slash command or a bare stop word, and the setting is on.
2. `side`: return the receipt at once (`mode: "side"`), fork `MidRun.reply` on `DoWork`.
3. `MidRun.reply`
   - registers an `AbortController` per (session, operationId) in `DoState.midRunAborts`;
   - builds one text prompt: a digest of the last committed messages, the live run (tools running, elapsed, partial
     answer), pending asks, earlier side exchanges of this run, then the new message. No forked message list, so no
     provider adjacency rules apply;
   - streams the background model (falls back to the session model), parses the first line `ROUTE: <route>`, broadcasts the
     body as `streaming.midrun[operationId]` every ~50 ms; first byte 8 s, total 30 s;
   - appends the `kiko.midrun` entry, places `operationId` on it, clears the side stream;
   - `handoff`: `ops.wake({ whenBusy: "steer", entry: { kind: MIDRUN_STEER_KIND }, operationId: "<op>:handoff" })` with the
     user's text plus a note of what the side reply already said;
   - `stop`: ends the run like the Stop button;
   - failure or timeout: status `failed`, route forced to `handoff`. A message is never dropped.
4. `chat.abort` aborts in-flight side replies for that session; their entries land as `cancelled` and nothing is handed off.

## Client (zero new UI)

- `ChatState.sideReplies: Record<operationId, string>` from `streaming.midrun`; dropped when the `kiko.midrun` entry lands.
- The pending user bubble renders as today; a streaming side reply renders as an optimistic assistant message after it.
- `turnItems` turns a `kiko.midrun` entry into a `user_message` with `inputIntent: "steer"` and an `assistant_message` in
  the *current* run (no new run starts). `kiko.midrun.steer` entries render nothing.
- `queuedSends` shows a handoff's original text, so `QueueStrip` reads naturally.

## Invariants the verification proves

1. A side send during a run never ends that run (`live.run.taskId` unchanged, final answer still arrives).
2. Every side send yields exactly one `kiko.midrun` entry, placed on its operationId.
3. A handoff reaches the main agent (its final answer reflects it).
4. Stop during a pending handoff leaves no new run.
5. The model-visible transcript never contains a `kiko.midrun` entry.
6. Reload (fresh subscribe) shows the exchange in order.
