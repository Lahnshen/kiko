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

Out of scope for v1: recursive side replies in subagent sessions. Edge-loop turns are covered below: they are the web
app's default path for a message sent to an idle chat.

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
   - side model (`midrun/sideModel.ts`): `backgroundModel` setting, else `BACKGROUND_MODEL`, else the first fast model
     (Haiku, Flash Lite, nano) the chat's own provider serves, else the chat's own model. A fast model answers with
     reasoning off in ~1s; the chat model is asked for `reasoning: "low"` (the floor every provider accepts; `"minimal"`
     is rejected by some) with 1600 tokens, ~8s to a first word on Iceman;
   - frames are serialized, and the final one carries `midrunDone: [operationId]` so the client shows the reply whole.
4. `chat.abort` aborts in-flight side replies for that session; their entries land as `cancelled` and nothing is handed off.

## Edge-loop turns (`apps/server/src/do/midrun/edgeTurn.ts`)

The web app sends a message in an idle chat over `POST /api/chat/stream`: the model loop runs in the Worker, the DO only
leases the turn and receives the whole transcript slice when it ends. pi never sees the run, so `whenBusy: "steer"` and
appending the exchange right away are both impossible (the exchange would land before the turn's own messages).

- `prepareTockTurnLease` records the live turn per session (in memory; a row only once it holds something, so a lease
  stays write-free). `chat.send` looks it up under the browser's chat id and the pi session id; a live record makes the
  session busy.
- Side reply: same responder; its context is the record (the turn's message, elapsed time, the last hop's tool calls
  and results). The finished exchange, and for a handoff the message, go into the record's ordered inbox.
- At every tool-hop boundary the edge loop calls `takeMidRunInbox` (reporting progress) and writes the items into its
  slice in place: a `midrun` slice entry becomes the `kiko.midrun` entry, a `user` entry with `steerOf` becomes a
  `kiko.midrun.steer` entry and is sent to the model before its next call. `stop` ends the loop there.
- When the slice commits (or `releaseTurnLease` for a turn with no output), whatever the loop never took is settled:
  exchanges appended after the turn, handoffs (unless stopped or aborted) and held sends started as a follow-up run.
- A send the side path does not take (slash command, bare stop word) is held until the turn ends (`mode: "edge-queued"`),
  as the browser used to hold it. A bare stop word also ends the turn at its next hop. Stop (`chat.abort`, which the
  browser now also calls when it aborts an edge stream) withdraws untaken handoffs.
- A side reply that finishes after the turn committed falls back to the pi path (append now; a handoff starts a run).
- A record silent for 5 minutes (Worker died) is settled as aborted on the next send.
- The browser outbox no longer waits on an edge stream: a send for a chat whose edge turn is live goes to `chat.send` at
  once; one whose edge turn is still starting waits until the stream connects, so it cannot race the lease.

## Client (zero new UI)

- `ChatState.sideReplies: Record<operationId, string>` from `streaming.midrun`; dropped when the `kiko.midrun` entry lands.
- The pending user bubble renders as today; a streaming side reply renders as an optimistic assistant message after it.
- `turnItems` turns a `kiko.midrun` entry into a `user_message` with `inputIntent: "steer"` and an `assistant_message` in
  the *current* run (no new run starts). `kiko.midrun.steer` entries render nothing.
- `queuedSends` shows a handoff's original text, so `QueueStrip` reads naturally.
- A send made while the chat works is a side exchange from the start (`midRun` on the pending send): it never opens a
  turn or resets the timer, and while side exchanges follow the run's latest response the working row trails them.
- An edge turn is drawn as a live run from the bridge's streamed message: tool rows run until their results arrive, the
  prompt sits above the run and stops reading "Sending…" once the edge loop answers. Each slice entry keeps its own time.

### Against the reference recording

Same: each message answered on its own in ~1s while the work runs, the tool row stays above the exchanges, the working
row trails them, the main agent resumes below without re-answering, the task addition is obeyed.
Different: no separate "Send now" button. A handoff already waits in `QueueStrip` with `Steer now`, and the reply
arrives before such a button would be useful.

## Invariants the verification proves

1. A side send during a run never ends that run (`live.run.first` unchanged, final answer still arrives).
2. Every side send yields exactly one `kiko.midrun` entry, placed on its operationId.
3. A handoff reaches the main agent (its final answer reflects it).
4. Stop during a pending handoff leaves no new run.
5. The model-visible transcript never contains a `kiko.midrun` entry.
6. Reload (fresh subscribe) shows the exchange in order.
7. On an edge turn, the exchange sits between the turn's tool results and its final answer, and a handoff is obeyed by
   the same turn.
