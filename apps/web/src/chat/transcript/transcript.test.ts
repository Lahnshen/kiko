import { describe, expect, test } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MAIN_THREAD_ID, type EntryRecord } from "@kiko/protocol"
import type { OrchestrationV2TurnItem, RunId } from "@kiko/client/contracts/index"
import { authorOf, parseQuote, withQuote } from "~/chat/quote"
import {
  QUICK_REACTIONS,
  reactionBitOf,
  reactionHueOf,
  reactionKey,
  reactionTwemojiSrc,
  toggleMessageReaction,
  useReactionStore,
} from "~/chat/reactions"
import {
  SyntaxTokens,
  TimelineRowContent,
  TimelineRowCtx,
  ToolCallBody,
  V2ItemInspector,
  WorkEntryDetailRow,
  type TimelineRowContextValue,
} from "~/components/chat/Timeline"
import { TooltipProvider } from "~/components/ui/tooltip"
import { fixtureEntries, WORKLOG_THREAD_ID } from "~/fixtures/data"
import {
  EMPTY_COMMITTED,
  EMPTY_LIVE,
  extractLiveMessageText,
  extractLiveReasoningText,
  handleAppEvent,
  plainText,
  useAppStore,
} from "~/state/app-store"
import { DraftCard } from "~/chat/cards/DraftCard"
import { ProposedPlanCard } from "~/chat/cards/ProposedPlanCard"
import { RoutineCard } from "~/chat/cards/RoutineCard"
import { OAuthConnectCard } from "~/chat/cards/OAuthConnectCard"
import { SecretRequestCard } from "~/chat/cards/SecretRequestCard"
import { SkillInstallCard } from "~/chat/cards/SkillInstallCard"
import { revokeExpandedImagePreview } from "~/chat/composer/ExpandedImagePreview"
import { MessageBubble } from "./MessageBubble"
import { renderTimelineAssistantMeta, resolveMessageAttachments } from "./renderers"
import { createTimelineProjector, toggleSetItem, useTimelineProjection } from "./projection"

function makeRowCtx(overrides: Partial<TimelineRowContextValue> = {}): TimelineRowContextValue {
  return {
    sessionId: "test-session",
    workspaceRoot: undefined,
    isWorking: false,
    hasLiveWork: false,
    hasLiveStep: false,
    activeTurnStartedAt: null,
    latestRunId: null,
    liveAnswerPreview: null,
    pendingApprovals: new Map(),
    workGroupViewState: {
      scrollPositions: new Map(),
      expandedEntries: new Set(),
    },
    onToggleWorkGroup: () => {},
    onToggleTurnFold: () => {},
    onToggleWorkEntry: () => {},
    Markdown: ({ text, inline }) =>
      inline ? createElement("span", null, text) : createElement("div", null, text),
    renderMessage: (row) => createElement("div", { "data-test-msg": row.message.id }, row.message.text),
    renderAssistantMeta: (row) => createElement("div", { "data-test-meta": row.message.id }),
    ...overrides,
  }
}

