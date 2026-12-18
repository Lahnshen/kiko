import {
  TOCK_PACKAGE_API_VERSION,
  type ExclusiveSlotName,
  type PackageId,
  type PackageManifest,
} from "./index"

const IN_BOX_API_RANGE = `^${TOCK_PACKAGE_API_VERSION}`

export interface BuiltinPackageSpec {
  readonly id: PackageId
  readonly description: string
  readonly trust?: "native" | "declarative"
  readonly tools?: readonly string[]
  readonly rpcHandlers?: readonly string[]
  readonly exclusiveSlots?: readonly { readonly slot: ExclusiveSlotName; readonly export?: string }[]
  readonly backend?: PackageManifest["tock"]["backend"]
  readonly permissions?: PackageManifest["tock"]["permissions"]
}

function defineBuiltinPackage(spec: BuiltinPackageSpec): BuiltinPackageSpec {
  return spec
}

/**
 * Single source of truth for every built-in (In-Box) package in Tock.
 * Server manifests (`InBox.ts`), tool gates (`Extension.ts`), DO RPC handler gates,
 * frontend `disabledIds` hiding, and CI completeness checks (`packages/lint/package-audit.ts`)
 * all derive automatically from this list.
 */
export const BUILTIN_PACKAGE_SPECS: readonly BuiltinPackageSpec[] = [
  defineBuiltinPackage({
    id: "@tock/agent-pi",
    description: "Built-in PiHarness streaming agent loop",
    exclusiveSlots: [{ slot: "agent.loop", export: "runPiTurn" }],
    backend: { agentLoop: { export: "runPiTurn", supportsStreaming: true } },
    permissions: { storage: "own", llm: true, tools: ["*"] },
  }),
  defineBuiltinPackage({
    id: "@tock/memory",
    description: "Built-in hybrid memory recall, core memory, and compaction",
    tools: ["memory_search", "memory_manage"],
    rpcHandlers: ["memory"],
    backend: {
      promptContext: { export: "renderMemoryPromptContext", maxChars: 4000 },
      hooks: [{ id: "memory-before-compact", event: "beforeCompact", export: "onBeforeCompact", priority: 10 }],
    },
    permissions: { storage: "own", llm: true },
  }),
  defineBuiltinPackage({
    id: "@tock/routines",
    description: "Built-in scheduled routines, watches, pipelines, and morning brief",
    tools: ["routine_upsert", "schedule_followup", "pipeline", "webhook"],
    rpcHandlers: ["automation"],
    backend: { alarms: ["routine_tick", "morning_brief"] },
    permissions: { storage: "own", alarms: true, notify: true },
  }),
  defineBuiltinPackage({
    id: "@tock/artifacts",
    description: "Built-in Slate artifacts: Document & Product apps, SQLite storage, MCP tools, and verification",
    tools: ["slate_discover", "slate_publish", "slate_read", "slate_manage", "slate_verify", "slate_logs"],
    permissions: { storage: "own", webhooks: true },
  }),
  defineBuiltinPackage({
    id: "@tock/files",
    description: "Built-in workspace files, skills, document extraction, and downloads",
    tools: ["file_read", "file_write", "download_url", "skill_read"],
    rpcHandlers: ["files", "skills"],
    permissions: { storage: "own" },
  }),
  defineBuiltinPackage({
    id: "@tock/mcp",
    description: "Built-in MCP server hub, catalog, and FTS5 tool discovery",
    tools: ["mcp_discover", "mcp_call", "connect_mcp"],
    rpcHandlers: ["mcp", "catalog"],
    permissions: { storage: "own", fetch: ["*"], mcp: ["*"] },
  }),
  defineBuiltinPackage({
    id: "@tock/email",
    description: "Built-in inbound and outbound MIME email threads",
    tools: ["send_email"],
    permissions: { storage: "own", notify: true, webhooks: true },
  }),
  defineBuiltinPackage({
    id: "@tock/webfetch",
    description: "Built-in outbound HTTP fetch and link previews",
    tools: ["web_fetch", "http_request"],
    permissions: { fetch: ["*"] },
  }),
  defineBuiltinPackage({
    id: "@tock/subagents",
    description: "Built-in background subagent orchestration",
    tools: ["spawn_subagent", "cancel_subagent"],
    rpcHandlers: ["subagents"],
    permissions: { storage: "own", llm: true, actors: true, notify: true },
  }),
  defineBuiltinPackage({
    id: "@tock/visuals",
    description: "Built-in interactive HTML visuals, surfaces, plans, drafts, and followups",
    tools: [
      "show_visual",
      "update_visual",
      "show_surface",
      "update_surface",
      "html_render",
      "propose_plan",
      "draft_message",
      "suggest_followups",
    ],
    rpcHandlers: ["surfaces"],
    permissions: { storage: "own" },
  }),
  defineBuiltinPackage({
    id: "@tock/tasks",
    description: "Built-in per-session task checklists",
    tools: ["task_list", "task_write"],
    rpcHandlers: ["tasks"],
    permissions: { storage: "own" },
  }),
  defineBuiltinPackage({
    id: "@tock/codemode",
    description: "Built-in sandboxed QuickJS codemode and durable replayable scripts",
    tools: ["codemode", "run_script", "script_wait", "script_cancel"],
    rpcHandlers: ["scripts"],
    permissions: { storage: "own" },
  }),
  defineBuiltinPackage({
    id: "@tock/chat-bubbles",
    description: "Built-in default chat message renderer",
    exclusiveSlots: [{ slot: "chat.message", export: "ChatBubbles" }],
  }),
  defineBuiltinPackage({
    id: "@tock/transcript",
    description: "Built-in default chat transcript list",
    exclusiveSlots: [{ slot: "chat.transcript", export: "Transcript" }],
  }),
  defineBuiltinPackage({
    id: "@tock/composer",
    description: "Built-in default message composer",
    exclusiveSlots: [{ slot: "chat.composer", export: "Composer" }],
  }),
  defineBuiltinPackage({
    id: "@tock/chat-header",
    description: "Built-in default chat header bar",
    exclusiveSlots: [{ slot: "chat.header", export: "ChatHeader" }],
  }),
  defineBuiltinPackage({
    id: "@tock/empty-state",
    description: "Built-in default idle empty thread screen",
    exclusiveSlots: [{ slot: "chat.emptyState", export: "YukiIdle" }],
  }),
  defineBuiltinPackage({
    id: "@tock/sidebar",
    description: "Built-in default left sidebar navigation",
    exclusiveSlots: [{ slot: "chrome.sidebar", export: "LeftSidebar" }],
  }),
  defineBuiltinPackage({
    id: "@tock/theme-yuki",
    description: "Built-in Yuki default theme tokens",
    trust: "declarative",
    exclusiveSlots: [{ slot: "theme.tokens" }],
  }),
  defineBuiltinPackage({
    id: "@tock/icons-huge",
    description: "Built-in Hugeicons icon set",
    trust: "declarative",
    exclusiveSlots: [{ slot: "icons.pack" }],
  }),
  defineBuiltinPackage({
    id: "@tock/fonts-yuki",
    description: "Built-in Yuki default typography pack",
    trust: "declarative",
    exclusiveSlots: [{ slot: "fonts.pack" }],
  }),
]

