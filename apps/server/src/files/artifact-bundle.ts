import {
  ARTIFACT_LIMITS,
  ARTIFACT_RUNTIME_VERSION,
  normalizeArtifactPath,
  type ArtifactBundleManifest,
  type ArtifactBundleSchemaMigration,
  type ArtifactFileMap,
  type ArtifactLayoutHint,
  type ArtifactManifest,
  type ArtifactMissingRequirements,
  type ArtifactRecord,
  type ArtifactRevisionDetail,
  type ArtifactTriggersSpec,
  type ArtifactValidationIssue,
} from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  reconcileArtifactTriggers,
  type ReconcileArtifactTriggersResult,
} from "../automation/artifact-triggers.js";
import { Mcp } from "../mcp/Mcp.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { DoStorage } from "../platform/DoStorage.js";
import { slugifyArtifactName } from "../runtime/artifact-tool-registry.js";
import { Artifacts } from "../storage/Artifacts.js";
import { ensureArtifactTablesOnce } from "../storage/artifact-schema.js";
import { artifactTablePrefix, runArtifactMigrations } from "../storage/ArtifactSql.js";
import { validateArtifactDraft } from "../storage/artifact-validator.js";
import { Vault } from "../storage/Vault.js";
import { isZipLimitError, unzipFiltered, zipEntries } from "./zip.js";

export const MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES = 4 * 1024 * 1024;
const MAX_ARTIFACT_BUNDLE_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_ARTIFACT_BUNDLE_ENTRIES = ARTIFACT_LIMITS.maxFiles + 16;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const encodePrettyJson = Schema.encodeUnknownSync(
  Schema.fromJsonString(Schema.Unknown, { space: 2 }),
);

const SECRET_TEMPLATE_RE = /\{\{secret:([a-zA-Z0-9_.-]+)\}\}/g;
const CALL_MCP_RE = /\bkiko\.callMcp\s*\(\s*["']([^"'\n]{1,120})["']/g;
const DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const VALID_LAYOUTS = new Set<ArtifactLayoutHint>(["inline", "split", "full", "auto"]);

export class InvalidArtifactBundle extends Schema.TaggedError<InvalidArtifactBundle>()(
  "InvalidArtifactBundle",
  {
    code: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `invalid_artifact_bundle:${this.code}:${this.detail}`;
  }
}

export const isInvalidArtifactBundle = Schema.is(InvalidArtifactBundle);

export function isInvalidArtifactBundleError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("invalid_artifact_bundle:");
}

export interface ExportArtifactBundleOptions {
  readonly revisionId?: string;
  readonly includeSchemaMigrations?: boolean;
}

export interface ExportArtifactBundleResult {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly filename: string;
  readonly manifest: ArtifactBundleManifest;
}

export interface ImportArtifactBundleOptions {
  readonly title?: string;
  readonly description?: string;
  readonly activateTriggers?: boolean;
  readonly sourceThreadId?: string | null;
  readonly author?: string;
  readonly reason?: string;
  readonly forkFromId?: string;
}

