import {
  TOCK_PACKAGE_API_VERSION,
  type ExclusiveSlotName,
  type PackageId,
  type PackageManifest,
} from "@kiko/protocol/packages";

const IN_BOX_API_RANGE = `^${TOCK_PACKAGE_API_VERSION}`;

export const IN_BOX_PACKAGES: readonly PackageManifest[] = [
  {
    name: "@tock/agent-pi",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in PiHarness streaming agent loop",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      slots: {
        exclusive: [{ slot: "agent.loop", export: "runPiTurn" }],
      },
      backend: {
        agentLoop: { export: "runPiTurn", supportsStreaming: true },
      },
      permissions: {
        storage: "own",
        llm: true,
        tools: ["*"],
      },
    },
  },
  {
    name: "@tock/memory",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in hybrid memory recall, core memory, and compaction",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      backend: {
        promptContext: { export: "renderMemoryPromptContext", maxChars: 4000 },
        hooks: [
          {
            id: "memory-before-compact",
            event: "beforeCompact",
            export: "onBeforeCompact",
            priority: 10,
          },
        ],
      },
      permissions: {
        storage: "own",
        llm: true,
      },
    },
  },
  {
    name: "@tock/routines",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in scheduled routines, watches, and morning brief",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      backend: {
        alarms: ["routine_tick", "morning_brief"],
      },
      permissions: {
        storage: "own",
        alarms: true,
        notify: true,
      },
    },
  },
  {
    name: "@tock/artifacts",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in living artifacts, revisions, datasets, and server actions",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        storage: "own",
        webhooks: true,
      },
    },
  },
  {
    name: "@tock/files",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in workspace files, document extraction, and downloads",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        storage: "own",
      },
    },
  },
  {
    name: "@tock/mcp",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in MCP server hub and FTS5 tool discovery",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        storage: "own",
        fetch: ["*"],
        mcp: ["*"],
      },
    },
  },
  {
    name: "@tock/email",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in inbound and outbound MIME email threads",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        storage: "own",
        notify: true,
        webhooks: true,
      },
    },
  },
  {
    name: "@tock/webfetch",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in outbound HTTP fetch and link previews",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        fetch: ["*"],
      },
    },
  },
  {
    name: "@tock/subagents",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in background subagent orchestration",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        storage: "own",
        llm: true,
        actors: true,
        notify: true,
      },
    },
  },
  {
    name: "@tock/visuals",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in interactive HTML visuals and charts",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      permissions: {
        storage: "own",
      },
    },
  },
  {
    name: "@tock/chat-bubbles",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in default chat message renderer",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      slots: {
        exclusive: [{ slot: "chat.message", export: "ChatBubbles" }],
      },
    },
  },
  {
    name: "@tock/sidebar",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in default left sidebar navigation",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "native",
      slots: {
        exclusive: [{ slot: "chrome.sidebar", export: "LeftSidebar" }],
      },
    },
  },
  {
    name: "@tock/theme-yuki",
    version: TOCK_PACKAGE_API_VERSION,
    description: "Built-in Yuki default theme tokens",
    license: "MIT",
    tock: {
      apiVersion: IN_BOX_API_RANGE,
      kind: "in_box",
      trust: "declarative",
      slots: {
        exclusive: [{ slot: "theme.tokens" }],
      },
    },
  },
];

export const IN_BOX_BY_ID: ReadonlyMap<PackageId, PackageManifest> = new Map(
  IN_BOX_PACKAGES.map((manifest) => [manifest.name, manifest]),
);

export const DEFAULT_EXCLUSIVE_SLOTS: Readonly<Partial<Record<ExclusiveSlotName, PackageId>>> = {
  "agent.loop": "@tock/agent-pi",
  "chat.message": "@tock/chat-bubbles",
  "chrome.sidebar": "@tock/sidebar",
  "theme.tokens": "@tock/theme-yuki",
};
