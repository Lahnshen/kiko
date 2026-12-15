import * as Effect from "effect/Effect";
import { encodeJson } from "../platform/Json.js";
import type { DomainEvents } from "../platform/DomainEvents.js";
import { parseJsonStringList } from "../lib/sql.js";
import { isTriageSession } from "../lib/text.js";
import { COLUMNS, execThreadSql, type Row } from "./thread-row.js";

export interface ChannelConfig {
  readonly brief: string | null;
  readonly model: string | null;
  readonly thinkingLevel: string | null;
  readonly allowedMcp: readonly string[] | null;
  readonly allowedSkills: readonly string[] | null;
  readonly emailAlias: string | null;
}

export type ChannelConfigPatch = Partial<ChannelConfig>;

const EMAIL_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const configOf = (row: Row): ChannelConfig => ({
  brief: row.brief,
  model: row.model,
  thinkingLevel: row.thinking_level,
  allowedMcp: parseJsonStringList(row.allowed_mcp_json),
  allowedSkills: parseJsonStringList(row.allowed_skills_json),
  emailAlias: row.email_alias,
});

/** A channel's agent settings (brief, model, allowed tools, email alias), kept on its thread row. */
export function makeChannelConfigs({
  sql,
  events,
  byId,
}: {
  readonly sql: SqlStorage;
  readonly events: DomainEvents["Service"];
  readonly byId: (threadId: string) => Row | undefined;
}) {
  const channelConfig = Effect.fn("Threads.channelConfig")((threadId: string) =>
    Effect.sync((): ChannelConfig | undefined => {
      const row = byId(threadId);
      if (!row || row.deleted) return undefined;
      return configOf(row);
    }),
  );

  const channelConfigBySession = Effect.fn("Threads.channelConfigBySession")((session: string) =>
    Effect.sync((): { threadId: string; config: ChannelConfig } | undefined => {
      const row = execThreadSql<Row>(
        sql,
        `SELECT ${COLUMNS} FROM tock_threads WHERE session = ? AND deleted = 0`,
        session,
      ).toArray()[0];
      if (!row) return undefined;
      return {
        threadId: row.id,
        config: configOf(row),
      };
    }),
  );

  const findByEmailAlias = Effect.fn("Threads.findByEmailAlias")((alias: string) =>
    Effect.sync((): { threadId: string; session: string } | undefined => {
      const normalized = alias.trim().toLowerCase();
      if (!normalized) return undefined;
      const row = sql
        .exec<{ id: string; session: string }>(
          "SELECT id, session FROM tock_threads WHERE deleted = 0 AND email_alias = ? LIMIT 1",
          normalized,
        )
        .toArray()[0];
      if (!row) return undefined;
      return { threadId: row.id, session: row.session };
    }),
  );

  const configureChannel = Effect.fn("Threads.configureChannel")(function* (
    threadId: string,
    patch: ChannelConfigPatch,
  ): Effect.fn.Return<ChannelConfig> {
    const row = byId(threadId);
    if (!row || row.deleted) throw new Error("unknown_thread");
    let emailAlias = row.email_alias;
    if (patch.emailAlias !== undefined) {
      const cleaned = patch.emailAlias ? patch.emailAlias.trim().toLowerCase() : null;
      if (cleaned && !EMAIL_ALIAS_RE.test(cleaned)) {
        throw new Error(`invalid_email_alias:${cleaned}`);
      }
      if (cleaned) {
        const conflict = sql
          .exec<{ id: string }>(
            "SELECT id FROM tock_threads WHERE deleted = 0 AND id != ? AND email_alias = ? LIMIT 1",
            threadId,
            cleaned,
          )
          .toArray()[0];
        if (conflict) throw new Error(`email_alias_taken:${cleaned}`);
      }
      emailAlias = cleaned;
    }
    const next: Row = {
      ...row,
      brief: patch.brief === undefined ? row.brief : patch.brief?.trim() || null,
      model: patch.model === undefined ? row.model : patch.model?.trim() || null,
      thinking_level:
        patch.thinkingLevel === undefined
          ? row.thinking_level
          : patch.thinkingLevel?.trim() || null,
      allowed_mcp_json:
        patch.allowedMcp === undefined
          ? row.allowed_mcp_json
          : patch.allowedMcp === null
            ? null
            : yield* encodeJson(patch.allowedMcp),
      allowed_skills_json:
        patch.allowedSkills === undefined
          ? row.allowed_skills_json
          : patch.allowedSkills === null
            ? null
            : yield* encodeJson(patch.allowedSkills),
      email_alias: emailAlias,
    };
    sql.exec(
      `UPDATE tock_threads
       SET brief = ?, model = ?, thinking_level = ?, allowed_mcp_json = ?, allowed_skills_json = ?, email_alias = ?
       WHERE id = ?`,
      next.brief,
      next.model,
      next.thinking_level,
      next.allowed_mcp_json,
      next.allowed_skills_json,
      next.email_alias,
      next.id,
    );
    if (!isTriageSession(row.session))
      yield* events.changed("threads", { action: "upsert", id: threadId });
    return (yield* channelConfig(threadId))!;
  });

  return { channelConfig, channelConfigBySession, findByEmailAlias, configureChannel };
}
