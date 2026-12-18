# Mid-Run Replies (answer while the agent works)

Design and invariants: [mid-run-chat-plan/06-shipped-design.md](../../../../mid-run-chat-plan/06-shipped-design.md).

## Sub-features
- A message sent while a run is busy gets a streamed side reply; the run keeps going (same `live.run.first`).
- The side model routes `answer` (reply only), `handoff` (reply + steer the message into the running work), or `stop` (end the run).
- The exchange persists as a display-only `kiko.midrun` entry and survives reload; the handoff copy (`kiko.midrun.steer`) is model-visible but hidden in the UI.
- Idle sends, `/commands`, answered asks and bare stop words never take the side path.
- `chat.abort` aborts in-flight side replies and withdraws queued handoffs.
- Edge-loop turns (`POST /api/chat/stream`, the web app's path for an idle chat) take side replies too: the exchange is
  written into the turn's slice at the next hop boundary, a handoff becomes a steer the next hop reads, and Stop ends the
  turn at the next hop boundary. Other sends during an edge turn queue as follow-ups (`mode: "edge-queued"`).
- Kill switch: `KIKO_MIDRUN_REPLIES=off`.

## How to get to it (user POV)
- Ask Kiko for something slow (e.g. two sequential `https://httpbin.org/delay/8` requests).
- While it works, send "how's it going?" — a reply bubble streams in and the work continues.
- Send "also end your reply with BANANA" — the reply acknowledges it and the final answer obeys it.
- Reload mid-run; the exchange is still in the transcript.

## Driving it
```bash
export PATH="$HOME/.bun/bin:$PATH"
# Unit + DO integration
(cd apps/server && bunx vitest run test/midrun-*.test.ts test/edge-loop-midrun.test.ts test/edge-rpc-stub.test.ts)
(cd packages/client && bunx vitest run src/state/chat.test.ts src/tock src/timeline/MessagesTimeline.midrun.test.ts)
(cd apps/web && bunx vitest run src/chat/transcript)
# Live, local wrangler dev (spawned for you); needs OPENCODE_API_KEY
bun scripts/verify-midrun.ts --out /tmp/kiko-verify/midrun/<run>
# Live, against a deployed worker
bun scripts/verify-midrun.ts --target https://<worker>.workers.dev --key <access-key>
# Real browser on the edge path (build apps/web first: `cd apps/web && bun run build`); spawns wrangler dev
bun scripts/verify-midrun-ui.ts --model opencode-go/iceman-contributor-free --out /tmp/kiko-verify/midrun-ui/<run>
# The reference recording: three more messages 2.5s apart; checks reply per message, tool row above, working row last, BANANA
bun scripts/verify-midrun-ui.ts --video --model opencode-go/iceman-contributor-free --out /tmp/kiko-verify/midrun-ui/<run>
```
Observable end state: `N/N scenarios passed` (answer, reload, handoff, stop, rapid, idle, edge-answer, edge-handoff,
edge-stop); per-scenario events/entries (`.sse.json` for edge scenarios) and `wrangler.log` land in `--out`. The UI
driver prints PASS per step and leaves a screenshot per step; on failure, `failed-<step>.png` plus page text, composer
HTML and the browser's `/api/chat` log in `results.json`. With `--video`, `results.json` has `replyMs` per burst message
(~0.8–1.4s with the fast side lane), `workingRowNotLast: 0` and `toolRowAnchoredSamples`, and `timeline.json` holds
every sampled transcript state.

## Gotchas
- Side-only streaming frames carry no rev bump; `socket-subscriptions.ts` must deliver them past the per-socket `seenRev` cursor (`isSideReplyOnly`).
- `live.run.taskId` changes every generation step; identify a run by `live.run.first`.
- Some providers reject `reasoning: "minimal"`; the side call uses `"low"`. Iceman at `"low"` still takes ~8s to a first
  word, hence the fast side lane (`midrun/sideModel.ts`): Haiku on the same provider answers in ~1s.
- A live side reply holds back its last word while `streaming: true`; the server's final frame carries `midrunDone` so the
  reply reads whole before its entry lands.
- Run the live driver from a separate worktree if anything else is editing the checkout: wrangler dev hot-reloads mid-run otherwise.
- A raw Durable Object stub answers every property with an RPC function, so `typeof stub.hook === "function"` is always
  true. The edge loop gets `edgeLoopStubOf(stub)`, which exposes only the lease methods TockDO has.
- A stored side reply carries the run's id; the timeline must not fold it into the run's work group
  (`isMidRunReplyMessageId`). Live, it is an optimistic message with no run id, so only a reload shows this.
- The UI driver opens the app from the worker origin and routes `/api` to the network: a Playwright `route.fetch` +
  `fulfill` proxy buffers the SSE stream, and the edge turn then looks like it never streams.
- An edge turn is drawn from the bridge's streamed message (`edgeLiveState`), with run id `run:<operationId>` until its
  first slice lands. Its tool rows run until each `tool_result` frame arrives.
- Wait for the *last* FINISHED bubble: a side reply can quote the task's FINISHED.