export interface ImportArtifactBundleResult {
  readonly artifact: ArtifactRecord;
  readonly revision: ArtifactRevisionDetail;
  readonly triggers: ReconcileArtifactTriggersResult;
  readonly missingRequirements: ArtifactMissingRequirements;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function detectDeclaredRequirements(
  manifest: ArtifactManifest,
  files: ArtifactFileMap,
): { readonly mcpServers: readonly string[]; readonly secrets: readonly string[] } {
  const mcpSet = new Set<string>();
  const secretSet = new Set<string>();

  for (const srv of manifest.requirements?.mcpServers ?? []) {
    if (typeof srv === "string" && srv.trim()) mcpSet.add(srv.trim());
  }
  for (const sec of manifest.requirements?.secrets ?? []) {
    if (typeof sec === "string" && sec.trim()) secretSet.add(sec.trim());
  }

  for (const content of Object.values(files)) {
    for (const m of content.matchAll(CALL_MCP_RE)) {
      if (m[1]?.trim()) mcpSet.add(m[1].trim());
    }
    for (const m of content.matchAll(SECRET_TEMPLATE_RE)) {
      if (m[1]?.trim()) secretSet.add(m[1].trim());
    }
  }

  return {
    mcpServers: [...mcpSet].sort(),
    secrets: [...secretSet].sort(),
  };
}

function collectArtifactSchemaMigrations(
  sql: SqlStorage,
  artifactId: string,
): {
  readonly statements: readonly string[];
  readonly history: readonly ArtifactBundleSchemaMigration[];
} {
  ensureArtifactTablesOnce(sql);
  const prefix = artifactTablePrefix(artifactId);
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefixRe = new RegExp(`\\b${escapedPrefix}([a-zA-Z_][a-zA-Z0-9_]*)\\b`, "g");

  const ddlRows = sql
    .exec<{ type: string; name: string; sql: string | null }>(
      `SELECT type, name, sql FROM sqlite_master
       WHERE type IN ('table', 'index') AND name LIKE ? AND sql IS NOT NULL
       ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name ASC`,
      `${prefix}%`,
    )
    .toArray();

  const statements = ddlRows
    .map((row) => String(row.sql ?? "").trim())
    .filter((stmt) => stmt.length > 0)
    .map((stmt) => stmt.replace(prefixRe, "{{$1}}"));

  const historyRows = sql
    .exec<{ version: number; sql_hash: string; applied_at: number }>(
      `SELECT version, sql_hash, applied_at FROM tock_artifact_migrations WHERE artifact_id = ? ORDER BY version ASC`,
      artifactId,
    )
    .toArray();

  const history: ArtifactBundleSchemaMigration[] = historyRows.map((row) => ({
    version: Number(row.version),
    sqlHash: String(row.sql_hash),
    appliedAt: Number(row.applied_at),
  }));

  return { statements, history };
}

/**
 * Exports an artifact as a self-contained `.tockapp.zip` archive containing `tockapp.json` and `files/...`.
 * Never includes actual secret values, private user state/records/datasets, or publications.
 */
export const exportArtifactBundle = Effect.fn("ArtifactBundle.export")(function* (
  artifactId: string,
  opts?: ExportArtifactBundleOptions,
) {
  const artifacts = yield* Artifacts;
  const { sql } = yield* DoStorage;

  const artifact = yield* artifacts.get(artifactId);
  if (!artifact || artifact.lifecycle === "deleted") return null;
  const revision = yield* artifacts.getRevision(artifact.id, opts?.revisionId);
  if (!revision) return null;

  const now = yield* Clock.currentTimeMillis;
  const requirements = detectDeclaredRequirements(revision.manifest, revision.files);
  const triggers: ArtifactTriggersSpec = {
    ...(revision.manifest.triggers?.crons ? { crons: revision.manifest.triggers.crons } : {}),
    ...(revision.manifest.triggers?.webhooks
      ? { webhooks: revision.manifest.triggers.webhooks }
      : {}),
  };

  const sanitizedManifest: ArtifactManifest = {
    entry: revision.manifest.entry,
    ...(revision.manifest.serverEntry ? { serverEntry: revision.manifest.serverEntry } : {}),
    ...(revision.manifest.slug ? { slug: revision.manifest.slug } : {}),
    runtimeVersion: revision.manifest.runtimeVersion,
    title: revision.manifest.title,
    ...(revision.manifest.description !== undefined
      ? { description: revision.manifest.description }
      : {}),
    ...(revision.manifest.layout ? { layout: revision.manifest.layout } : {}),
    ...(revision.manifest.datasets ? { datasets: revision.manifest.datasets } : {}),
    ...(revision.manifest.actions ? { actions: revision.manifest.actions } : {}),
    ...(revision.manifest.triggers ? { triggers: revision.manifest.triggers } : {}),
    requirements,
    permissions: revision.manifest.permissions,
  };

  const schemaMigrations = opts?.includeSchemaMigrations
    ? collectArtifactSchemaMigrations(sql, artifact.id)
    : undefined;

  const bundleManifest: ArtifactBundleManifest = {
    format: "tockapp.v1",
    version: 1,
    exportedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    title: artifact.title,
    description: artifact.description,
    entry: revision.entry,
    layout: artifact.layout,
    runtimeVersion: revision.runtimeVersion,
    manifest: sanitizedManifest,
    triggers,
    requirements,
    ...(schemaMigrations ? { schemaMigrations } : {}),
  };

  const entries: Record<string, string | Uint8Array> = {
    "tockapp.json": encodePrettyJson(bundleManifest),
  };

  const sortedPaths = Object.keys(revision.files).sort();
  for (const rawPath of sortedPaths) {
    const clean = normalizeArtifactPath(rawPath);
    if (!clean) continue;
    entries[`files/${clean}`] = revision.files[rawPath]!;
  }

  const bytes = yield* zipEntries(entries);
  const slug = slugifyArtifactName(revision.manifest.slug || artifact.title, artifact.id);
  return {
    bytes,
    filename: `${slug}.tockapp.zip`,
    manifest: bundleManifest,
  };
});

/** Validates a raw ZIP entry path against zip-slip traversal and bundle layout rules. */
function classifyBundleEntryPath(
  rawPath: string,
):
  | { readonly ok: true; readonly kind: "dir" | "manifest" | "file"; readonly normalized?: string }
  | {
      readonly ok: false;
      readonly code: "zip_slip" | "invalid_entry_path";
      readonly detail: string;
    } {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    return { ok: false, code: "zip_slip", detail: `unsafe_path:${rawPath}` };
  }
  if (rawPath.startsWith("/") || DRIVE_PREFIX_RE.test(rawPath)) {
    return { ok: false, code: "zip_slip", detail: `absolute_path:${rawPath}` };
  }
  const isDir = rawPath.endsWith("/");
  const trimmed = isDir ? rawPath.slice(0, -1) : rawPath;
  if (!trimmed) {
    return { ok: false, code: "zip_slip", detail: `empty_path:${rawPath}` };
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, code: "zip_slip", detail: `traversal_segment:${rawPath}` };
    }
  }
  if (isDir) {
    if (trimmed === "files") return { ok: true, kind: "dir" };
    if (trimmed.startsWith("files/")) {
      const rel = trimmed.slice("files/".length);
      if (normalizeArtifactPath(rel)) return { ok: true, kind: "dir" };
    }
    return { ok: false, code: "invalid_entry_path", detail: `unexpected_dir:${rawPath}` };
  }
  if (trimmed === "tockapp.json") {
    return { ok: true, kind: "manifest", normalized: "tockapp.json" };
  }
  if (trimmed.startsWith("files/")) {
    const rel = trimmed.slice("files/".length);
    const normalized = normalizeArtifactPath(rel);
    if (!normalized) {
      return { ok: false, code: "invalid_entry_path", detail: `invalid_artifact_path:${rawPath}` };
    }
    return { ok: true, kind: "file", normalized };
  }
  return { ok: false, code: "invalid_entry_path", detail: `unexpected_entry:${rawPath}` };
}