describe("T3 Code @kiko/client projection pipeline", () => {
  test("produces turn-fold, work-toggle, work, message, and assistant-meta rows from multi-turn fixtures", () => {
    const projector = createTimelineProjector()
    const entries = fixtureEntries[WORKLOG_THREAD_ID]!
    const baseInput = {
      sessionId: WORKLOG_THREAD_ID,
      entries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set<string>(),
      expandedRunIds: new Set<RunId>(),
      expandedAttemptIds: new Set<never>(),
      now: Date.now(),
    }

    const collapsed = projector.project(baseInput)
    const kinds = collapsed.rows.map((r) => r.kind)
    expect(kinds).toContain("message")
    expect(kinds).toContain("turn-fold")

    // Both multi-step turns start collapsed behind T3 Code turn-fold chips ("Worked for ...")
    const turnFolds = collapsed.rows.filter(
      (r): r is Extract<(typeof collapsed.rows)[number], { kind: "turn-fold" }> =>
        r.kind === "turn-fold",
    )
    expect(turnFolds.length).toBe(2)

    // Expand the second turn fold -> reveals its work-toggle row
    const latestTurnFold = turnFolds[1]!
    const expandedRun = projector.project({
      ...baseInput,
      expandedRunIds: new Set([latestTurnFold.runId]),
    })
    const expandedTurnFold = expandedRun.rows.find((r) => r.id === latestTurnFold.id)
    expect(expandedTurnFold?.kind === "turn-fold" && expandedTurnFold.expanded).toBe(true)

    const workToggle = expandedRun.rows.find(
      (r): r is Extract<(typeof expandedRun.rows)[number], { kind: "work-toggle" }> =>
        r.kind === "work-toggle",
    )!
    expect(workToggle).toBeDefined()
    expect(workToggle.expanded).toBe(false)
    expect(workToggle.hasFailure).toBe(true)

    // Expand the work-toggle group -> emits an expanded `work` row with all groupedEntries
    const expandedGroup = projector.project({
      ...baseInput,
      expandedRunIds: new Set([latestTurnFold.runId]),
      expandedWorkGroupIds: toggleSetItem(baseInput.expandedWorkGroupIds, workToggle.groupId),
    })
    const expandedToggle = expandedGroup.rows.find((r) => r.id === workToggle.id)
    expect(expandedToggle?.kind === "work-toggle" && expandedToggle.expanded).toBe(true)

    const expandedWorkRow = expandedGroup.rows.find(
      (r) => r.kind === "work" && r.isExpandedToolGroup,
    )
    expect(expandedWorkRow).toBeDefined()
    expect(expandedWorkRow!.kind).toBe("work")
    if (expandedWorkRow!.kind === "work") {
      expect(expandedWorkRow!.groupedEntries.length).toBeGreaterThanOrEqual(4)
      const itemTypes = expandedWorkRow!.groupedEntries.map((e) => e.projectedItem?.item.type)
      expect(itemTypes).toContain("reasoning")
      expect(itemTypes).toContain("file_change")
      expect(itemTypes).toContain("command_execution")
      expect(itemTypes).toContain("dynamic_tool")
    }
  })

  test("projects thinking, working, and assistant-meta rows for live turns and trailing tool calls", () => {
    const projector = createTimelineProjector()
    const now = Date.UTC(2026, 5, 10, 12, 0, 0)

    // Live run with no text yet -> emits thinking row
    const thinkingRes = projector.project({
      sessionId: "live-session",
      entries: [],
      live: { run: { taskId: "task-1", turns: 1 } },
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
      fallbackActiveTurnStartedAt: new Date(now).toISOString(),
      now,
    })
    expect(thinkingRes.rows.some((r) => r.kind === "thinking" || r.kind === "working")).toBe(true)
    expect(thinkingRes.input.isWorking).toBe(true)

    // Committed turn where assistant text is followed by a trailing tool call -> emits assistant-meta row
    const trailingToolEntries: EntryRecord[] = [
      {
        id: "e-u1",
        kind: "message",
        model: [{ role: "user", content: "Check status", timestamp: now }],
      },
      {
        id: "e-a1",
        kind: "message",
        model: [
          {
            role: "assistant",
            stopReason: "stop",
            timestamp: now + 1000,
            content: [
              { type: "text", text: "Checking now." },
              { type: "toolCall", id: "tc-1", name: "file_read", arguments: { path: "README.md" } },
            ],
          },
          {
            role: "toolResult",
            toolCallId: "tc-1",
            toolName: "file_read",
            isError: false,
            timestamp: now + 1500,
            content: [{ type: "text", text: "# README" }],
          },
        ],
      },
    ]
    const metaProjector = createTimelineProjector()
    const metaCollapsed = metaProjector.project({
      sessionId: "meta-session",
      entries: trailingToolEntries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
      now: now + 2000,
    })
    const metaFold = metaCollapsed.rows.find(
      (r): r is Extract<(typeof metaCollapsed.rows)[number], { kind: "turn-fold" }> =>
        r.kind === "turn-fold",
    )!
    expect(metaFold).toBeDefined()
    const metaRes = metaProjector.project({
      sessionId: "meta-session",
      entries: trailingToolEntries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set([metaFold.runId]),
      expandedAttemptIds: new Set(),
      now: now + 2000,
    })
    expect(metaRes.rows.some((r) => r.kind === "assistant-meta")).toBe(true)
  })

  test("groups consecutive user messages and pending optimistic sends natively via MessagesTimeline.logic", () => {
    const projector = createTimelineProjector()
    const now = Date.UTC(2026, 5, 10, 12, 0, 0)
    const entries: EntryRecord[] = [
      {
        id: "e1",
        kind: "message",
        model: [{ role: "user", content: "First message", timestamp: now }],
      },
    ]
    const projected = projector.project({
      sessionId: "group-session",
      entries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [{ id: "op-2", text: "Second pending", status: "sending" }],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
      now,
    })
    const userRows = projected.rows.filter(
      (r): r is Extract<(typeof projected.rows)[number], { kind: "message" }> =>
        r.kind === "message" && r.message.role === "user",
    )
    expect(userRows).toHaveLength(2)
    expect(userRows[0]!.groupedWithNext).toBe(true)
    expect(userRows[1]!.groupedWithNext).toBeFalsy()
  })
})

