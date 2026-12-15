import { arr, bool, lit, map, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import type { ArtifactRecord, ArtifactRevisionDetail } from "@kiko/protocol/artifacts";
import { strEnum, type KikoToolsDeps } from "./helpers.js";

const PatchOpSchema = union([
  obj({ kind: lit("create"), path: str({ minLength: 1 }), content: str() }),
  obj({ kind: lit("replace"), path: str({ minLength: 1 }), content: str() }),
  obj({
    kind: lit("patch"),
    path: str({ minLength: 1 }),
    find: str({ minLength: 1 }),
    replace: str(),
    all: opt(bool()),
  }),
  obj({ kind: lit("delete"), path: str({ minLength: 1 }) }),
  obj({ kind: lit("rename"), from: str({ minLength: 1 }), to: str({ minLength: 1 }) }),
]);

const ProjectionSchema = obj({
  slot: str({ minLength: 1 }),
  allowedFields: arr(str()),
});

const AllowedMcpSchema = obj({
  server: str({ minLength: 1 }),
  tools: opt(arr(str())),
});

const ActionSpecSchema = obj({
  name: str({ minLength: 1 }),
  description: opt(str()),
  inputSchema: opt(map(unknown())),
  readOnly: opt(bool()),
  requiresApproval: opt(bool()),
});

const CronTriggerSchema = obj({
  key: str({ minLength: 1 }),
  schedule: str({ minLength: 1 }),
  timezone: opt(str()),
  action: str({ minLength: 1 }),
  input: opt(map(unknown())),
  enabled: opt(bool()),
});

const WebhookTriggerSchema = obj({
  key: str({ minLength: 1 }),
  action: str({ minLength: 1 }),
  description: opt(str()),
  filterScript: opt(str()),
  enabled: opt(bool()),
});

const TriggersSchema = obj({
  crons: opt(arr(CronTriggerSchema)),
  webhooks: opt(arr(WebhookTriggerSchema)),
});

const RequirementsSchema = obj({
  mcpServers: opt(arr(str())),
  secrets: opt(arr(str())),
});

export const ArtifactToolParams = obj({
  action: strEnum([
    "discover", "create", "read", "patch", "restore", "list", "list_revisions",
    "set_lifecycle", "pin", "state_get", "state_patch", "dataset_read", "dataset_update",
    "bind_dataset", "list_bindings", "set_binding_enabled", "publish", "list_publications",
    "rotate_publication", "revoke_publication", "invoke_action", "logs", "errors", "fork", "promote",
    "db_list_collections", "db_query", "db_get", "db_put", "db_patch", "db_delete",
    "mcp_grants_list", "mcp_grant_approve", "mcp_grant_revoke",
    "list_tools", "call_tool", "reconcile_triggers", "export_bundle", "import_bundle",
  ]),
  artifactId: opt(str({ minLength: 1 })),
  id: opt(str()),
  slug: opt(str()),
  title: opt(str({ minLength: 1 })),
  description: opt(str()),
  entry: opt(str()),
  layout: opt(union([lit("inline"), lit("split"), lit("full"), lit("auto")])),
  files: opt(map(str())),
  datasets: opt(arr(str())),
  actions: opt(arr(str())),
  allowedMcp: opt(arr(AllowedMcpSchema)),
  actionSpecs: opt(arr(ActionSpecSchema)),
  triggers: opt(TriggersSchema),
  requirements: opt(RequirementsSchema),
  stateScopes: opt(arr(union([lit("personal"), lit("shared"), lit("draft")]))),
  revisionId: opt(str()),
  targetRevisionId: opt(str()),
  expectedRevisionNumber: opt(num()),
  ops: opt(arr(PatchOpSchema)),
  file: opt(str()),
  startLine: opt(num()),
  endLine: opt(num()),
  filter: opt(str()),
  query: opt(str()),
  lifecycle: opt(union([lit("active"), lit("archived"), lit("deleted"), lit("all")])),
  limit: opt(num()),
  reason: opt(str()),
  pinned: opt(bool()),
  pinOrder: opt(num()),
  scope: opt(union([lit("personal"), lit("shared"), lit("draft")])),
  value: opt(unknown()),
  expectedVersion: opt(num()),
  slot: opt(str()),
  datasetSlot: opt(str()),
  snapshot: opt(unknown()),
  cursor: opt(str()),
  sourceEventId: opt(str()),
  freshnessMs: opt(num()),
  bindingId: opt(str()),
  pausedReason: opt(str()),
  triggerKind: opt(union([lit("routine"), lit("webhook"), lit("manual")])),
  triggerRef: opt(str()),
  selectedFields: opt(arr(str())),
  transformScript: opt(str()),
  enabled: opt(bool()),
  publicationId: opt(str()),
  refreshMode: opt(union([lit("frozen"), lit("live"), lit("follow_releases")])),
  mode: opt(union([lit("view"), lit("submit")])),
  submitCollections: opt(arr(str())),
  readCollections: opt(arr(str())),
  wakeAgent: opt(bool()),
  projections: opt(arr(ProjectionSchema)),
  allowRemix: opt(bool()),
  allowDownload: opt(bool()),
  expiresAt: opt(num()),
  mcpServer: opt(str()),
  mcpTools: opt(arr(str())),
  mcpTool: opt(str()),
  actionName: opt(str()),
  toolName: opt(str()),
  readOnlyOnly: opt(bool()),
  requestId: opt(str()),
  actionArgs: opt(map(unknown())),
  contentBase64: opt(str()),
  activateTriggers: opt(bool()),
  includeSchemaMigrations: opt(bool()),
  forkFrom: opt(str()),
  pauseAll: opt(bool()),
  workspacePaths: opt(arr(str())),
  collection: opt(str()),
  recordId: opt(str()),
  data: opt(unknown()),
  patch: opt(map(unknown())),
  sortKey: opt(str()),
  prefix: opt(str()),
  order: opt(union([lit("asc"), lit("desc")])),
  offset: opt(num()),
  dbFilter: opt(map(unknown())),
});

export const formatArtifactUrl = (deps: KikoToolsDeps, path: string): string => {
  const origin = deps.getAppOrigin?.().trim().replace(/\/$/, "");
  return origin ? `${origin}${path}` : path;
};

export const inlineWsSnapshot = (snapshot: unknown): unknown => {
  try {
    return new TextEncoder().encode(JSON.stringify(snapshot ?? null)).byteLength <= 64 * 1024 ? snapshot : undefined;
  } catch {
    return undefined;
  }
};

export const emitRevisionEvent = (
  deps: KikoToolsDeps,
  result: { readonly artifact: ArtifactRecord; readonly revision: ArtifactRevisionDetail; readonly eventSeq: number },
) =>
  deps.onArtifactEvent({
    artifactId: result.artifact.id,
    seq: result.eventSeq,
    causeId: null,
    createdAt: result.revision.createdAt,
    payload: {
      kind: "revision",
      revisionId: result.revision.id,
      revisionNumber: result.revision.revisionNumber,
      title: result.artifact.title,
      author: result.revision.author,
      reason: result.revision.reason,
    },
  });
