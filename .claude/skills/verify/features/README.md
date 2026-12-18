# Kiko / Yuki Verification Feature Map

Index of user-facing features and how to verify each end-to-end.

| Feature | File | Primary Harness |
| --- | --- | --- |
| Models & Providers (pi-ai OAuth, API keys, model picker sync) | [models-and-providers.md](models-and-providers.md) | `bun run verify:pi-ai` + live Settings UI |
| Onboarding & Cloudflare BYO Deploy | [onboarding-and-deploy.md](onboarding-and-deploy.md) | `bun run verify:browser` + `bun run --cwd apps/control-plane canary` |
| Settings Dialog & Left Sidebar | [settings-and-sidebar.md](settings-and-sidebar.md) | `bun scripts/verify-v3-ui.ts` + Chromium |
| Chat, Empty State & Routines | [chat-and-routines.md](chat-and-routines.md) | `bun test apps/web/src` + Chromium |
| Mid-Run Replies (answer while working, handoff, stop) | [mid-run-replies.md](mid-run-replies.md) | `bun scripts/verify-midrun.ts` + server/client tests |