function parseBundleManifest(
  rawBytes: Uint8Array,
):
  | { readonly ok: true; readonly manifest: ArtifactBundleManifest }
  | { readonly ok: false; readonly error: InvalidArtifactBundle } {
  let text: string;
  try {
    text = utf8Decoder.decode(rawBytes);
  } catch {
    return {
      ok: false,
      error: new InvalidArtifactBundle({
        code: "invalid_manifest",
        detail: "tockapp_json_not_utf8",
      }),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: new InvalidArtifactBundle({
        code: "invalid_manifest",
        detail: `tockapp_json_parse:${err instanceof Error ? err.message : String(err)}`,
      }),
    };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: new InvalidArtifactBundle({
        code: "invalid_manifest",
        detail: "tockapp_json_must_be_object",
      }),
    };
  }
  if (parsed.format !== "tockapp.v1" || parsed.version !== 1) {
    return {
      ok: false,
      error: new InvalidArtifactBundle({
        code: "unsupported_format",
        detail: `expected tockapp.v1/1, got ${String(parsed.format)}/${String(parsed.version)}`,
      }),
    };
  }
  const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
  const entry = typeof parsed.entry === "string" ? parsed.entry.trim() : "";
  const layout: ArtifactLayoutHint =
    typeof parsed.layout === "string" && VALID_LAYOUTS.has(parsed.layout as ArtifactLayoutHint)
      ? (parsed.layout as ArtifactLayoutHint)
      : "auto";
  if (!title || !entry || !isRecord(parsed.manifest)) {
    return {
      ok: false,
      error: new InvalidArtifactBundle({
        code: "invalid_manifest",
        detail: "missing_title_entry_or_manifest",
      }),
    };
  }
  const rawManifest = parsed.manifest;
  const rawPerms = isRecord(rawManifest.permissions) ? rawManifest.permissions : {};
  const stateScopes = Array.isArray(rawPerms.stateScopes)
    ? rawPerms.stateScopes.filter(
        (s): s is "personal" | "shared" | "draft" =>
          s === "personal" || s === "shared" || s === "draft",
      )
    : (["personal"] as const);
  const datasets = Array.isArray(rawPerms.datasets)
    ? rawPerms.datasets.filter((d): d is string => typeof d === "string")
    : [];
  const actions = Array.isArray(rawPerms.actions)
    ? rawPerms.actions.filter((a): a is string => typeof a === "string")
    : [];
  const triggers: ArtifactTriggersSpec | undefined = isRecord(parsed.triggers)
    ? (parsed.triggers as ArtifactTriggersSpec)
    : isRecord(rawManifest.triggers)
      ? (rawManifest.triggers as ArtifactTriggersSpec)
      : undefined;
  const rawReqs = isRecord(parsed.requirements)
    ? parsed.requirements
    : isRecord(rawManifest.requirements)
      ? rawManifest.requirements
      : {};
  const reqMcp = Array.isArray(rawReqs.mcpServers)
    ? rawReqs.mcpServers.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const reqSecrets = Array.isArray(rawReqs.secrets)
    ? rawReqs.secrets.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];

  const manifest: ArtifactManifest = {
    entry,
    ...(typeof rawManifest.serverEntry === "string" && rawManifest.serverEntry.trim()
      ? { serverEntry: rawManifest.serverEntry.trim() }
      : {}),
    ...(typeof rawManifest.slug === "string" && rawManifest.slug.trim()
      ? { slug: rawManifest.slug.trim() }
      : {}),
    runtimeVersion:
      typeof rawManifest.runtimeVersion === "string" && rawManifest.runtimeVersion.trim()
        ? rawManifest.runtimeVersion.trim()
        : ARTIFACT_RUNTIME_VERSION,
    title,
    description:
      typeof parsed.description === "string"
        ? parsed.description
        : typeof rawManifest.description === "string"
          ? rawManifest.description
          : undefined,
    layout,
    ...(Array.isArray(rawManifest.datasets)
      ? { datasets: rawManifest.datasets as ArtifactManifest["datasets"] }
      : {}),
    ...(Array.isArray(rawManifest.actions)
      ? { actions: rawManifest.actions as ArtifactManifest["actions"] }
      : {}),
    ...(triggers ? { triggers } : {}),
    requirements: { mcpServers: reqMcp, secrets: reqSecrets },
    permissions: {
      stateScopes: stateScopes.length > 0 ? stateScopes : ["personal"],
      datasets,
      actions,
      ...(typeof rawPerms.filesPick === "boolean" ? { filesPick: rawPerms.filesPick } : {}),
      ...(typeof rawPerms.export === "boolean" ? { export: rawPerms.export } : {}),
      ...(typeof rawPerms.navigate === "boolean" ? { navigate: rawPerms.navigate } : {}),
    },
  };

  let schemaMigrations: ArtifactBundleManifest["schemaMigrations"];
  if (isRecord(parsed.schemaMigrations) && Array.isArray(parsed.schemaMigrations.statements)) {
    const statements = parsed.schemaMigrations.statements.filter(
      (s): s is string => typeof s === "string" && s.trim().length > 0,
    );
    const history = Array.isArray(parsed.schemaMigrations.history)
      ? (parsed.schemaMigrations.history as ArtifactBundleSchemaMigration[])
      : [];
    schemaMigrations = { statements, history };
  }

  return {
    ok: true,
    manifest: {
      format: "tockapp.v1",
      version: 1,
      exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : "",
      title,
      description: typeof parsed.description === "string" ? parsed.description : "",
      entry,
      layout,
      runtimeVersion: manifest.runtimeVersion,
      manifest,
      triggers: triggers ?? {},
      requirements: { mcpServers: reqMcp, secrets: reqSecrets },
      ...(schemaMigrations ? { schemaMigrations } : {}),
    },
  };
}

