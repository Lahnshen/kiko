export type CoworkerId = "maya" | "kai"

export interface CoworkerSpec {
  readonly id: CoworkerId
  readonly actorId: string
  readonly name: string
  readonly role: string
  readonly focus: string
  readonly systemPrompt: string
}

export interface CoworkerAssignment {
  readonly coworkerId: CoworkerId
  readonly actorId: string
  readonly name: string
  readonly role: string
  readonly task: string
  readonly summary: string
  readonly taskCount: number
  readonly updatedAt: number
}

export interface CoworkersState {
  readonly assignments: readonly CoworkerAssignment[]
  readonly activeIds: readonly string[]
}

export interface CoworkerActorReply {
  readonly actorId: string
  readonly coworkerId: CoworkerId
  readonly name: string
  readonly role: string
  readonly taskCount: number
  readonly logCount: number
  readonly summary: string
}

export interface CoworkerAssignArgs {
  readonly coworkerId?: string
  readonly task?: string
}

export interface CoworkerListEntry {
  readonly id: CoworkerId
  readonly actorId: string
  readonly name: string
  readonly role: string
  readonly focus: string
  readonly status: "active" | "idle"
  readonly taskCount: number
}

export interface CoworkerListResult {
  readonly coworkers: readonly CoworkerListEntry[]
  readonly activeCount: number
}

export const COWORKER_ROSTER: readonly CoworkerSpec[] = [
  {
    id: "maya",
    actorId: "coworker:maya",
    name: "Maya",
    role: "research",
    focus: "Architecture, tradeoffs, and synthesis",
    systemPrompt: "You are Maya, a research and architecture coworker. Be concise and evidence-driven.",
  },
  {
    id: "kai",
    actorId: "coworker:kai",
    name: "Kai",
    role: "engineering",
    focus: "Implementation, verification, and edge cases",
    systemPrompt: "You are Kai, an engineering and verification coworker. Focus on concrete execution.",
  },
]

export const DEFAULT_COWORKERS_STATE: CoworkersState = {
  assignments: [],
  activeIds: [],
}

export function findCoworkerSpec(rawId: string | undefined): CoworkerSpec | undefined {
  if (!rawId) return undefined
  const normalized = rawId.trim().toLowerCase().replace(/^coworker:/, "")
  return COWORKER_ROSTER.find((spec) => spec.id === normalized)
}

export function selectCoworkersForPrompt(prompt: string): readonly CoworkerSpec[] {
  const lower = prompt.toLowerCase()
  const mentionsMaya = /\bmaya\b/.test(lower)
  const mentionsKai = /\bkai\b/.test(lower)
  if (mentionsMaya && !mentionsKai) return [COWORKER_ROSTER[0]!]
  if (mentionsKai && !mentionsMaya) return [COWORKER_ROSTER[1]!]
  return COWORKER_ROSTER
}

export function normalizeCoworkersState(raw: unknown): CoworkersState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { assignments: [], activeIds: [] }
  }
  const rec = raw as Record<string, unknown>
  const activeIds = Array.isArray(rec.activeIds)
    ? rec.activeIds.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
  const assignments: CoworkerAssignment[] = []
  if (Array.isArray(rec.assignments)) {
    for (const item of rec.assignments) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      const spec = findCoworkerSpec(typeof row.coworkerId === "string" ? row.coworkerId : undefined)
      if (!spec) continue
      assignments.push({
        coworkerId: spec.id,
        actorId: typeof row.actorId === "string" ? row.actorId : spec.actorId,
        name: typeof row.name === "string" ? row.name : spec.name,
        role: typeof row.role === "string" ? row.role : spec.role,
        task: typeof row.task === "string" ? row.task : "",
        summary: typeof row.summary === "string" ? row.summary : "",
        taskCount: typeof row.taskCount === "number" && Number.isFinite(row.taskCount) ? row.taskCount : 0,
        updatedAt: typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      })
    }
  }
  return { assignments, activeIds }
}

export function formatDelegationReport(replies: readonly CoworkerActorReply[]): string {
  return replies.map((reply) => `[${reply.name}/${reply.role} #${reply.taskCount}] ${reply.summary}`).join("\n")
}
