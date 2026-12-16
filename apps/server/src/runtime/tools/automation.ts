import * as Effect from "effect/Effect";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, map, num, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { oneLineDescription } from "../../mcp/policy.js";
import { prepareMultimodalToolOutput } from "../../mcp/mcp-result.js";
import {
  activeModelContextWindow,
  channelIdOf,
  errJson,
  okJson,
  resultJson,
  strEnum,
  runEffect,
  type KikoToolsDeps,
} from "./helpers.js";

const ScheduleFollowupParams = obj({
  action: opt(strEnum(["schedule", "list", "cancel"])),
  delaySeconds: opt(num()),
  runAt: opt(str()),
  note: opt(str()),
  scheduleId: opt(str({ minLength: 1 })),
});
const RoutineUpsertParams = obj({
  action: opt(strEnum(["upsert", "list", "delete"])),
  id: opt(str({ minLength: 1 })),
  name: opt(str()),
  schedule: opt(str()),
  scheduleType: opt(strEnum(["cron", "interval", "delayed", "daily", "rrule"])),
  prompt: opt(str()),
  checkScript: opt(str()),
  quietIfUnchanged: opt(bool()),
  enabled: opt(bool()),
  channelId: opt(str()),
  watchKind: opt(strEnum(["script", "url", "mcp"])),
  watchTarget: opt(str()),
  autoDeleteOnMatch: opt(bool()),
  surfaceId: opt(str()),
});
const WebhookParams = obj({
  action: strEnum(["list", "upsert", "delete", "errors"]),
  id: opt(str({ minLength: 1 })),
  name: opt(str()),
  secretName: opt(str()),
  filterScript: opt(str()),
  channelId: opt(str()),
  enabled: opt(bool()),
  limit: opt(num({ minimum: 1, maximum: 100 })),
});
const PipelineParams = obj({
  action: strEnum(["list", "run", "resume"]),
  pipelineId: opt(str({ minLength: 1 })),
  input: opt(str()),
  runId: opt(str({ minLength: 1 })),
  approved: opt(bool()),
  note: opt(str()),
});
const ChannelParams = obj({
  action: strEnum(["list", "create", "post", "subscribe", "unsubscribe", "subscriptions"]),
  title: opt(str({ minLength: 1 })),
  folder: opt(str()),
  brief: opt(str()),
  emailAlias: opt(str()),
  channelId: opt(str({ minLength: 1 })),
  text: opt(str({ minLength: 1 })),
  expectReply: opt(bool()),
  replyMode: opt(strEnum(["none", "callback", "wait"])),
  replyToHandoffId: opt(str({ minLength: 1 })),
  mode: opt(strEnum(["all", "mentions", "replies", "errors"])),
  delivery: opt(strEnum(["wake", "inbox_only"])),
});
const SendEmailParams = obj({
  body: str({ minLength: 1 }),
  to: opt(str({ minLength: 3 })),
  subject: opt(str({ minLength: 1 })),
  emailId: opt(str({ minLength: 1 })),
  inReplyTo: opt(str({ minLength: 1 })),
  replyToLatest: opt(bool()),
});

