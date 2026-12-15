# Chat, Empty State & Routines

## Sub-features
- `YukiIdle` empty state on new chats (stays visible until a message is sent; never flashes over chats with history)
- Dismissible `ThreadErrorBanner` persisted in `localStorage` + no stale `runFailure` toast replay on DO hibernate/restore
- Composer `@` mentions and `/` skills driven solely by live queries (zero hardcoded `Claude`/`Toast`/`GitHub`/`Notion`/`Google Drive`)
- `ChatHeader` keyed by `sessionId` so rename/delete dialogs never leak across thread switches

## How to get to it (user POV)
- Click **New chat** in LeftSidebar; verify `YukiIdle` stays steady
- Type `@` and `/` in Composer; verify only real files/channels/skills appear
- Navigate to **Routines** from LeftSidebar

## Driving it with bun test
```bash
export PATH="$HOME/.bun/bin:$PATH"
bun test apps/web/src packages/lint/lint.test.ts
```
Observable end state:
- All chat/transcript/toast/UI/lint tests pass (`0 fail`).

## Gotchas
- `hot-snapshot.ts` MUST serialize `messageCount` so cold-boot hydration never fabricates `messageCount: 0` for chats with history.
- `announceRun` in `apps/server/src/do/index.ts` must only broadcast `failure` on real `wasRunning -> !busy` transitions, never on post-hibernation idle reconciles.
