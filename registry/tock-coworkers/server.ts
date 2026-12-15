import type { TockKernelContext } from "@tock/package-sdk"
import {
  COWORKER_ROSTER,
  findCoworkerSpec,
  formatDelegationReport,
  normalizeCoworkersState,
  selectCoworkersForPrompt,
  type CoworkerActorReply,
  type CoworkerAssignArgs,
  type CoworkerAssignment,
  type CoworkerListEntry,
  type CoworkerListResult,
  type CoworkerSpec,
  type CoworkersState,
} from "./shared"

interface TockActorContext {
  readonly id: string
  readonly packageId: string
  readonly label: string
  readonly config: Readonly<Record<string, unknown>>
  readonly kv: {
    readonly get: (key: string) => Promise<unknown>
    readonly set: (key: string, value: unknown) => Promise<unknown>
    readonly delete: (key: string) => Promise<boolean>
    readonly list: (prefix?: string) => Promise<readonly { readonly key: string; readonly value: unknown }[]>
  }
  readonly log: {
    readonly append: (level: string, message: string, data?: unknown) => Promise<{ readonly seq: number }>
    readonly recent: (limit?: number) => Promise<readonly { readonly seq: number; readonly message: string }[]>
  }
}

export async function onInit(
  init: Readonly<Record<string, unknown>> | undefined,
  actor: TockActorContext,
): Promise<{ readonly ready: true; readonly coworkerId: string; readonly role: string }> {
  const coworkerId = typeof init?.coworkerId === "string" ? init.coworkerId : actor.id.replace(/^coworker:/, "")
  const role = typeof init?.role === "string" ? init.role : "generalist"
  await actor.kv.set("coworkerId", coworkerId)
  await actor.kv.set("role", role)
  await actor.kv.set("tasks", 0)
  await actor.log.append("info", `initialized:${actor.label}`, { coworkerId, role })
  return { ready: true, coworkerId, role }
}

export async function onMessage(
  args: Readonly<Record<string, unknown>> | undefined,
  actor: TockActorContext,
): Promise<CoworkerActorReply> {
  const task = String(args?.task ?? args?.text ?? "").trim()
  const rawId = await actor.kv.get("coworkerId")
  const spec = findCoworkerSpec(typeof rawId === "string" ? rawId : actor.id) ?? COWORKER_ROSTER[0]!
  const rawRole = await actor.kv.get("role")
  const role = typeof rawRole === "string" && rawRole.length > 0 ? rawRole : spec.role
  const prevTasks = Number((await actor.kv.get("tasks")) ?? 0)
  const taskCount = Number.isFinite(prevTasks) ? prevTasks + 1 : 1
  await actor.kv.set("tasks", taskCount)
  await actor.kv.set("lastTask", task)
  await actor.log.append("info", `handled:${task}`, { taskCount, role })
  const recent = await actor.log.recent(20)
  const summary = `${actor.label} (${role}) processed: ${task}`
  return {
    actorId: actor.id,
    coworkerId: spec.id,
    name: actor.label,
    role,
    taskCount,
    logCount: recent.length,
    summary,
  }
}

export async function coworkerAction(
  args: Readonly<Record<string, unknown>> | undefined,
  actor: TockActorContext,
): Promise<unknown> {
  const kind = typeof args?.kind === "string" ? args.kind : "assign"
  if (kind === "status") {
    const role = String((await actor.kv.get("role")) ?? "generalist")
    const taskCount = Number((await actor.kv.get("tasks")) ?? 0)
    const lastTask = String((await actor.kv.get("lastTask")) ?? "")
    const recent = await actor.log.recent(10)
    return { actorId: actor.id, name: actor.label, role, taskCount, lastTask, logCount: recent.length }
  }
  return onMessage(args, actor)
}

async function delegateToCoworker(
  spec: CoworkerSpec,
  task: string,
  kernel: TockKernelContext,
): Promise<CoworkerActorReply> {
  if (!kernel.actors) {
    throw new Error("actors_permission_required")
  }
  await kernel.actors.spawn(spec.actorId, {
    label: spec.name,
    init: { coworkerId: spec.id, role: spec.role },
  })
  const raw = await kernel.actors.call(spec.actorId, "onMessage", { task })
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    actorId: typeof rec.actorId === "string" ? rec.actorId : spec.actorId,
    coworkerId: spec.id,
    name: typeof rec.name === "string" ? rec.name : spec.name,
    role: typeof rec.role === "string" ? rec.role : spec.role,
    taskCount: typeof rec.taskCount === "number" ? rec.taskCount : 1,
    logCount: typeof rec.logCount === "number" ? rec.logCount : 1,
    summary: typeof rec.summary === "string" ? rec.summary : `${spec.name} (${spec.role}) processed: ${task}`,
  }
}

