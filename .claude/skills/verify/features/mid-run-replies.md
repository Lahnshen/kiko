# Mid-Run Replies (answer while the agent works)

Design and invariants: [mid-run-chat-plan/06-shipped-design.md](../../../../mid-run-chat-plan/06-shipped-design.md).

## Sub-features
- A message sent while a run is busy gets a streamed side reply; the run keeps going (same `live.run.first`).
- The side model routes `answer` (reply only), `handoff` (reply + steer the message into the running work), or `stop` (end the run).
- The exchange persists as a display-only `kiko.midrun` entry and survives reload; the handoff copy (`kiko.midrun.steer`) is model-visible but hidden in the UI.
- Idle sends, `/commands`, answered asks and bare stop words never take the side path.
- `chat.abort` aborts in-flight side replies and withdraws queued handoffs.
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
(cd apps/server && bunx vitest run test/midrun-decide.test.ts test/midrun-send.test.ts test/midrun-socket.test.ts)
(cd packages/client && bunx vitest run src/state/chat.test.ts src/tock)
(cd apps/web && bunx vitest run src/chat/transcript)
# Live, local wrangler dev (spawned for you); needs OPENCODE_API_KEY
bun scripts/verify-midrun.ts --out /tmp/kiko-verify/midrun/<run>
# Live, against a deployed worker
bun scripts/verify-midrun.ts --target https://<worker>.workers.dev --key <access-key>
```
Observable end state: `N/N scenarios passed` (answer, reload, handoff, stop, rapid, idle); per-scenario events/entries and `wrangler.log` land in `--out`.

## Gotchas
- Side-only streaming frames carry no rev bump; `socket-subscriptions.ts` must deliver them past the per-socket `seenRev` cursor (`isSideReplyOnly`).
- `live.run.taskId` changes every generation step; identify a run by `live.run.first`.
- Some providers reject `reasoning: "minimal"`; the side call uses `"low"`.
- Run the live driver from a separate worktree if anything else is editing the checkout: wrangler dev hot-reloads mid-run otherwise.