describe("T3 Code Timeline, WorkEntryDetailRow & V2ItemInspector rendering", () => {
  test("renders WorkGroupToggle, WorkEntryDetailRow, V2ItemInspector, ToolCallBody, and SyntaxTokens with exact T3 Code attributes", () => {
    const projector = createTimelineProjector()
    const entries = fixtureEntries[WORKLOG_THREAD_ID]!
    const initial = projector.project({
      sessionId: WORKLOG_THREAD_ID,
      entries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
    })

    const turnFolds = initial.rows.filter(
      (r): r is Extract<(typeof initial.rows)[number], { kind: "turn-fold" }> =>
        r.kind === "turn-fold",
    )
    const latestTurnFold = turnFolds.at(-1)!
    const runExpanded = projector.project({
      sessionId: WORKLOG_THREAD_ID,
      entries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set([latestTurnFold.runId]),
      expandedAttemptIds: new Set(),
    })

    const toggleRow = runExpanded.rows.find(
      (r): r is Extract<(typeof runExpanded.rows)[number], { kind: "work-toggle" }> =>
        r.kind === "work-toggle",
    )!
    expect(toggleRow.kind).toBe("work-toggle")
    const expanded = projector.project({
      sessionId: WORKLOG_THREAD_ID,
      entries,
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set([toggleRow.groupId]),
      expandedRunIds: new Set([latestTurnFold.runId]),
      expandedAttemptIds: new Set(),
    })
    const expandedWorkRow = expanded.rows.find(
      (r): r is Extract<(typeof expanded.rows)[number], { kind: "work" }> =>
        r.kind === "work" && r.isExpandedToolGroup,
    )!

    const ctx = makeRowCtx({ sessionId: WORKLOG_THREAD_ID })
    const toggleHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          TimelineRowCtx,
          { value: ctx },
          createElement(TimelineRowContent, { row: toggleRow }),
        ),
      ),
    )
    expect(toggleHtml).toContain('data-timeline-row-kind="work-toggle"')
    expect(toggleHtml).toContain('aria-expanded="false"')

    // Render an expanded WorkEntryDetailRow for the dynamic_tool (http_request error with JSON output)
    const dynamicEntry = expandedWorkRow.groupedEntries.find(
      (e) => e.projectedItem?.item.type === "dynamic_tool" && e.toolLifecycleStatus === "failed",
    )!
    expect(dynamicEntry).toBeDefined()

    const detailHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          TimelineRowCtx,
          { value: ctx },
          createElement(WorkEntryDetailRow, {
            workEntry: dynamicEntry,
            expanded: true,
            toggle: () => {},
          }),
        ),
      ),
    )
    expect(detailHtml).toContain(`data-work-entry-id="${dynamicEntry.id}"`)
    expect(detailHtml).toContain('data-v2-item-type="dynamic_tool"')
    expect(detailHtml).toContain('data-v2-item-visibility="local"')
    expect(detailHtml).toContain('data-v2-item-inspector="dynamic_tool"')
    // SyntaxTokens highlights JSON output with sugar-high spans
    expect(detailHtml).toContain("sh__token--")

    // Render CommandCallBody via V2ItemInspector directly
    const cmdEntry = expandedWorkRow.groupedEntries.find(
      (e) => e.projectedItem?.item.type === "command_execution",
    )!
    const cmdHtml = renderToStaticMarkup(
      createElement(V2ItemInspector, { item: cmdEntry.projectedItem!.item }),
    )
    expect(cmdHtml).toContain('data-v2-item-inspector="command_execution"')
    expect(cmdHtml).toContain("sh__token--")

    // Render ToolCallBody and SyntaxTokens directly
    const toolItem = dynamicEntry.projectedItem!.item as Extract<
      OrchestrationV2TurnItem,
      { type: "dynamic_tool" }
    >
    const toolBodyHtml = renderToStaticMarkup(createElement(ToolCallBody, { item: toolItem }))
    expect(toolBodyHtml).toContain("https://staging.internal/health")
    expect(toolBodyHtml).toContain("sh__token--")

    const syntaxHtml = renderToStaticMarkup(
      createElement(SyntaxTokens, { text: '{"ok": true}', language: "json" }),
    )
    expect(syntaxHtml).toContain("--sh-keyword")
    expect(syntaxHtml).toContain("sh__token--")
  })
})

