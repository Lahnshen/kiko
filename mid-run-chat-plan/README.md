# Mid-Run Chat Plan (Non-Interrupting Replies While Working)

Engineering research, architecture, and implementation plan for enabling **instant, non-interrupting mid-run chat** in Kiko / Tock — matching the UX shown in Claude Code Desktop's mid-task replies while handling Kiko's real-world runtime constraints (Cloudflare Durable Objects, `@earendil-works/pi-durable`, stateless edge loops, multi-provider LLMs, pending approvals, and zero new UI design).

## Executive Summary

When an agent is busy running a long tool call (e.g., a 2-minute test suite, web research, or multi-step script), users shouldn't have to choose between:
1. **Waiting in silence** until the entire turn finishes, or
2. **Hard-interrupting / aborting** the running work just to ask *"how's it going?"* or add *"also make the hero button green"*.

Today in Kiko, `takeOverAndFoldBacklog` in `apps/server/src/do/handlers/chat-session.ts` **aborts the running turn** whenever a user sends a message while the session is busy.

This plan replaces that hard-interrupt default with a **Two-Lane Unified Agent**:
- **Lane A (Main Agent)**: Continues running uninterrupted on `PiHarness` or `edge-loop.ts`.
- **Lane B (Fast Side-Responder)**: A read-only, zero-mutating-tool responder that answers immediately (~300–600ms TTFT) using a fresh live snapshot of the running turn, classifies the message in the **same single streaming call**, and persists any task addition for atomic handoff into Lane A at the next safe tool boundary.
- **Zero new UI design**: Reuses Kiko's existing `UserMessageBubble`, `AssistantMessageBubble`, `QueueStrip` (`Steer now` / `Cancel`), and live working indicator — only changing chronological row placement and keeping the working indicator pinned at the bottom of the transcript.

## Document Index

> **What shipped:** [`06-shipped-design.md`](./06-shipped-design.md) is the source of truth for the v1 implementation. Files 01–05 are the original research and plan; where they differ, 06 wins.

| File | What It Covers |
|---|---|
| [`01-research-and-product-semantics.md`](./01-research-and-product-semantics.md) | Frame-by-frame analysis of Claude Code Desktop's video, comparison with CLI `/btw` (`CacheSafeParams`) and `pingdotgg/t3code` (`#26901` side chats), and the exact user-facing contract. |
| [`02-architecture-and-decision-engine.md`](./02-architecture-and-decision-engine.md) | Two-lane architecture, 3-layer decision pipeline, single-call prefix-streamed routing, verbatim handoff protocol, and prompt-caching vs. fast-model tradeoffs. |
| [`03-kiko-implementation-blueprint.md`](./03-kiko-implementation-blueprint.md) | File-by-file Kiko engineering blueprint: DO SQLite schema, protocol dual-stream separation, `chat-session.ts` gate, `MidRunResponder` Effect service, `PiHarness` + `edge-loop.ts` handoff injection, `RunSettlement` safety net, and `turnItems.ts` projection. |
| [`04-edge-cases-and-failure-modes.md`](./04-edge-cases-and-failure-modes.md) | 16 production edge cases (dangling `tool_use` HTTP 400 invariant, end-of-turn races, `PendingAsk` approval pauses, `chat.abort` zombie turns, first-turn mid-run, prompt injection, reloads/hibernation, cost caps) + lessons from `t3code` evals. |
| [`05-rollout-and-verification-plan.md`](./05-rollout-and-verification-plan.md) | Phased rollout milestones (Phases 1–5), feature flags, test & behavioral eval matrix, and open engineering thoughts / design tradeoffs. |
| [`06-shipped-design.md`](./06-shipped-design.md) | The design that actually shipped: side reply with `ROUTE:` header, `kiko.midrun` entries, steer handoff, invariants and verification. |

## Core Non-Negotiable Invariants

1. **Never corrupt provider message adjacency**: Never insert raw `user`/`assistant` entries into `pi`'s model-visible transcript between an `assistant(tool_use)` and its `tool_result`.
2. **Never silently drop a promised task**: If Lane B acknowledges an addition (`handoff`) right as Lane A finishes, the settlement gate must atomically wake a follow-up turn.
3. **Never spawn zombie turns after Stop**: `chat.abort` must abort Lane B AND cancel all undelivered mid-run handoffs for that run.
4. **Never kill a sleeping approval card on a clarifying question**: Asking *"why do you need to delete those?"* while an approval/OAuth/secret card is open must answer without aborting the waiting `TaskId`.
5. **Single unified voice, zero new UI chrome**: Same first-person voice, inline transcript, existing bubbles and `Steer now` escape hatch.