/** Kernel-owned core tools that never belong to a disableable In-Box package. */
export const KERNEL_CORE_TOOLS: ReadonlySet<string> = new Set([
  "ask_owner",
  "notify_owner",
  "request_secret",
  "channel",
  "read_history",
  "backend_discover",
  "backend_call",
  "package_tools_list",
  "package_tool_call",
  // "This computer" on a self-hosted server: offered only when the runner provides it, and switched on or off there.
  "computer_run",
  "computer_read_file",
  "computer_write_file",
  "computer_list_files",
  "computer_save_to_kiko",
  "computer_save_from_kiko",
])

/** Kernel-owned DO handler modules that always stay active. */
export const KERNEL_RPC_HANDLERS: ReadonlySet<string> = new Set([
  "chat",
  "chat-session",
  "failure",
  "index",
  "models",
  "packages",
  "providers",
  "session",
  "settings",
  "threads",
  "types",
])

export const BUILTIN_MANIFESTS: readonly PackageManifest[] = BUILTIN_PACKAGE_SPECS.map((spec) => ({
  name: spec.id,
  version: TOCK_PACKAGE_API_VERSION,
  description: spec.description,
  license: "MIT",
  tock: {
    apiVersion: IN_BOX_API_RANGE,
    kind: "in_box",
    trust: spec.trust ?? "native",
    ...(spec.exclusiveSlots ? { slots: { exclusive: [...spec.exclusiveSlots] } } : {}),
    ...(spec.backend ? { backend: spec.backend } : {}),
    ...(spec.permissions ? { permissions: spec.permissions } : {}),
  },
}))

export const BUILTIN_MANIFEST_BY_ID: ReadonlyMap<PackageId, PackageManifest> = new Map(
  BUILTIN_MANIFESTS.map((manifest) => [manifest.name, manifest]),
)

export const DEFAULT_EXCLUSIVE_SLOTS: Readonly<Record<ExclusiveSlotName, PackageId>> = (() => {
  const out: Partial<Record<ExclusiveSlotName, PackageId>> = {}
  for (const spec of BUILTIN_PACKAGE_SPECS) {
    for (const decl of spec.exclusiveSlots ?? []) {
      out[decl.slot] = spec.id
    }
  }
  // All 10 ExclusiveSlotName entries are populated above; verified by packages/lint/package-audit.ts.
  return out as Record<ExclusiveSlotName, PackageId>
})()

export const BUILTIN_TOOL_TO_PACKAGE: Readonly<Record<string, PackageId>> = (() => {
  const out: Record<string, PackageId> = {}
  for (const spec of BUILTIN_PACKAGE_SPECS) {
    for (const tool of spec.tools ?? []) {
      out[tool] = spec.id
    }
  }
  return out
})()

export const BUILTIN_RPC_HANDLER_TO_PACKAGE: Readonly<Record<string, PackageId>> = (() => {
  const out: Record<string, PackageId> = {}
  for (const spec of BUILTIN_PACKAGE_SPECS) {
    for (const handler of spec.rpcHandlers ?? []) {
      out[handler] = spec.id
    }
  }
  return out
})()