describe("60Hz streaming isolation (CommittedList vs LiveTurn)", () => {
  test("live token ticks mutate ONLY the live slice and trigger 0 committed slice notifications", () => {
    const sessionId = "isolation-test-session"
    useAppStore.setState((prev) => ({
      committed: {
        ...prev.committed,
        [sessionId]: {
          ...EMPTY_COMMITTED,
          entries: fixtureEntries[WORKLOG_THREAD_ID]!,
          loaded: true,
        },
      },
      live: {
        ...prev.live,
        [sessionId]: EMPTY_LIVE,
      },
    }))

    let committedNotifications = 0
    let prevCommitted = useAppStore.getState().committed[sessionId]
    const unsubCommitted = useAppStore.subscribe((state) => {
      const next = state.committed[sessionId]
      if (next !== prevCommitted) {
        prevCommitted = next
        committedNotifications += 1
      }
    })

    let liveNotifications = 0
    let prevLive = useAppStore.getState().live[sessionId]
    const unsubLive = useAppStore.subscribe((state) => {
      const next = state.live[sessionId]
      if (next !== prevLive) {
        prevLive = next
        liveNotifications += 1
      }
    })

    // Simulate 60 rapid streaming token updates on the live slice
    for (let tick = 1; tick <= 60; tick += 1) {
      useAppStore.setState((prev) => ({
        live: {
          ...prev.live,
          [sessionId]: {
            live: {
              run: { taskId: "stream-run", turns: 1 },
              generation: {
                attempt: 1,
                message: {
                  role: "assistant",
                  stopReason: "stop",
                  timestamp: 1700000000000,
                  content: [{ type: "text", text: `Token stream ${tick}` }],
                },
              },
            },
            streaming: null,
            streamingRev: tick,
            streamingOutputs: {},
            parting: null,
            runActive: true,
          },
        },
      }))
    }

    unsubCommitted()
    unsubLive()

    expect(liveNotifications).toBe(60)
    expect(committedNotifications).toBe(0)
  })

  test("extractLiveMessageText and extractLiveReasoningText resolve streaming blocks by item id", () => {
    const live = {
      run: { taskId: "run-1", turns: 1 },
      generation: {
        attempt: 1,
        message: {
          role: "assistant" as const,
          stopReason: "stop" as const,
          timestamp: 1700000123456,
          content: [
            { type: "thinking" as const, thinking: "Checking files and parsing matrix..." },
            { type: "text" as const, text: "Streaming answer tokens live" },
          ],
        },
      },
    }
    expect(extractLiveReasoningText(live, "1700000123456:0")).toBe(
      "Checking files and parsing matrix...",
    )
    expect(extractLiveMessageText(live, "text:1700000123456:1")).toBe(
      "Streaming answer tokens live",
    )
    expect(extractLiveMessageText(live, "text:1700000123456:1#2")).toBe(
      "Streaming answer tokens live",
    )
  })

  test("unified projection keeps mid-turn committed tool calls inside active Working turn without false Worked fold", () => {
    const projector = createTimelineProjector()
    const t0 = 1_776_000_000_000
    const midTurnEntries = [
      {
        id: "u1",
        kind: "message" as const,
        model: [{ role: "user" as const, content: "please visualise maybe heatmap", timestamp: t0 }],
      },
      {
        id: "a1",
        kind: "message" as const,
        model: [
          {
            role: "assistant" as const,
            stopReason: "toolUse" as const,
            timestamp: t0 + 1_000,
            content: [
              { type: "toolCall" as const, id: "c1", name: "codemode", arguments: { code: "1+1" } },
              { type: "toolCall" as const, id: "c2", name: "read", arguments: { path: "data.txt" } },
            ],
          },
          {
            role: "toolResult" as const,
            toolCallId: "c1",
            toolName: "codemode",
            content: [{ type: "text" as const, text: "2" }],
            isError: false,
            timestamp: t0 + 2_000,
          },
          {
            role: "toolResult" as const,
            toolCallId: "c2",
            toolName: "read",
            content: [{ type: "text" as const, text: "ok" }],
            isError: false,
            timestamp: t0 + 3_000,
          },
        ],
      },
    ]

    const runningProjected = projector.project({
      sessionId: "mid-turn-test",
      entries: midTurnEntries,
      live: {
        run: { taskId: "run-mid", turns: 2 },
        generation: {
          attempt: 1,
          message: {
            role: "assistant",
            stopReason: "stop",
            timestamp: t0 + 4_000,
            content: [{ type: "thinking", thinking: "Parsing the dataset now..." }],
          },
        },
      },
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
      now: t0 + 5_000,
    })

    const workingRow = runningProjected.rows.find((row) => row.kind === "working")
    expect(workingRow).toBeDefined()
    expect(workingRow?.kind === "working" ? workingRow.createdAt : null).toBe(
      new Date(t0).toISOString(),
    )
    expect(runningProjected.rows.some((row) => row.kind === "turn-fold")).toBe(false)
    expect(runningProjected.rows.some((row) => row.kind === "work-live")).toBe(true)

    const settledProjected = projector.project({
      sessionId: "mid-turn-test",
      entries: [
        ...midTurnEntries,
        {
          id: "a2",
          kind: "message" as const,
          model: [
            {
              role: "assistant" as const,
              stopReason: "stop" as const,
              timestamp: t0 + 12_000,
              content: [{ type: "text" as const, text: "Heatmap ready." }],
            },
          ],
        },
      ],
      live: null,
      steps: {},
      placed: {},
      parting: null,
      pending: [],
      online: true,
      expandedWorkGroupIds: new Set(),
      expandedRunIds: new Set(),
      expandedAttemptIds: new Set(),
      now: t0 + 12_500,
    })

    expect(settledProjected.rows.some((row) => row.kind === "working")).toBe(false)
    const foldRow = settledProjected.rows.find((row) => row.kind === "turn-fold")
    expect(foldRow).toBeDefined()
    expect(foldRow?.kind === "turn-fold" ? foldRow.label : "").toContain("Worked for")
  })
})

describe("quoted replies (parseQuote / withQuote / authorOf)", () => {
  test("round-trips user and assistant quotes without leaking raw markup into body", () => {
    const userQuoted = withQuote(
      { ref: "entry-1:0", text: "Check [this] item please" },
      "Will do right away",
    )
    const parsedUser = parseQuote(userQuoted)
    expect(parsedUser).toBeDefined()
    expect(parsedUser!.ref).toBe("entry-1:0")
    expect(authorOf(parsedUser!.ref)).toBe("You")
    expect(parsedUser!.excerpt).toBe("Check [this] item please")
    expect(parsedUser!.body).toBe("Will do right away")
    expect(parsedUser!.body).not.toContain("kiko-quote:")
    expect(parsedUser!.body).not.toContain("tock-quote:")

    const agentQuoted = withQuote(
      { ref: "text:1700000000:0", text: "const x = 1", kind: "code", partial: true },
      "Why is x 1?",
    )
    const parsedAgent = parseQuote(agentQuoted)
    expect(parsedAgent).toBeDefined()
    expect(authorOf(parsedAgent!.ref)).toBe("Yuki")
    expect(parsedAgent!.kind).toBe("code")
    expect(parsedAgent!.partial).toBe(true)
    expect(parsedAgent!.body).toBe("Why is x 1?")
  })

  test("returns undefined for plain messages without a quote lead", () => {
    expect(parseQuote("Just a normal message")).toBeUndefined()
  })
})