export function createAutomationTools(deps: KikoToolsDeps): ToolRegistration[] {
  return [
    defineTool({
      name: "schedule_followup",
      description:
        "Schedule, list, or cancel durable follow-up reminders and wake-ups: action 'schedule' (default) accepts delaySeconds or runAt (ISO timestamp, local wall-clock YYYY-MM-DDTHH:MM, or HH:MM) + note; action 'list' lists scheduled follow-ups; action 'cancel' cancels by scheduleId.",
      parameters: ScheduleFollowupParams,
      async execute(args, api) {
        const action = args.action ?? "schedule";
        switch (action) {
          case "list":
            return okJson({ followups: await runEffect(deps, deps.listFollowups()) });
          case "cancel":
            if (!args.scheduleId) return errJson("schedule_id_required");
            return okJson({
              cancelled: await runEffect(deps, deps.cancelFollowup(args.scheduleId)),
              scheduleId: args.scheduleId,
            });
          case "schedule": {
            if (!args.note?.trim()) return errJson("note_required");
            if (args.delaySeconds === undefined && !args.runAt?.trim()) {
              return errJson("delay_seconds_or_run_at_required");
            }
            const when = {
              ...(args.delaySeconds !== undefined ? { delaySeconds: args.delaySeconds } : {}),
              ...(args.runAt !== undefined ? { runAt: args.runAt } : {}),
            };
            return okJson({
              scheduleId: await runEffect(deps, deps.scheduleFollowup(when, args.note, String(api.conversationId))),
            });
          }
          default: {
            const _exhaustive: never = action;
            throw new Error(`unsupported_followup_action:${String(_exhaustive)}`);
          }
        }
      },
    }),
    defineTool({
      name: "routine_upsert",
      description:
        "Create, update, list (action 'list'), or delete (action 'delete' + id) recurring watches and routines. Pass checkScript (TypeScript run in djs) or watchKind/watchTarget to hash external state with zero LLM tokens and only wake when it changes. Set autoDeleteOnMatch=true for one-shot async watchers that clean up automatically once state changes. Pass surfaceId to patch a live Surface directly at 0 LLM tokens.",
      parameters: RoutineUpsertParams,
      execute: (args, api) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const action = args.action ?? "upsert";
            switch (action) {
              case "list":
                return okJson(yield* deps.routines.list());
              case "delete":
                if (!args.id) return errJson("routine_id_required");
                return okJson({ deleted: yield* deps.routines.delete(args.id) });
              case "upsert": {
                if (!args.name || !args.schedule || !args.scheduleType || !args.prompt) {
                  return errJson("routine_fields_required");
                }
                const saved = yield* deps.routines.upsert(
                  {
                    id: args.id,
                    name: args.name,
                    schedule: args.schedule,
                    scheduleType: args.scheduleType,
                    prompt: args.prompt,
                    checkScript: args.checkScript ?? null,
                    quietIfUnchanged: args.quietIfUnchanged ?? true,
                    enabled: args.enabled ?? true,
                    channelId: args.channelId ?? (yield* channelIdOf(deps, api)),
                    watchKind: args.watchKind ?? null,
                    watchTarget: args.watchTarget ?? null,
                    autoDeleteOnMatch: args.autoDeleteOnMatch ?? false,
                    surfaceId: args.surfaceId ?? null,
                  },
                  (yield* deps.settings.get()).timezone,
                );
                return okJson(saved);
              }
              default: {
                const _exhaustive: never = action;
                throw new Error(`unsupported_routine_action:${String(_exhaustive)}`);
              }
            }
          }),
        ),
    }),
    defineTool({
      name: "webhook",
      description:
        "Manage inbound webhooks: action 'list' lists configured hooks, 'upsert' creates/updates a hook by id (name, secretName, filterScript, channelId, enabled), 'delete' removes a hook by id, and 'errors' lists recent webhook filter or delivery errors (optional id and limit).",
      parameters: WebhookParams,
      async execute(args) {
        switch (args.action) {
          case "list":
            return okJson({ webhooks: await runEffect(deps, deps.listWebhooks()) });
          case "upsert":
            if (!args.id) return errJson("webhook_id_required");
            return okJson(
              await runEffect(deps, deps.upsertWebhook({
                id: args.id,
                name: args.name,
                secretName: args.secretName,
                filterScript: args.filterScript,
                channelId: args.channelId,
                enabled: args.enabled,
              })),
            );
          case "delete":
            if (!args.id) return errJson("webhook_id_required");
            return okJson({ deleted: await runEffect(deps, deps.deleteWebhook(args.id)), id: args.id });
          case "errors":
            return okJson({ errors: await runEffect(deps, deps.listWebhookErrors(args.id, args.limit ?? 25)) });
          default: {
            const _exhaustive: never = args.action;
            throw new Error(`unsupported_webhook_action:${String(_exhaustive)}`);
          }
        }
      },
    }),
    defineTool({
      name: "pipeline",
      description:
        "Manage multi-step channel pipelines: action 'list' lists pipelines, 'run' starts pipelineId with optional input, and 'resume' approves or rejects a paused runId (requires explicit approved boolean).",
      parameters: PipelineParams,
      async execute(args) {
        switch (args.action) {
          case "list":
            return okJson({ pipelines: await runEffect(deps, deps.listPipelines()) });
          case "run":
            if (!args.pipelineId) return errJson("pipeline_id_required");
            return okJson(await runEffect(deps, deps.runPipeline(args.pipelineId, args.input ?? "")), true);
          case "resume":
            if (!args.runId) return errJson("run_id_required");
            if (typeof args.approved !== "boolean") return errJson("approved_boolean_required");
            return okJson(await runEffect(deps, deps.resumePipeline(args.runId, args.approved, args.note)), true);
          default: {
            const _exhaustive: never = args.action;
            throw new Error(`unsupported_pipeline_action:${String(_exhaustive)}`);
          }
        }
      },
    }),
    defineTool({
      name: "mcp_discover",
      description:
        "List connected MCP servers with tool counts, search indexed MCP tools by query (returns compact matches plus full inputSchema for top hits), or inspect a specific server (full schemas if <=10 tools, compact summary if >10 tools).",
      parameters: obj({
        server: opt(str()),
        query: opt(str()),
        limit: opt(num({ minimum: 1, maximum: 25 })),
      }),
      replay: "safe",
      execute: (args, api) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const allowedMcp =
              (yield* deps.getChannelForSession(String(api.conversationId)))?.config.allowedMcp ?? null;
            if (args.query && args.query.trim().length > 0) {
              if (args.server && (yield* deps.mcp.countIndexedTools(args.server)) === 0) {
                yield* deps.mcp.discoverTools(args.server);
              }
              const raw = yield* deps.mcp.searchTools(args.query, {
                serverName: args.server,
                limit: args.limit ?? 5,
              });
              const matches = allowedMcp
                ? raw.matches.filter((m) => allowedMcp.includes(m.serverName))
                : raw.matches;
              const tools = allowedMcp
                ? raw.tools.filter((t) => allowedMcp.includes(t.serverName))
                : raw.tools;
              return okJson({
                query: args.query,
                ...(args.server ? { server: args.server } : {}),
                matches,
                tools,
              });
            }
            if (!args.server) {
              const listed = (yield* deps.mcp.listServers()).filter(
                (s) => !allowedMcp || allowedMcp.includes(s.name),
              );
              const servers = yield* Effect.forEach(listed, (s) =>
                Effect.map(
                  s.toolCount === null || s.toolCount === undefined
                    ? deps.mcp.countIndexedTools(s.name)
                    : Effect.succeed(s.toolCount),
                  (toolCount) => ({
                    name: s.name,
                    url: s.url,
                    authMode: s.authMode,
                    enabled: s.enabled,
                    toolCount,
                  }),
                ),
              );
              return okJson({ servers });
            }
            const tools = yield* deps.mcp.discoverTools(args.server);
            if (tools.length <= 10) {
              return okJson({ server: args.server, totalTools: tools.length, mode: "full", tools });
            }
            return okJson({
              server: args.server,
              totalTools: tools.length,
              mode: "compact",
              tools: tools.map((t) => ({
                name: t.name,
                description: oneLineDescription(t.description),
                readOnly: t.readOnly,
              })),
            });
          }),
        ),
    }),
    defineTool({
      name: "mcp_call",
      description: "Invoke any tool on any connected Remote MCP server.",
      parameters: obj({ server: str(), tool: str(), args: opt(map(unknown())) }),
      execute: (args, api, context) =>
        runEffect(
          deps,
          Effect.gen(function* () {
            const contextWindow = yield* Effect.promise(() => activeModelContextWindow(api, context));
            const result = yield* deps.mcp.callTool(args.server, args.tool, args.args ?? {});
            const output = yield* prepareMultimodalToolOutput(result, {
              workspace: deps.workspace,
              files: deps.files,
              prefix: `mcp-${args.server}-${args.tool}`,
              sourceSessionId: String(api.conversationId),
              contextWindow,
            });
            return { output };
          }),
          context.abortSignal,
        ),
    }),
    defineTool({
      name: "channel",
      description:
        "Manage channels and cross-chat messaging: action 'list' lists channels (including Yuki main chat), 'create' creates a topic channel, 'post' sends a server-authenticated handoff to channelId (or 'yuki'/'main'; replyMode='callback' pushes the reply/error back automatically when target finishes, replyMode='wait' waits inline for the reply, expectReply=true asks target to reply manually), 'subscribe'/'unsubscribe'/'subscriptions' manage real-time push notifications from other channels.",
      parameters: ChannelParams,
      async execute(args, api) {
        switch (args.action) {
          case "list":
            return okJson({
              channels: (await runEffect(deps, deps.listChannels())).map((c) => ({
                id: c.id,
                title: c.meta.title ?? c.title,
                preview: c.preview,
                folder: c.meta.folder,
                unread: c.meta.unread,
                archived: c.meta.archived,
                ...(c.id === "00000000-0000-4000-8000-000000000001" ? { isMain: true } : {}),
              })),
            });
          case "create":
            if (!args.title) return errJson("title_required");
            return okJson(
              await runEffect(deps, deps.createChannel({
                title: args.title,
                folder: args.folder,
                brief: args.brief,
                emailAlias: args.emailAlias,
              })),
            );
          case "post": {
            if (!args.channelId || !args.text) return errJson("channel_id_and_text_required");
            const res = await runEffect(
              deps,
              deps.postToChannel({
                fromConversationId: String(api.conversationId),
                channelId: args.channelId,
                text: args.text,
                ...(args.expectReply !== undefined ? { expectReply: args.expectReply } : {}),
                ...(args.replyMode !== undefined ? { replyMode: args.replyMode } : {}),
                ...(args.replyToHandoffId !== undefined ? { replyToHandoffId: args.replyToHandoffId } : {}),
              }),
            );
            return res.ok ? okJson(res) : { ...okJson(res), isError: true as const };
          }
          case "subscribe": {
            if (!args.channelId) return errJson("channel_id_required");
            if (!deps.subscribeChannel) return errJson("channel_subscriptions_unavailable");
            return okJson(
              await runEffect(
                deps,
                deps.subscribeChannel({
                  subscriberConversationId: String(api.conversationId),
                  sourceChannelId: args.channelId,
                  ...(args.mode ? { mode: args.mode } : {}),
                  ...(args.delivery ? { delivery: args.delivery } : {}),
                }),
              ),
            );
          }
          case "unsubscribe": {
            if (!args.channelId) return errJson("channel_id_required");
            if (!deps.unsubscribeChannel) return errJson("channel_subscriptions_unavailable");
            return okJson(
              await runEffect(
                deps,
                deps.unsubscribeChannel({
                  subscriberConversationId: String(api.conversationId),
                  sourceChannelId: args.channelId,
                }),
              ),
            );
          }
          case "subscriptions": {
            if (!deps.listChannelSubscriptions) return okJson({ subscriptions: [] });
            return okJson({
              subscriptions: await runEffect(
                deps,
                deps.listChannelSubscriptions(String(api.conversationId)),
              ),
            });
          }
          default: {
            const _exhaustive: never = args.action;
            throw new Error(`unsupported_channel_action:${String(_exhaustive)}`);
          }
        }
      },
    }),
    defineTool({
      name: "read_history",
      description:
        "Read recent messages from the current channel or a specified channelId, or pass query to search older messages across channels (or one channelId).",
      parameters: obj({
        channelId: opt(str({ minLength: 1 })),
        query: opt(str({ minLength: 1 })),
        limit: opt(num({ minimum: 1, maximum: 50 })),
      }),
      replay: "safe",
      async execute(args, api) {
        if (args.query) {
          return okJson(
            {
              query: args.query,
              hits: await runEffect(deps, deps.searchHistory(args.query, args.channelId, args.limit ?? 10)),
            },
            true,
          );
        }
        const ch = args.channelId ?? (await runEffect(deps, channelIdOf(deps, api))) ?? "";
        return okJson(
          { channelId: ch, messages: await runEffect(deps, deps.readChannelHistory(ch, args.limit ?? 20)) },
          true,
        );
      },
    }),
    defineTool({
      name: "send_email",
      description:
        "Send an outbound plain-text email (pass to, subject, body, optional inReplyTo Message-ID) or reply to an inbound email in this channel (pass body with emailId or replyToLatest: true).",
      parameters: SendEmailParams,
      async execute(args, api) {
        const channelId = await runEffect(deps, channelIdOf(deps, api));
        if (args.to && (args.emailId || args.replyToLatest)) {
          return errJson("ambiguous_send_and_reply", { ok: false });
        }
        if (args.emailId || args.replyToLatest) {
          return resultJson(
            await runEffect(deps, deps.replyEmail({ channelId, emailId: args.emailId, body: args.body })),
          );
        }
        if (args.to) {
          if (!args.subject) return errJson("subject_required", { ok: false });
          return resultJson(
            await runEffect(deps, deps.sendEmail({
              channelId,
              to: args.to,
              subject: args.subject,
              body: args.body,
              inReplyTo: args.inReplyTo ?? null,
              references: args.inReplyTo ?? null,
            })),
          );
        }
        if (args.inReplyTo) {
          return resultJson(
            await runEffect(deps, deps.replyEmail({ channelId, emailId: args.inReplyTo, body: args.body })),
          );
        }
        return errJson("recipient_or_reply_target_required", { ok: false });
      },
    }),
  ];
}