async function recordDelegations(
  replies: readonly CoworkerActorReply[],
  task: string,
  kernel: TockKernelContext,
): Promise<CoworkersState> {
  const prev = normalizeCoworkersState(kernel.state ? (await kernel.state.get()).value : null)
  const now = Date.now()
  const additions: CoworkerAssignment[] = replies.map((reply) => ({
    coworkerId: reply.coworkerId,
    actorId: reply.actorId,
    name: reply.name,
    role: reply.role,
    task,
    summary: reply.summary,
    taskCount: reply.taskCount,
    updatedAt: now,
  }))
  const activeSet = new Set<string>(prev.activeIds)
  for (const reply of replies) activeSet.add(reply.actorId)
  const next: CoworkersState = {
    assignments: [...prev.assignments, ...additions].slice(-20),
    activeIds: [...activeSet],
  }
  if (kernel.state) {
    await kernel.state.patch(next)
  }
  return next
}

export async function coworker_assign(
  args: CoworkerAssignArgs | undefined,
  kernel: TockKernelContext,
): Promise<CoworkerActorReply> {
  const spec = findCoworkerSpec(args?.coworkerId) ?? COWORKER_ROSTER[0]!
  const task = typeof args?.task === "string" ? args.task.trim() : ""
  const reply = await delegateToCoworker(spec, task, kernel)
  await recordDelegations([reply], task, kernel)
  return reply
}

export async function coworker_list(
  _args: Record<string, unknown> | undefined,
  kernel: TockKernelContext,
): Promise<CoworkerListResult> {
  const activeActors = kernel.actors ? await kernel.actors.list() : []
  const activeSet = new Set(activeActors.map((actor) => actor.actorId))
  const saved = normalizeCoworkersState(kernel.state ? (await kernel.state.get()).value : null)
  const latestCount = new Map<string, number>()
  for (const item of saved.assignments) {
    latestCount.set(item.coworkerId, item.taskCount)
  }
  const coworkers: CoworkerListEntry[] = COWORKER_ROSTER.map((spec) => ({
    id: spec.id,
    actorId: spec.actorId,
    name: spec.name,
    role: spec.role,
    focus: spec.focus,
    status: activeSet.has(spec.actorId) ? "active" : "idle",
    taskCount: latestCount.get(spec.id) ?? 0,
  }))
  return {
    coworkers,
    activeCount: coworkers.filter((item) => item.status === "active").length,
  }
}

export async function runCoworkersLoop(
  input: Readonly<Record<string, unknown>> | undefined,
  kernel: TockKernelContext,
): Promise<{
  readonly text: string
  readonly coworkers: readonly CoworkerActorReply[]
  readonly synthesized: boolean
}> {
  const prompt = String(input?.text ?? input?.prompt ?? "").trim()
  const targets = selectCoworkersForPrompt(prompt)
  const replies = await Promise.all(targets.map((spec) => delegateToCoworker(spec, prompt, kernel)))
  await recordDelegations(replies, prompt, kernel)

  const report = formatDelegationReport(replies)
  let synthesizedText = ""
  let synthesized = false

  if (kernel.stream) {
    await kernel.stream.emitTextDelta(`${report}\n`)
  }

  if (kernel.llm) {
    try {
      const llmRes = await kernel.llm.stream({
        system: "Synthesize the delegated coworker actor reports into a crisp final answer.",
        messages: [
          {
            role: "user",
            content: `User request: ${prompt}\n\nCoworker reports:\n${report}`,
          },
        ],
      })
      synthesizedText = llmRes.text
      synthesized = synthesizedText.length > 0
    } catch {
      synthesizedText = ""
    }
  }

  const finalText = synthesized ? `${report}\n${synthesizedText}` : report
  if (kernel.stream) {
    await kernel.stream.emitDone({ actors: replies.map((reply) => reply.actorId), synthesized })
  }
  return { text: finalText, coworkers: replies, synthesized }
}
