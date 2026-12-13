import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ArtifactBackup, BackupManifest, SkippedRow } from "./backup-shared.js";

const decodeColumn = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function stripLeadingFrontmatter(md: string): string {
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
  return m ? m[1]! : md;
}

function serializeSkillMarkdown(row: {
  name: string;
  description: string;
  source: string;
  commitSha: string | null;
  bodyMd: string;
  filesObj: unknown;
  channelsArr: unknown;
  enabled: boolean;
  updatedAt: number;
}): string {
  const { filesObj, channelsArr } = row;

  const headerLines = [
    "---",
    `name: ${JSON.stringify(row.name)}`,
    `description: ${JSON.stringify(row.description)}`,
    `source: ${JSON.stringify(row.source)}`,
    `enabled: ${row.enabled ? "true" : "false"}`,
    ...(row.commitSha !== null ? [`commitSha: ${JSON.stringify(row.commitSha)}`] : []),
    ...(channelsArr !== null ? [`channels: ${JSON.stringify(channelsArr)}`] : []),
    ...(filesObj && typeof filesObj === "object" && Object.keys(filesObj).length > 0
      ? [`files: ${JSON.stringify(filesObj)}`]
      : []),
    `updatedAt: ${row.updatedAt}`,
    "---",
  ];
  const body = stripLeadingFrontmatter(row.bodyMd);
  return `${headerLines.join("\n")}\n${body}`;
}

/**
 * Every readable portable row as archive entries: memory, skills, workspace, routines, tasks and webhooks. Secrets
 * stay out. A row that cannot be read is left out and listed in the manifest's `skipped`, so nothing is lost silently.
 */