describe("tapback reactions", () => {
  test("exposes exact 6 quick tapback reactions including question mark with complete Twemoji, hue, and drifting bit assets", () => {
    expect(QUICK_REACTIONS).toEqual(["👍", "❤️", "😂", "😮", "🙏", "❓"])
    expect(QUICK_REACTIONS).toHaveLength(6)
    for (const emoji of QUICK_REACTIONS) {
      expect(reactionTwemojiSrc(emoji)).toMatch(/^\/twemoji\/[0-9a-f]+\.svg$/)
      expect(reactionHueOf(emoji)).toMatch(/^#[0-9A-F]{6}$/i)
      const bit = reactionBitOf(emoji)
      expect(bit).toBeTruthy()
      expect(reactionTwemojiSrc(bit!)).toMatch(/^\/twemoji\/[0-9a-f]+\.svg$/)
    }
  })

  test("toggles, switches, and clears message reactions per session and ref", () => {
    const sessionId = "test-session-react"
    const ref = "entry-42:0"
    const key = reactionKey(sessionId, ref)

    toggleMessageReaction(sessionId, ref, "❤️")
    expect(useReactionStore.getState().entries[key]?.emoji).toBe("❤️")

    toggleMessageReaction(sessionId, ref, "👍")
    expect(useReactionStore.getState().entries[key]?.emoji).toBe("👍")

    toggleMessageReaction(sessionId, ref, "👍")
    expect(useReactionStore.getState().entries[key]).toBeUndefined()
  })
})

describe("zero-leak plainText & T3 Code interactive cards", () => {
  test("plainText strips quotes, citations, and resolves inline mention tokens", () => {
    const raw =
      '> [Old message](tock-quote:e1:0)\n\nCheck @file:f-123/report.pdf and [report \\[v2\\].pdf](tock-file:f-456) plus [Docs](https://example.com)!'
    const clean = plainText(raw)
    expect(clean).not.toContain("@file:")
    expect(clean).not.toContain("kiko-file:")
    expect(clean).not.toContain("tock-file:")
    expect(clean).not.toContain("kiko-quote:")
    expect(clean).not.toContain("tock-quote:")
    expect(clean).not.toContain("https://example.com")
    expect(clean).toContain("report.pdf")
    expect(clean).toContain("Docs")
  })

  test("T3 Code interactive cards render cleanly via React SSR", () => {
    const secretHtml = renderToStaticMarkup(
      createElement(SecretRequestCard, {
        sessionId: "s1",
        item: {
          id: "sec-1",
          runId: null,
          status: "waiting",
          type: "secret_request",
          title: "Needs LINEAR_API_KEY",
          label: "LINEAR_API_KEY",
          reason: "Sync Linear issues",
          secretStatus: "pending",
          url: "https://linear.app/settings/api",
        } as unknown as Parameters<typeof SecretRequestCard>[0]["item"],
      }),
    )
    expect(secretHtml).toContain("LINEAR_API_KEY")
    expect(secretHtml).toContain("data-1p-ignore")
    expect(secretHtml).toContain("Save securely")
    expect(secretHtml).toContain("Decline")

    const oauthPendingHtml = renderToStaticMarkup(
      createElement(OAuthConnectCard, {
        sessionId: "s1",
        item: {
          id: "oauth-1",
          runId: null,
          status: "waiting",
          type: "oauth_request",
          title: "Connect Linear",
          oauthStatus: "pending",
          serverName: "Linear",
          serverUrl: "https://mcp.linear.app/mcp",
          authMode: "oauth",
          authUrl: "https://linear.app/oauth/authorize?client_id=test",
          reason: "Authorize Linear to manage issues.",
        } as unknown as Parameters<typeof OAuthConnectCard>[0]["item"],
      }),
    )
    expect(oauthPendingHtml).toContain("Connect Linear")
    expect(oauthPendingHtml).toContain("Authorize &amp; Connect")
    expect(oauthPendingHtml).toContain("<a ")
    expect(oauthPendingHtml).toContain('href="https://linear.app/oauth/authorize?client_id=test"')
    expect(oauthPendingHtml).toContain('target="_blank"')
    expect(oauthPendingHtml).toContain("Use API key instead")
    expect(oauthPendingHtml).toContain("mcp.linear.app")

    const oauthKeyHtml = renderToStaticMarkup(
      createElement(OAuthConnectCard, {
        sessionId: "s1",
        item: {
          id: "oauth-2",
          runId: null,
          status: "waiting",
          type: "oauth_request",
          title: "Connect Custom MCP",
          oauthStatus: "pending",
          serverName: "Custom MCP",
          serverUrl: "https://mcp.custom.example/mcp",
          authMode: "key",
          reason: "Paste your API key.",
        } as unknown as Parameters<typeof OAuthConnectCard>[0]["item"],
      }),
    )
    expect(oauthKeyHtml).toContain("Save &amp; Connect")
    expect(oauthKeyHtml).toContain("data-1p-ignore")
    expect(oauthKeyHtml).toContain("Use OAuth")

    const oauthSettledHtml = renderToStaticMarkup(
      createElement(OAuthConnectCard, {
        sessionId: "s1",
        item: {
          id: "oauth-3",
          runId: null,
          status: "completed",
          type: "oauth_request",
          title: "Linear · connected",
          oauthStatus: "connected",
          serverName: "Linear",
          serverUrl: "https://mcp.linear.app/mcp",
          authMode: "oauth",
          toolCount: 12,
        } as unknown as Parameters<typeof OAuthConnectCard>[0]["item"],
      }),
    )
    expect(oauthSettledHtml).toContain("Linear")
    expect(oauthSettledHtml).toContain("Connected · 12 tools")

    // Verify useTimelineProjection forwards pendingOAuth into the projected oauth_request row
    let projectedTypes: string[] = []
    function ProjectionProbe() {
      const result = useTimelineProjection({
        sessionId: "s-oauth",
        entries: [
          {
            id: "u1",
            kind: "message",
            model: [{ role: "user", content: "connect notion", timestamp: 1000 }],
          },
          {
            id: "a1",
            kind: "message",
            model: [
              {
                role: "assistant",
                content: [{ type: "toolCall", id: "call-1", name: "connect_mcp", arguments: { name: "Notion", url: "https://mcp.notion.example/mcp" } }],
                stopReason: "toolUse",
                timestamp: 1001,
              },
            ],
          },
        ] as unknown as Parameters<typeof useTimelineProjection>[0]["entries"],
        live: { run: { id: "r1", startedAt: 1000 }, tools: [{ callId: "call-1", name: "connect_mcp", status: "running" }], message: null } as unknown as Parameters<typeof useTimelineProjection>[0]["live"],
        steps: {},
        placed: {},
        parting: null,
        pendingOAuth: {
          kind: "oauth",
          serverId: "conn_notion",
          serverName: "Notion",
          serverUrl: "https://mcp.notion.example/mcp",
          authMode: "oauth",
          authUrl: "https://auth.notion.example/authorize",
        },
        pending: [],
        online: true,
        expandedWorkGroupIds: new Set(),
        expandedRunIds: new Set(),
        expandedAttemptIds: new Set(),
      })
      projectedTypes = result.input.visibleTurnItems.map((entry) => entry.item.type)
      return null
    }
    renderToStaticMarkup(createElement(ProjectionProbe))
    expect(projectedTypes).toContain("oauth_request")

    const planHtml = renderToStaticMarkup(
      createElement(ProposedPlanCard, {
        sessionId: "s1",
        markdown: "# Rollout Plan\n\n1. Verify checks\n2. Deploy worker",
      }),
    )
    expect(planHtml).toContain("Plan")
    expect(planHtml).toContain("Rollout Plan")
    expect(planHtml).toContain("Implement")

    const draftHtml = renderToStaticMarkup(
      createElement(DraftCard, {
        sessionId: "s1",
        to: "team@kiko.dev",
        subject: "Weekly digest",
        body: "All checks green.",
      }),
    )
    expect(draftHtml).toContain("Weekly digest")
    expect(draftHtml).toContain("Discard")
    expect(draftHtml).toContain("Send")

    const routineHtml = renderToStaticMarkup(
      createElement(RoutineCard, {
        name: "Latency audit",
        scheduleType: "interval",
        schedule: "3600",
        prompt: "Check p99 across edge regions",
        enabled: true,
      }),
    )
    expect(routineHtml).toContain("Latency audit")
    expect(routineHtml).toContain("Active")

    const skillHtml = renderToStaticMarkup(
      createElement(SkillInstallCard, {
        name: "deploy-check",
        description: "Runs production smoke verification",
        channels: ["engineering"],
      }),
    )
    expect(skillHtml).toContain("/deploy-check")
    expect(skillHtml).toContain("Saved skill")
  })
})

describe("resolveMessageAttachments (4->8 image dedup, Image notes stripping, inline files)", () => {
  test("deduplicates 4 kiko-file image links against 4 server image attachments", () => {
    const rawText = [
      "Look at these screenshots",
      "",
      "[img1.png](kiko-file:id1)",
      "[img2.jpg](kiko-file:id2)",
      "[img3.webp](kiko-file:id3)",
      "[img4.heic](kiko-file:id4)",
    ].join("\n")

    const serverAttachments = [
      { id: "e1:0:image:1", name: "image-1.png", mimeType: "image/png", previewUrl: "data:image/png;base64,AAA" },
      { id: "e1:0:image:2", name: "image-2.jpg", mimeType: "image/jpeg", previewUrl: "data:image/jpeg;base64,BBB" },
      { id: "e1:0:image:3", name: "image-3.webp", mimeType: "image/webp", previewUrl: "data:image/webp;base64,CCC" },
      { id: "e1:0:image:4", name: "image-4.jpg", mimeType: "image/jpeg", previewUrl: "data:image/jpeg;base64,DDD" },
    ]

    const resolved = resolveMessageAttachments(rawText, serverAttachments)
    expect(resolved.displayText).toBe("Look at these screenshots")
    expect(resolved.attachments).toHaveLength(4)
    expect(resolved.attachments).toEqual([
      { id: "id1", name: "img1.png", url: "/api/files/id1", mimeType: "image/png" },
      { id: "id2", name: "img2.jpg", url: "/api/files/id2", mimeType: "image/jpeg" },
      { id: "id3", name: "img3.webp", url: "/api/files/id3", mimeType: "image/webp" },
      { id: "id4", name: "img4.heic", url: "/api/files/id4", mimeType: "image/heic" },
    ])
  })

  test("strips server-appended [Image notes: ...] before extracting tail kiko-file images", () => {
    const rawText = [
      "[img1.png](kiko-file:id1)",
      "[img2.bmp](kiko-file:id2)",
      "[img3.heif](kiko-file:id3)",
      "[img4.tiff](kiko-file:id4)",
      "",
      "[Image notes: downscaled img1.png to 2000px; re-encoded img2.bmp]",
    ].join("\n")

    const serverAttachments = [
      { id: "e2:0:image:1", name: "image-1.png", mimeType: "image/png", previewUrl: "data:image/png;base64,AAA" },
      { id: "e2:0:image:2", name: "image-2.png", mimeType: "image/png", previewUrl: "data:image/png;base64,BBB" },
      { id: "e2:0:image:3", name: "image-3.png", mimeType: "image/png", previewUrl: "data:image/png;base64,CCC" },
      { id: "e2:0:image:4", name: "image-4.png", mimeType: "image/png", previewUrl: "data:image/png;base64,DDD" },
    ]

    const resolved = resolveMessageAttachments(rawText, serverAttachments)
    expect(resolved.displayText).toBe("")
    expect(resolved.attachments).toHaveLength(4)
    expect(resolved.attachments.map((att) => [att.name, att.mimeType, att.url])).toEqual([
      ["img1.png", "image/png", "/api/files/id1"],
      ["img2.bmp", "image/bmp", "/api/files/id2"],
      ["img3.heif", "image/heif", "/api/files/id3"],
      ["img4.tiff", "image/tiff", "/api/files/id4"],
    ])
  })

  test("falls back to raw msg.attachments when there are no kiko-file or inline @file image refs", () => {
    const urlMap = new Map([["img-raw-2", "data:image/png;base64,RAW2"]])
    const resolved = resolveMessageAttachments(
      "Direct image blocks only",
      [
        { id: "img-raw-1", name: "shot.png", mimeType: "image/png", previewUrl: "data:image/png;base64,RAW1" },
        { id: "img-raw-2", name: "shot2.png", mimeType: "image/png" },
      ],
      urlMap,
    )
    expect(resolved.displayText).toBe("Direct image blocks only")
    expect(resolved.attachments).toEqual([
      { id: "img-raw-1", name: "shot.png", mimeType: "image/png", url: "data:image/png;base64,RAW1" },
      { id: "img-raw-2", name: "shot2.png", mimeType: "image/png", url: "data:image/png;base64,RAW2" },
    ])
  })

  test("omits non-media tail files already referenced inline via @file:<id>/ and classifies videos", () => {
    const rawText = [
      "Please summarize @file:doc-1/doc.pdf and check the clip",
      "",
      "[doc.pdf](kiko-file:doc-1)",
      "[extra.csv](kiko-file:csv-2)",
      "[demo.mp4](kiko-file:vid-3)",
    ].join("\n")

    const resolved = resolveMessageAttachments(rawText, [])
    expect(resolved.displayText).toBe("Please summarize @file:doc-1/doc.pdf and check the clip")
    expect(resolved.attachments).toEqual([
      { id: "csv-2", name: "extra.csv", url: "/api/files/csv-2" },
      { id: "vid-3", name: "demo.mp4", url: "/api/files/vid-3", mimeType: "video/mp4" },
    ])
  })

  test("does not duplicate raw server images when inline @file image mention is present", () => {
    const resolved = resolveMessageAttachments(
      "Compare @file:img-9/chart.png with last week",
      [{ id: "e3:0:image:1", name: "chart.png", mimeType: "image/png", previewUrl: "data:image/png;base64,ZZZ" }],
    )
    expect(resolved.displayText).toBe("Compare @file:img-9/chart.png with last week")
    expect(resolved.attachments).toEqual([])
  })
})

describe("MessageBubble collage grid, mobile MuseActionBar, assistant-meta & blob cleanup", () => {
  test("renders 1-image, 3-image, and 5-image collage grids with exact spacing and corner rules", () => {
    const mediaOnlySingle = renderToStaticMarkup(
      createElement(MessageBubble, {
        role: "user",
        text: "",
        attachments: [{ id: "i1", name: "one.png", url: "/api/files/i1", mimeType: "image/png" }],
      }),
    )
    expect(mediaOnlySingle).toContain('data-layout="single"')
    expect(mediaOnlySingle).toContain("h-48")
    expect(mediaOnlySingle).toContain("object-contain")
    expect(mediaOnlySingle).not.toContain("mb-1.5")

    const threeWithCaption = renderToStaticMarkup(
      createElement(MessageBubble, {
        role: "user",
        text: "Three photos",
        groupedWithPrev: true,
        attachments: [
          { id: "i1", name: "1.png", url: "/api/files/i1", mimeType: "image/png" },
          { id: "i2", name: "2.png", url: "/api/files/i2", mimeType: "image/png" },
          { id: "i3", name: "3.png", url: "/api/files/i3", mimeType: "image/png" },
        ],
      }),
    )
    expect(threeWithCaption).toContain('data-layout="collage"')
    expect(threeWithCaption).toContain('data-count="3"')
    expect(threeWithCaption).toContain("mb-1.5")
    expect(threeWithCaption).toContain("grid-cols-[3fr_2fr]")
    expect(threeWithCaption).toContain("row-span-2")
    expect(threeWithCaption).toContain("rounded-tr-md")
    expect(threeWithCaption).toContain("rounded-br-md")
    expect(threeWithCaption).toContain("max-md:flex-col-reverse")

    const fiveImages = renderToStaticMarkup(
      createElement(MessageBubble, {
        role: "user",
        text: "",
        attachments: [1, 2, 3, 4, 5].map((n) => ({
          id: `i${n}`,
          name: `${n}.png`,
          url: `/api/files/i${n}`,
          mimeType: "image/png",
        })),
      }),
    )
    expect(fiveImages).toContain('data-layout="collage"')
    expect(fiveImages).toContain('data-count="5"')
    expect(fiveImages).toContain("col-span-2")

    const assistantHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        role: "assistant",
        text: "Hello!",
        messageRef: "a-1",
        sessionId: "s-1",
      }),
    )
    expect(assistantHtml).toContain("max-md:flex-col")
    expect(assistantHtml).toContain("max-md:items-start")

    const sentFilesHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        role: "user",
        text: "Here are the files",
        attachments: [
          { id: "f1", name: "Q3-board-deck.pdf", url: "/api/files/f1", size: 6_710_886 },
          { id: "f2", name: "attendees.csv", url: "/api/files/f2", size: 188_416 },
          { id: "f3", name: "archive.zip", url: "/api/files/f3", size: 1_992_294 },
          { id: "f4", name: "notes.md", url: "/api/files/f4", size: 6_144 },
          { id: "f5", name: "schedule.json", url: "/api/files/f5", size: 12_288 },
        ],
      }),
    )
    // t3code structure: stacked file cards above bubble, folded past 4 (showing 3 + "Show 2 more"), joined bubble top corner.
    expect(sentFilesHtml).toContain("data-sent-file-cards")
    expect(sentFilesHtml).toContain("Q3-board-deck.pdf")
    expect(sentFilesHtml).toContain("PDF · 6.4 MB")
    expect(sentFilesHtml).toContain("CSV · 184 KB")
    expect(sentFilesHtml).toContain("Show 2 more")
    expect(sentFilesHtml).not.toContain("notes.md")
    expect(sentFilesHtml).toContain("tk-pg-svg")
    expect(sentFilesHtml).toContain("tk-sent-veil")
    expect(sentFilesHtml).toContain('data-group-prev="true"')

    const pendingFileHtml = renderToStaticMarkup(
      createElement(MessageBubble, {
        role: "user",
        text: "Uploading",
        status: "sending",
        attachments: [{ id: "f9", name: "brief.pdf", url: "/api/files/f9", size: 2048 }],
      }),
    )
    expect(pendingFileHtml).toContain("data-pending")
    expect(pendingFileHtml).toContain("Sending…")
  })

  test("renderTimelineAssistantMeta avoids duplicating MuseActionBar on normal completed assistant messages", () => {
    const baseRow = {
      kind: "assistant-meta" as const,
      id: "assistant-meta:m1",
      createdAt: "2026-06-10T12:00:00.000Z",
      message: {
        id: "m1",
        role: "assistant" as const,
        text: "Done.",
        runId: null,
        streaming: false,
        createdAt: "2026-06-10T12:00:00.000Z",
        updatedAt: "2026-06-10T12:00:01.000Z",
      },
      showAssistantCopyButton: true,
      assistantCopyStreaming: false,
    } as unknown as Parameters<typeof renderTimelineAssistantMeta>[0]

    expect(renderTimelineAssistantMeta(baseRow, "s-1")).toBeNull()

    const failedHtml = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTimelineAssistantMeta(
          {
            ...baseRow,
            projectedItem: { item: { status: "failed" } },
          } as unknown as Parameters<typeof renderTimelineAssistantMeta>[0],
          "s-1",
        ),
      ),
    )
    expect(failedHtml).toContain('data-assistant-status="failed"')
    expect(failedHtml).toContain("Failed")
  })

  test("revokeExpandedImagePreview revokes owned blob URLs and leaves unowned draft previews intact", () => {
    const revoked: string[] = []
    const originalRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }
    try {
      revokeExpandedImagePreview({
        index: 0,
        images: [
          { id: "v1", src: "blob:https://kiko.local/video-1", name: "clip.mp4", type: "video", ownsSrc: true },
          { id: "i1", src: "blob:https://kiko.local/img-1", name: "photo.png", ownsSrc: false },
          { id: "i2", src: "/api/files/i2", name: "remote.png", ownsSrc: true },
        ],
      })
      expect(revoked).toEqual(["blob:https://kiko.local/video-1"])
    } finally {
      URL.revokeObjectURL = originalRevoke
    }
  })

  test("handleAppEvent tracks and clears pendingOAuthByThread for MAIN_THREAD_ID even when sessions is empty", () => {
    useAppStore.setState({ sessions: [], pendingOAuthByThread: {} })

    handleAppEvent({
      seq: 1,
      event: "session.needs",
      payload: {
        sessionId: MAIN_THREAD_ID,
        needs: "Connect Composio",
        needsKind: "oauth",
        needsData: {
          kind: "oauth",
          serverId: "conn_composio",
          serverName: "composio-mcp",
          serverUrl: "https://connect.composio.dev/mcp",
          authMode: "oauth",
          authUrl: "https://connect.composio.dev/oauth?state=abc.conn_composio",
        },
      },
    })

    expect(useAppStore.getState().pendingOAuthByThread[MAIN_THREAD_ID]).toMatchObject({
      kind: "oauth",
      serverId: "conn_composio",
      serverName: "composio-mcp",
      authMode: "oauth",
      authUrl: "https://connect.composio.dev/oauth?state=abc.conn_composio",
    })

    handleAppEvent({
      seq: 2,
      event: "session.needs",
      payload: {
        sessionId: MAIN_THREAD_ID,
        needs: null,
        needsKind: null,
      },
    })

    expect(useAppStore.getState().pendingOAuthByThread[MAIN_THREAD_ID]).toBeUndefined()
  })
})
