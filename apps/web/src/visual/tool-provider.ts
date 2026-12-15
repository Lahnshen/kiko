import { callBackend } from "~/backend/calls"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

export type KikoToolProvider = Record<
  string,
  (args: Record<string, unknown>) => Promise<unknown>
>

/**
 * Live Kiko RPC ToolProvider for OpenUI Lang `Query()` and `Mutation()` calls.
 * List tools return `{ rows, count }` so OpenUI defaults like `{ rows: [] }` and
 * expressions like `@Filter(routines.rows, ...)` / `@Count(routines.rows)` always match.
 */
export function createKikoToolProvider(): KikoToolProvider {
  return {
    list_files: async (args) => {
      const limit = typeof args.limit === "number" ? Math.min(100, Math.max(1, args.limit)) : 25
      const prefix =
        typeof args.prefix === "string" && args.prefix.trim() ? args.prefix.trim() : undefined
      const files = await callBackend("file.list", {})
      const filtered = files.filter((f) => {
        if (!prefix) return true
        const path = (f as { readonly path?: string }).path ?? f.name
        return path.startsWith(prefix) || f.name.startsWith(prefix)
      })
      const rows = filtered.slice(0, limit).map((f) => ({
        id: f.id,
        name: f.name,
        path: (f as { readonly path?: string }).path ?? f.name,
        mime: f.mime ?? "",
        mimeType: f.mime ?? "",
        size: f.size ?? 0,
        createdAt: f.createdAt,
      }))
      return { rows, count: rows.length }
    },

    list_routines: async () => {
      const routines = await callBackend("routine.list", {})
      const rows = routines.map((r) => ({
        id: r.id,
        name: r.name,
        schedule: r.schedule,
        enabled: Boolean(r.enabled),
        lastStatus: r.lastRunStatus ?? null,
        lastRunStatus: r.lastRunStatus ?? null,
        nextRunAt: r.nextRunAt ?? null,
      }))
      return { rows, count: rows.length }
    },

    list_mcp_servers: async () => {
      const servers = await callBackend("mcp.list", {})
      const rows = servers.map((s) => ({
        id: s.id,
        name: s.name,
        enabled: Boolean(s.enabled),
        connectionState: s.connectionState ?? "disconnected",
        toolCount: s.toolCount ?? 0,
      }))
      return { rows, count: rows.length }
    },

    list_plugins: async () => {
      const plugins = await callBackend("plugin.list", {})
      const rows = plugins.map((p) => ({
        slug: p.slug,
        name: p.name,
        description: p.description,
        enabled: p.enabled !== false,
      }))
      return { rows, count: rows.length }
    },

    list_skills: async () => {
      const skills = await callBackend("skill.list", {})
      const rows = skills.map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        enabled: s.enabled !== false,
      }))
      return { rows, count: rows.length }
    },

    toggle_routine: async (args) => {
      const id = typeof args.id === "string" ? args.id.trim() : ""
      if (!id) throw new Error("toggle_routine requires a routine id")
      if (typeof args.enabled !== "boolean") {
        throw new Error("toggle_routine requires enabled to be a boolean")
      }
      const enabled = args.enabled
      const routines = await callBackend("routine.list", {})
      const existing = routines.find((r) => r.id === id)
      if (!existing) throw new Error(`Routine ${id} not found`)
      await callBackend("routine.upsert", {
        routine: {
          id: existing.id,
          name: existing.name,
          schedule: existing.schedule,
          scheduleType: existing.scheduleType,
          prompt: existing.prompt,
          checkScript: existing.checkScript ?? null,
          quietIfUnchanged: existing.quietIfUnchanged ?? true,
          enabled,
          ...(existing.channelId ? { channelId: existing.channelId } : {}),
          ...(existing.watchKind ? { watchKind: existing.watchKind } : {}),
          ...(existing.watchTarget ? { watchTarget: existing.watchTarget } : {}),
          ...(existing.autoDeleteOnMatch !== undefined
            ? { autoDeleteOnMatch: existing.autoDeleteOnMatch }
            : {}),
          ...(existing.surfaceId ? { surfaceId: existing.surfaceId } : {}),
        },
      })
      return { ok: true, id, enabled }
    },

    run_routine: async (args) => {
      const id = typeof args.id === "string" ? args.id.trim() : ""
      if (!id) throw new Error("run_routine requires a routine id")
      await callBackend("routine.runNow", { routineId: id })
      return { ok: true, id, triggered: true }
    },

    list_workspace_files: async (args) => {
      const prefix = typeof args.prefix === "string" && args.prefix.trim() ? args.prefix.trim() : undefined
      const limit = typeof args.limit === "number" ? Math.min(200, Math.max(1, args.limit)) : 50
      const res = await callBackend("workspace.list", prefix ? { prefix } : {})
      const rows = (res.files ?? []).slice(0, limit).map((f) => ({
        path: f.path,
        size: f.size,
        updatedAt: f.updatedAt,
      }))
      return { rows, count: rows.length }
    },

    read_workspace_file: async (args) => {
      const path = typeof args.path === "string" ? args.path.trim() : ""
      if (!path) throw new Error("read_workspace_file requires a path")
      const res = (await callBackend("workspace.read", { path })) as {
        readonly path?: string
        readonly content?: string
        readonly updatedAt?: number
      }
      const content = typeof res?.content === "string" ? res.content : ""
      let parsedJson: unknown = undefined
      if (path.toLowerCase().endsWith(".json") || content.trim().startsWith("{") || content.trim().startsWith("[")) {
        parsedJson = Option.getOrUndefined(decodeJson(content))
      }
      return {
        path: res?.path ?? path,
        content,
        ...(parsedJson !== undefined ? { json: parsedJson } : {}),
        updatedAt: res?.updatedAt ?? Date.now(),
      }
    },

    search_workspace: async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : ""
      if (!query) return { rows: [], count: 0 }
      const limit = typeof args.limit === "number" ? Math.min(50, Math.max(1, args.limit)) : 20
      const res = await callBackend("workspace.search", { query, limit })
      const raw = (res as { readonly hits?: unknown } | null)?.hits ?? res
      const rows = Array.isArray(raw) ? raw : []
      return { rows, count: rows.length }
    },

    list_mcp_tools: async (args) => {
      const serverName = typeof args.serverName === "string" ? args.serverName.trim() : ""
      if (!serverName) throw new Error("list_mcp_tools requires a serverName")
      const res = await callBackend("mcp.tools", { serverName })
      const raw = (res as { readonly tools?: unknown } | null)?.tools ?? res
      const rows = Array.isArray(raw) ? raw : []
      return { rows, count: rows.length }
    },
  }
}