export function collectPortableEntries(
  sql: SqlStorage,
  now: number,
): { readonly entries: Record<string, string | Uint8Array>; readonly skipped: readonly SkippedRow[] } {
  const files: Record<string, string | Uint8Array> = {};
  const skipped: SkippedRow[] = [];

  const coreRow = sql
    .exec<{ content: string }>(`SELECT content FROM tock_memory_core WHERE id = 1`)
    .toArray()[0];
  files["memory/core.md"] = coreRow ? String(coreRow.content ?? "") : "";

  const memoryRows = sql
    .exec<{
      id: string;
      kind: string;
      topic: string;
      content: string;
      keywords: string;
      source_session_id: string | null;
      channel_id: string | null;
      created_at: number;
    }>(
      `SELECT id, kind, topic, content, keywords, source_session_id, channel_id, created_at
       FROM tock_memory_items
       WHERE superseded_by IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .toArray();
  const itemsJsonl = memoryRows
    .map((r) =>
      JSON.stringify({
        id: String(r.id),
        kind: String(r.kind),
        topic: String(r.topic ?? "other"),
        content: String(r.content),
        keywords: String(r.keywords ?? ""),
        sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
        channelId: r.channel_id ? String(r.channel_id) : null,
        createdAt: Number(r.created_at),
      }),
    )
    .join("\n");
  files["memory/items.jsonl"] = itemsJsonl ? `${itemsJsonl}\n` : "";

  const channelRows = sql
    .exec<{ channel_id: string; content: string }>(
      `SELECT channel_id, content FROM tock_channel_memory ORDER BY channel_id ASC`,
    )
    .toArray();
  for (const r of channelRows) {
    const encodedId = encodeURIComponent(String(r.channel_id));
    files[`memory/channels/${encodedId}.md`] = String(r.content ?? "");
  }

  const skillRows = sql
    .exec<{
      name: string;
      description: string;
      source: string;
      commit_sha: string | null;
      body_md: string;
      files_json: string;
      channels_json: string | null;
      enabled: number;
      updated_at: number;
    }>(
      `SELECT name, description, source, commit_sha, body_md, files_json, channels_json, enabled, updated_at
       FROM tock_skills
       ORDER BY name ASC`,
    )
    .toArray();
  let skills = 0;
  for (const r of skillRows) {
    const name = String(r.name);
    const filesObj = decodeColumn(String(r.files_json ?? "{}"));
    const channelsArr = r.channels_json ? decodeColumn(String(r.channels_json)) : Option.some(null);
    if (Option.isNone(filesObj) || Option.isNone(channelsArr)) {
      skipped.push({ table: "tock_skills", key: name, reason: Option.isNone(filesObj) ? "files_json_unreadable" : "channels_json_unreadable" });
      continue;
    }
    skills += 1;
    files[`skills/${name}.md`] = serializeSkillMarkdown({
      name,
      description: String(r.description ?? ""),
      source: String(r.source ?? "manual"),
      commitSha: r.commit_sha ? String(r.commit_sha) : null,
      bodyMd: String(r.body_md ?? ""),
      filesObj: filesObj.value,
      channelsArr: channelsArr.value,
      enabled: Number(r.enabled) !== 0,
      updatedAt: Number(r.updated_at),
    });
  }

  const workspaceRows = sql
    .exec<{ path: string; content: string }>(
      `SELECT path, content FROM tock_workspace_files ORDER BY path ASC`,
    )
    .toArray();
  for (const r of workspaceRows) {
    const rel = String(r.path).replace(/^\/+/, "").replace(/^workspace\/+/, "");
    if (!rel) continue;
    files[`workspace/${rel}`] = String(r.content ?? "");
  }

  const routineRows = sql
    .exec<{
      id: string;
      name: string;
      schedule: string;
      schedule_type: string;
      prompt: string;
      check_script: string | null;
      quiet_if_unchanged: number;
      last_hash: string | null;
      enabled: number;
      last_run_at: number | null;
      channel_id: string | null;
      watch_kind: string | null;
      watch_target: string | null;
      auto_delete_on_match: number;
      surface_id: string | null;
      updated_at: number;
    }>(
      `SELECT id, name, schedule, schedule_type, prompt, check_script, quiet_if_unchanged, last_hash,
              enabled, last_run_at, channel_id, watch_kind, watch_target, auto_delete_on_match,
              surface_id, updated_at
       FROM tock_routines
       ORDER BY id ASC`,
    )
    .toArray();
  const routines = routineRows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    schedule: String(r.schedule),
    scheduleType: String(r.schedule_type),
    prompt: String(r.prompt),
    checkScript: r.check_script ? String(r.check_script) : null,
    quietIfUnchanged: Number(r.quiet_if_unchanged) !== 0,
    lastHash: r.last_hash ? String(r.last_hash) : null,
    enabled: Number(r.enabled) !== 0,
    lastRunAt: r.last_run_at !== null && r.last_run_at !== undefined ? Number(r.last_run_at) : null,
    channelId: r.channel_id ? String(r.channel_id) : null,
    watchKind: r.watch_kind ? String(r.watch_kind) : null,
    watchTarget: r.watch_target ? String(r.watch_target) : null,
    autoDeleteOnMatch: Number(r.auto_delete_on_match) !== 0,
    surfaceId: r.surface_id ? String(r.surface_id) : null,
    updatedAt: Number(r.updated_at),
  }));
  files["routines.json"] = JSON.stringify(routines, null, 2);

  const taskRows = sql
    .exec<{
      id: string;
      title: string;
      description: string;
      status: string;
      channel_id: string | null;
      source: string;
      summary: string;
      due_at: number | null;
      created_at: number;
      updated_at: number;
      completed_at: number | null;
    }>(
      `SELECT id, title, description, status, channel_id, source, summary, due_at,
              created_at, updated_at, completed_at
       FROM tock_tasks
       ORDER BY created_at ASC, id ASC`,
    )
    .toArray();
  const tasks = taskRows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    description: String(r.description ?? ""),
    status: String(r.status ?? "proposed"),
    channelId: r.channel_id ? String(r.channel_id) : null,
    source: String(r.source ?? "agent"),
    summary: String(r.summary ?? ""),
    dueAt: r.due_at !== null && r.due_at !== undefined ? Number(r.due_at) : null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    completedAt:
      r.completed_at !== null && r.completed_at !== undefined ? Number(r.completed_at) : null,
  }));
  files["tasks.json"] = JSON.stringify(tasks, null, 2);

  const webhookRows = sql
    .exec<{
      id: string;
      name: string;
      secret_name: string;
      filter_script: string | null;
      channel_id: string | null;
      enabled: number;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT id, name, secret_name, filter_script, channel_id, enabled, created_at, updated_at
       FROM tock_webhooks
       ORDER BY created_at ASC, id ASC`,
    )
    .toArray();
  const webhooks = webhookRows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    secretName: String(r.secret_name),
    filterScript: r.filter_script ? String(r.filter_script) : null,
    channelId: r.channel_id ? String(r.channel_id) : null,
    enabled: Number(r.enabled) !== 0,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }));
  files["webhooks.json"] = JSON.stringify(webhooks, null, 2);

  // Portable artifacts backup (metadata, active revision + inline blobs, state, datasets, bindings — never publication secrets).
  const artifacts: ArtifactBackup[] = [];
  const hasArtifactsTable =
    sql
      .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tock_artifacts' LIMIT 1`)
      .toArray().length > 0;
  if (hasArtifactsTable) {
    const artifactRows = sql
      .exec<{
        id: string;
        title: string;
        description: string;
        source_thread_id: string | null;
        active_revision_id: string | null;
        revision_number: number;
        lifecycle: string;
        runtime_version: string;
        layout: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT id, title, description, source_thread_id, active_revision_id, revision_number,
                lifecycle, runtime_version, layout, created_at, updated_at
         FROM tock_artifacts
         WHERE lifecycle != 'deleted'
         ORDER BY created_at ASC, id ASC`,
      )
      .toArray();

    for (const a of artifactRows) {
      const artifactId = String(a.id);
      const activeRevId = a.active_revision_id ? String(a.active_revision_id) : null;
      const revRow = activeRevId
        ? sql
            .exec<{
              id: string;
              revision_number: number;
              manifest_digest: string;
              manifest_json: string;
              files_json: string;
              entry: string;
              runtime_version: string;
              author: string;
              reason: string;
              file_count: number;
              total_bytes: number;
              created_at: number;
            }>(
              `SELECT id, revision_number, manifest_digest, manifest_json, files_json, entry,
                      runtime_version, author, reason, file_count, total_bytes, created_at
               FROM tock_artifact_revisions WHERE id = ?`,
              activeRevId,
            )
            .toArray()[0]
        : undefined;

      const blobs: Array<{
        digest: string;
        bytes: number;
        mediaType: string;
        inlineContent: string;
        createdAt: number;
      }> = [];
      if (revRow) {
        const filesMapOpt = decodeColumn(String(revRow.files_json));
        if (Option.isSome(filesMapOpt) && filesMapOpt.value && typeof filesMapOpt.value === "object") {
          const seenDigests = new Set<string>();
          for (const val of Object.values(filesMapOpt.value as Record<string, unknown>)) {
            const rawRef =
              typeof val === "string"
                ? val
                : val && typeof val === "object" && typeof (val as { digest?: unknown }).digest === "string"
                  ? (val as { digest: string }).digest
                  : null;
            const digest = rawRef?.startsWith("sha256:") ? rawRef.slice("sha256:".length) : rawRef;
            if (!digest || seenDigests.has(digest)) continue;
            seenDigests.add(digest);
            const blobRow = sql
              .exec<{ digest: string; bytes: number; media_type: string; inline_content: string | null; created_at: number }>(
                `SELECT digest, bytes, media_type, inline_content, created_at FROM tock_artifact_blobs WHERE digest = ?`,
                digest,
              )
              .toArray()[0];
            if (blobRow && typeof blobRow.inline_content === "string") {
              blobs.push({
                digest: String(blobRow.digest),
                bytes: Number(blobRow.bytes),
                mediaType: String(blobRow.media_type),
                inlineContent: blobRow.inline_content,
                createdAt: Number(blobRow.created_at),
              });
            }
          }
        }
      }

      const stateRows = sql
        .exec<{ scope: string; principal: string; version: number; value_json: string; updated_at: number }>(
          `SELECT scope, principal, version, value_json, updated_at FROM tock_artifact_state WHERE artifact_id = ?`,
          artifactId,
        )
        .toArray();

      const datasetRows = sql
        .exec<{
          id: string;
          slot: string;
          schema_version: number;
          sequence: number;
          snapshot_json: string;
          cursor: string | null;
          freshness_ms: number | null;
          updated_at: number;
        }>(
          `SELECT id, slot, schema_version, sequence, snapshot_json, cursor, freshness_ms, updated_at
           FROM tock_artifact_datasets WHERE artifact_id = ? ORDER BY slot ASC`,
          artifactId,
        )
        .toArray();

      const bindingRows = sql
        .exec<{
          id: string;
          dataset_slot: string;
          trigger_kind: string;
          trigger_ref: string | null;
          selected_fields_json: string;
          transform_script: string | null;
          enabled: number;
          created_at: number;
          updated_at: number;
        }>(
          `SELECT id, dataset_slot, trigger_kind, trigger_ref, selected_fields_json, transform_script, enabled, created_at, updated_at
           FROM tock_artifact_bindings WHERE artifact_id = ? ORDER BY created_at ASC`,
          artifactId,
        )
        .toArray();

      const libRow = sql
        .exec<{ pinned: number; pin_order: number | null; last_opened_at: number | null; last_view: string | null }>(
          `SELECT pinned, pin_order, last_opened_at, last_view FROM tock_artifact_library WHERE artifact_id = ?`,
          artifactId,
        )
        .toArray()[0];

      artifacts.push({
        id: artifactId,
        title: String(a.title),
        description: String(a.description ?? ""),
        sourceThreadId: a.source_thread_id ? String(a.source_thread_id) : null,
        activeRevisionId: activeRevId,
        revisionNumber: Number(a.revision_number),
        lifecycle: String(a.lifecycle),
        runtimeVersion: String(a.runtime_version),
        layout: String(a.layout),
        createdAt: Number(a.created_at),
        updatedAt: Number(a.updated_at),
        revision: revRow
          ? {
              id: String(revRow.id),
              revisionNumber: Number(revRow.revision_number),
              manifestDigest: String(revRow.manifest_digest),
              manifestJson: String(revRow.manifest_json),
              filesJson: String(revRow.files_json),
              entry: String(revRow.entry),
              runtimeVersion: String(revRow.runtime_version),
              author: String(revRow.author),
              reason: String(revRow.reason ?? ""),
              fileCount: Number(revRow.file_count),
              totalBytes: Number(revRow.total_bytes),
              createdAt: Number(revRow.created_at),
            }
          : null,
        blobs,
        state: stateRows.map((s) => ({
          scope: String(s.scope),
          principal: String(s.principal),
          version: Number(s.version),
          valueJson: String(s.value_json),
          updatedAt: Number(s.updated_at),
        })),
        datasets: datasetRows.map((d) => ({
          id: String(d.id),
          slot: String(d.slot),
          schemaVersion: Number(d.schema_version),
          sequence: Number(d.sequence),
          snapshotJson: String(d.snapshot_json),
          cursor: d.cursor ? String(d.cursor) : null,
          freshnessMs: d.freshness_ms !== null && d.freshness_ms !== undefined ? Number(d.freshness_ms) : null,
          updatedAt: Number(d.updated_at),
        })),
        bindings: bindingRows.map((b) => ({
          id: String(b.id),
          datasetSlot: String(b.dataset_slot),
          triggerKind: String(b.trigger_kind),
          triggerRef: b.trigger_ref ? String(b.trigger_ref) : null,
          selectedFieldsJson: String(b.selected_fields_json),
          transformScript: b.transform_script ? String(b.transform_script) : null,
          enabled: Number(b.enabled) !== 0,
          createdAt: Number(b.created_at),
          updatedAt: Number(b.updated_at),
        })),
        library: libRow
          ? {
              pinned: Number(libRow.pinned) !== 0,
              pinOrder: libRow.pin_order !== null && libRow.pin_order !== undefined ? Number(libRow.pin_order) : null,
              lastOpenedAt:
                libRow.last_opened_at !== null && libRow.last_opened_at !== undefined
                  ? Number(libRow.last_opened_at)
                  : null,
              lastView: libRow.last_view ? String(libRow.last_view) : null,
            }
          : null,
      });
    }
  }
  if (artifacts.length > 0) {
    files["artifacts.json"] = JSON.stringify(artifacts, null, 2);
  }

  const manifest: BackupManifest = {
    version: 1,
    exportedAt: new Date(now).toISOString(),
    counts: {
      memoryItems: memoryRows.length,
      channelMemories: channelRows.length,
      skills,
      workspaceFiles: workspaceRows.length,
      routines: routines.length,
      tasks: tasks.length,
      webhooks: webhooks.length,
      ...(artifacts.length > 0 ? { artifacts: artifacts.length } : {}),
    },
    ...(skipped.length > 0 ? { skipped } : {}),
  };
  files["manifest.json"] = JSON.stringify(manifest, null, 2);
  return { entries: files, skipped };
}