function formatIssues(issues: readonly ArtifactValidationIssue[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.code}${i.path ? `(${i.path})` : ""}: ${i.message}`)
    .join("; ");
}

/**
 * Validates and imports a `.tockapp.zip` archive as a new artifact (or fork with a new ID),
 * reconciles bundled triggers (paused by default unless `activateTriggers: true`),
 * and reports any missing MCP servers or vault secrets.
 */
export const importArtifactBundle = Effect.fn("ArtifactBundle.import")(function* (
  zipBytes: Uint8Array,
  opts?: ImportArtifactBundleOptions,
) {
  if (zipBytes.byteLength === 0) {
    return yield* new InvalidArtifactBundle({ code: "empty_bundle", detail: "archive_is_empty" });
  }
  if (zipBytes.byteLength > MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES) {
    return yield* new InvalidArtifactBundle({
      code: "archive_too_large",
      detail: `exceeds_${MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES}_bytes`,
    });
  }

  let pathViolation: {
    readonly code: "zip_slip" | "invalid_entry_path";
    readonly detail: string;
  } | null = null;
  const seenNormalized = new Set<string>();

  const rawEntries = yield* unzipFiltered(zipBytes, {
    maxEntryBytes: ARTIFACT_LIMITS.maxFileBytes,
    maxTotalBytes: MAX_ARTIFACT_BUNDLE_DECOMPRESSED_BYTES,
    maxEntries: MAX_ARTIFACT_BUNDLE_ENTRIES,
    maxCompressedBytes: MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES,
    onEntry: (name) => {
      if (pathViolation) return;
      const check = classifyBundleEntryPath(name);
      if (!check.ok) {
        pathViolation = { code: check.code, detail: check.detail };
        return;
      }
      if (check.kind !== "dir" && check.normalized) {
        const key = `${check.kind}:${check.normalized}`;
        if (seenNormalized.has(key)) {
          pathViolation = { code: "invalid_entry_path", detail: `duplicate_entry:${name}` };
          return;
        }
        seenNormalized.add(key);
      }
    },
    acceptName: (name) => !name.endsWith("/"),
  }).pipe(
    Effect.mapError((cause) =>
      isZipLimitError(cause)
        ? new InvalidArtifactBundle({ code: cause.code, detail: cause.message })
        : new InvalidArtifactBundle({ code: "invalid_zip", detail: cause.message }),
    ),
  );

  if (pathViolation) {
    const violation = pathViolation as { readonly code: string; readonly detail: string };
    return yield* new InvalidArtifactBundle({ code: violation.code, detail: violation.detail });
  }

  const manifestBytes = rawEntries["tockapp.json"];
  if (!manifestBytes) {
    return yield* new InvalidArtifactBundle({
      code: "missing_manifest",
      detail: "missing_tockapp_json",
    });
  }

  const decodedManifest = parseBundleManifest(manifestBytes);
  if (!decodedManifest.ok) {
    return yield* decodedManifest.error;
  }

  const bundle = decodedManifest.manifest;
  const files: Record<string, string> = {};
  for (const [entryPath, bytes] of Object.entries(rawEntries)) {
    if (entryPath === "tockapp.json") continue;
    const check = classifyBundleEntryPath(entryPath);
    if (!check.ok || check.kind !== "file" || !check.normalized) {
      return yield* new InvalidArtifactBundle({
        code: check.ok ? "invalid_entry_path" : check.code,
        detail: check.ok ? `unexpected_entry:${entryPath}` : check.detail,
      });
    }
    files[check.normalized] = yield* Effect.try({
      try: () => utf8Decoder.decode(bytes),
      catch: () =>
        new InvalidArtifactBundle({
          code: "invalid_utf8",
          detail: `non_utf8_file:${check.normalized}`,
        }),
    });
  }

  if (Object.keys(files).length === 0) {
    return yield* new InvalidArtifactBundle({
      code: "empty_files",
      detail: "bundle_contains_no_files",
    });
  }

  const finalTitle = (opts?.title?.trim() || bundle.title).slice(0, ARTIFACT_LIMITS.maxTitleLength);
  const finalDescription = (opts?.description ?? bundle.description).slice(
    0,
    ARTIFACT_LIMITS.maxDescriptionLength,
  );
  const finalManifest: ArtifactManifest = {
    ...bundle.manifest,
    title: finalTitle,
    description: finalDescription,
  };

  const validation = validateArtifactDraft(finalManifest, files);
  if (!validation.ok) {
    return yield* new InvalidArtifactBundle({
      code: "validation_failed",
      detail: formatIssues(validation.issues),
    });
  }

  const artifacts = yield* Artifacts;
  const events = yield* DomainEvents;
  const mcp = yield* Mcp;
  const vault = yield* Vault;
  const { sql } = yield* DoStorage;

  const created = yield* artifacts.create({
    title: finalTitle,
    description: finalDescription,
    sourceThreadId: opts?.sourceThreadId ?? null,
    provenance: {
      kind: opts?.forkFromId ? "fork" : "bundle_import",
      ...(opts?.forkFromId ? { sourceId: opts.forkFromId } : {}),
      note: opts?.reason ?? "Imported from .tockapp.zip bundle",
    },
    entry: bundle.entry,
    layout: bundle.layout,
    manifest: finalManifest,
    files,
    author: opts?.author ?? "owner",
    reason: opts?.reason ?? (opts?.forkFromId ? `fork_bundle:${opts.forkFromId}` : "import_bundle"),
  });

  if (!created.ok) {
    return yield* new InvalidArtifactBundle({
      code: created.error,
      detail: created.issues?.length ? formatIssues(created.issues) : created.message,
    });
  }

  if (bundle.schemaMigrations && bundle.schemaMigrations.statements.length > 0) {
    yield* Effect.try({
      try: () =>
        runArtifactMigrations(sql, created.artifact.id, bundle.schemaMigrations!.statements),
      catch: (err) =>
        new InvalidArtifactBundle({
          code: "schema_migration_failed",
          detail: err instanceof Error ? err.message : String(err),
        }),
    });
  }

  yield* events.announce("artifact.event", {
    artifactId: created.artifact.id,
    seq: created.eventSeq,
    causeId: null,
    createdAt: created.revision.createdAt,
    payload: {
      kind: "revision",
      revisionId: created.revision.id,
      revisionNumber: created.revision.revisionNumber,
      title: created.artifact.title,
      author: created.revision.author,
      reason: created.revision.reason,
    },
  });

  const triggers = yield* reconcileArtifactTriggers(created.artifact.id, {
    pauseAll: opts?.activateTriggers !== true,
  });

  const allReqs = detectDeclaredRequirements(created.revision.manifest, created.revision.files);
  const [connectedServers, secretMetas] = yield* Effect.all([mcp.listServers(), vault.listMeta()]);
  const connectedNames = new Set(
    connectedServers.filter((s) => s.enabled).map((s) => s.name.trim().toLowerCase()),
  );
  const secretNames = new Set(secretMetas.map((s) => s.name.trim()));

  const missingRequirements: ArtifactMissingRequirements = {
    mcpServers: allReqs.mcpServers.filter((name) => !connectedNames.has(name.toLowerCase())),
    secrets: allReqs.secrets.filter((name) => !secretNames.has(name)),
  };

  return {
    artifact: created.artifact,
    revision: created.revision,
    triggers,
    missingRequirements,
  };
});
