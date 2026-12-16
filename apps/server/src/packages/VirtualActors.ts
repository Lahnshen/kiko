import type {
  ActorStatus,
  CallActorInput,
  CallActorResult,
  DestroyActorResult,
  InitActorInput,
  InitActorResult,
} from "../do/TockActorDO.js";
import { AdaptiveAlarmPolicy, ALARM_COALESCE_WINDOW_MS } from "../do/actor-sql.js";
import type { ActorDispatcher, ActorStub } from "./Actors.js";
import { PackageActorError } from "./errors.js";
import {
  createVirtualActorGovernor,
  encodeConfigJson,
  errorMessage,
  executeVirtualActorExport,
  loadVirtualActor,
  MIN_VIRTUAL_ALARM_DELAY_SECONDS,
  type MutableVirtualActorState,
  type PendingAlarmSchedule,
  type SandboxActionOutcome,
  type VirtualActorKvEntry,
  writeVirtualActorRow,
} from "./virtual-actors-sandbox.js";

export {
  MAX_KV_KEYS,
  MAX_STATE_BYTES,
  MAX_VIRTUAL_ALARMS_PER_ACTOR,
  MAX_VIRTUAL_LOG_ENTRIES,
  MIN_VIRTUAL_ALARM_DELAY_SECONDS,
} from "./virtual-actors-sandbox.js";

export interface VirtualActorAlarmRunResult {
  readonly alarmId: string;
  readonly ok: boolean;
  readonly fired: boolean;
  readonly value?: unknown;
  readonly error?: string;
  readonly remaining: number;
}

export interface CreateVirtualActorDispatcherDeps {
  readonly sql: SqlStorage;
  /**
   * Hooks TockDO's existing scheduler. The third argument is
   * `{ alarmId, payload }` so the scheduler can later call
   * `runVirtualActorAlarm(actorKey, alarmId)`.
   */
  readonly scheduleAlarm?: (
    actorKey: string,
    delaySeconds: number,
    payload: unknown,
  ) => Promise<void> | void;
  readonly minAlarmDelaySeconds?: number;
}

export interface VirtualActorDispatcher extends ActorDispatcher {
  readonly runVirtualActorAlarm: (
    actorKey: string,
    alarmId: string,
  ) => Promise<VirtualActorAlarmRunResult>;
}


const alarmNameOfPayload = (payload: unknown): string | null => {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const raw = record.name ?? record.alarmName;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
};

const canonicalAlarmPayload = (payload: unknown): string => {
  try {
    return JSON.stringify(payload ?? null) ?? "null";
  } catch {
    return String(payload);
  }
};

const alarmsShouldCoalesce = (
  existing: { readonly dueAt: number; readonly payload: unknown },
  candidate: { readonly dueAt: number; readonly payload: unknown },
): boolean => {
  if (Math.abs(existing.dueAt - candidate.dueAt) > ALARM_COALESCE_WINDOW_MS) return false;
  const existingName = alarmNameOfPayload(existing.payload);
  const candidateName = alarmNameOfPayload(candidate.payload);
  if (existingName !== null && candidateName !== null) return existingName === candidateName;
  return canonicalAlarmPayload(existing.payload) === canonicalAlarmPayload(candidate.payload);
};

function createActorLock(): <T>(actorKey: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>();
  return async <T>(actorKey: string, fn: () => Promise<T>): Promise<T> => {
    const previous = tails.get(actorKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(
      () => gate,
      () => gate,
    );
    tails.set(actorKey, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(actorKey) === chained) tails.delete(actorKey);
    }
  };
}

export function createVirtualActorDispatcher(
  deps: CreateVirtualActorDispatcherDeps,
): VirtualActorDispatcher {
  const { sql, scheduleAlarm } = deps;
  const configuredMinDelay = deps.minAlarmDelaySeconds;
  const minAlarmDelaySeconds =
    typeof configuredMinDelay === "number" && Number.isFinite(configuredMinDelay)
      ? Math.max(0, configuredMinDelay)
      : MIN_VIRTUAL_ALARM_DELAY_SECONDS;
  const withActorLock = createActorLock();
  const alarmPolicy = new AdaptiveAlarmPolicy();
  const governor = createVirtualActorGovernor();

  const applyPendingAlarmPolicy = (
    actorKey: string,
    state: MutableVirtualActorState,
    pending: readonly PendingAlarmSchedule[],
  ): PendingAlarmSchedule[] => {
    if (pending.length === 0) return [];
    const now = Date.now();
    const pendingById = new Map(pending.map((alarm) => [alarm.alarmId, alarm]));
    const kept: MutableVirtualActorState["alarms"] = [];
    const dropped = new Set<string>();
    for (const alarm of state.alarms) {
      const duplicateIndex = kept.findIndex((existing) => alarmsShouldCoalesce(existing, alarm));
      if (duplicateIndex < 0) {
        kept.push(alarm);
        continue;
      }
      const existing = kept[duplicateIndex]!;
      const existingPending = pendingById.has(existing.id);
      const currentPending = pendingById.has(alarm.id);
      const samePayload = canonicalAlarmPayload(existing.payload) === canonicalAlarmPayload(alarm.payload);
      if (samePayload || (existingPending && !currentPending)) {
        dropped.add(alarm.id);
      } else if (currentPending && !existingPending) {
        kept[duplicateIndex] = alarm;
        dropped.add(existing.id);
      } else {
        kept[duplicateIndex] = alarm;
        dropped.add(existing.id);
      }
    }
    state.alarms = kept;
    const floor = alarmPolicy.currentFloor(actorKey, now);
    const scheduled: PendingAlarmSchedule[] = [];
    for (const alarm of pending) {
      if (dropped.has(alarm.alarmId)) continue;
      const delaySeconds = Math.max(alarm.delaySeconds, floor);
      if (delaySeconds !== alarm.delaySeconds) {
        const index = state.alarms.findIndex((entry) => entry.id === alarm.alarmId);
        if (index >= 0) {
          const entry = state.alarms[index]!;
          state.alarms[index] = { ...entry, dueAt: now + Math.round(delaySeconds * 1_000) };
        }
      }
      scheduled.push(delaySeconds === alarm.delaySeconds ? alarm : { ...alarm, delaySeconds });
    }
    return scheduled;
  };

  const flushPendingAlarms = async (
    actorKey: string,
    pending: readonly PendingAlarmSchedule[],
  ): Promise<void> => {
    if (!scheduleAlarm || pending.length === 0) return;
    for (const alarm of pending) {
      await scheduleAlarm(actorKey, alarm.delaySeconds, {
        alarmId: alarm.alarmId,
        payload: alarm.payload,
      });
    }
  };

  const makeStub = (actorKey: string): ActorStub => {
    const initActor = async (input: InitActorInput): Promise<InitActorResult> => {
      if (!input.actorId.trim() || !input.packageId.trim() || !input.owner.trim()) {
        throw new PackageActorError({
          packageId: input.packageId,
          actorId: input.actorId,
          message: "actor_init_invalid_identity",
        });
      }

      return withActorLock(actorKey, async () => {
        const now = Date.now();
        const existing = loadVirtualActor(sql, actorKey);
        if (existing) {
          const nextConfigJson =
            input.config !== undefined ? encodeConfigJson(input.config) : existing.state.configJson;
          const nextState: MutableVirtualActorState = {
            ...existing.state,
            meta: {
              ...existing.state.meta,
              label: input.label,
              status: "active",
              updatedAt: now,
            },
            serverSource: input.serverSource,
            configJson: nextConfigJson,
          };
          try {
            writeVirtualActorRow(sql, actorKey, nextState, existing.version + 1);
          } catch (cause) {
            throw new PackageActorError({
              packageId: existing.state.meta.packageId,
              actorId: existing.state.meta.actorId,
              message: `actor_init_failed:${errorMessage(cause)}`,
            });
          }
          return {
            initialized: true,
            created: false,
            actorId: existing.state.meta.actorId,
            packageId: existing.state.meta.packageId,
            label: input.label,
            status: "active",
          };
        }

        let configJson: string;
        try {
          configJson = encodeConfigJson(input.config ?? {});
        } catch (cause) {
          throw new PackageActorError({
            packageId: input.packageId,
            actorId: input.actorId,
            message: `actor_on_init_failed:${errorMessage(cause)}`,
          });
        }
        const state: MutableVirtualActorState = {
          meta: {
            owner: input.owner,
            packageId: input.packageId,
            actorId: input.actorId,
            label: input.label,
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          serverSource: input.serverSource,
          configJson,
          kv: Object.create(null) as Record<string, VirtualActorKvEntry>,
          log: [],
          alarms: [],
          nextLogSeq: 1,
        };
        const pendingAlarms: PendingAlarmSchedule[] = [];
        let outcome: SandboxActionOutcome;
        try {
          outcome = await executeVirtualActorExport({
            state,
            source: input.serverSource,
            action: "onInit",
            payload: input.init ?? {},
            optional: true,
            passActorOnly: false,
            allowAlarmSchedule: true,
            minAlarmDelaySeconds,
            markDirty: () => undefined,
            pendingAlarms,
            governor,
          });
        } catch (cause) {
          throw new PackageActorError({
            packageId: input.packageId,
            actorId: input.actorId,
            message: `actor_on_init_failed:${errorMessage(cause)}`,
          });
        }
        state.meta = { ...state.meta, updatedAt: Date.now() };
        const scheduledAlarms = applyPendingAlarmPolicy(actorKey, state, pendingAlarms);
        try {
          writeVirtualActorRow(sql, actorKey, state, 1);
          await flushPendingAlarms(actorKey, scheduledAlarms);
        } catch (cause) {
          // Never leave a half-initialized virtual actor behind.
          try {
            sql.exec("DELETE FROM tock_virtual_actors WHERE actor_key = ?", actorKey);
          } catch {
            // Best-effort cleanup.
          }
          throw new PackageActorError({
            packageId: input.packageId,
            actorId: input.actorId,
            message: `actor_on_init_failed:${errorMessage(cause)}`,
          });
        }
        return {
          initialized: true,
          created: true,
          actorId: input.actorId,
          packageId: input.packageId,
          label: input.label,
          status: "active",
          ...(outcome.missing ? {} : { initResult: outcome.value }),
        };
      });
    };

    const callActor = async (input: CallActorInput): Promise<CallActorResult> => {
      if (!input.action.trim()) {
        throw new PackageActorError({
          packageId: "",
          actorId: "",
          message: "actor_action_required",
        });
      }
      return withActorLock(actorKey, async () => {
        const loaded = loadVirtualActor(sql, actorKey);
        if (!loaded) {
          throw new PackageActorError({
            packageId: "",
            actorId: "",
            message: "actor_not_initialized",
          });
        }
        const state = loaded.state;
        let dirty = false;
        const pendingAlarms: PendingAlarmSchedule[] = [];
        const source = input.serverSource ?? state.serverSource;
        if (source !== state.serverSource) {
          state.serverSource = source;
          dirty = true;
        }
        let outcome: SandboxActionOutcome;
        try {
          outcome = await executeVirtualActorExport({
            state,
            source,
            action: input.action,
            payload: input.args ?? {},
            optional: false,
            passActorOnly: false,
            allowAlarmSchedule: true,
            minAlarmDelaySeconds,
            markDirty: () => {
              dirty = true;
            },
            pendingAlarms,
            governor,
          });
        } catch (cause) {
          if (dirty) {
            state.meta = { ...state.meta, updatedAt: Date.now() };
            try {
              const scheduledAlarms = applyPendingAlarmPolicy(actorKey, state, pendingAlarms);
              writeVirtualActorRow(sql, actorKey, state, loaded.version + 1);
              await flushPendingAlarms(actorKey, scheduledAlarms);
            } catch {
              // Best-effort persistence; the original action error wins.
            }
          }
          throw new PackageActorError({
            packageId: state.meta.packageId,
            actorId: state.meta.actorId,
            message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
          });
        }
        if (dirty) {
          state.meta = { ...state.meta, updatedAt: Date.now() };
          const scheduledAlarms = applyPendingAlarmPolicy(actorKey, state, pendingAlarms);
          try {
            writeVirtualActorRow(sql, actorKey, state, loaded.version + 1);
          } catch (cause) {
            throw new PackageActorError({
              packageId: state.meta.packageId,
              actorId: state.meta.actorId,
              message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
            });
          }
          try {
            await flushPendingAlarms(actorKey, scheduledAlarms);
          } catch (cause) {
            throw new PackageActorError({
              packageId: state.meta.packageId,
              actorId: state.meta.actorId,
              message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
            });
          }
        }
        return { ok: true, value: outcome.value, logs: outcome.logs };
      });
    };

    const getStatus = async (): Promise<ActorStatus> => {
      return withActorLock(actorKey, async () => {
        const loaded = loadVirtualActor(sql, actorKey);
        if (!loaded) {
          return {
            initialized: false,
            actorId: null,
            packageId: null,
            label: null,
            status: "uninitialized",
            kvCount: 0,
            logCount: 0,
            alarmCount: 0,
            updatedAt: null,
          };
        }
        const { state } = loaded;
        return {
          initialized: true,
          actorId: state.meta.actorId,
          packageId: state.meta.packageId,
          label: state.meta.label,
          status: state.meta.status,
          kvCount: Object.keys(state.kv).length,
          logCount: state.log.length,
          alarmCount: state.alarms.length,
          updatedAt: state.meta.updatedAt,
        };
      });
    };

    const destroyActor = async (): Promise<DestroyActorResult> => {
      return withActorLock(actorKey, async () => {
        const loaded = loadVirtualActor(sql, actorKey);
        if (!loaded) {
          return { destroyed: true, hadState: false };
        }
        const state = loaded.state;
        const pendingAlarms: PendingAlarmSchedule[] = [];
        try {
          await executeVirtualActorExport({
            state,
            source: state.serverSource,
            action: "onDestroy",
            payload: {},
            optional: true,
            passActorOnly: true,
            allowAlarmSchedule: false,
            minAlarmDelaySeconds,
            markDirty: () => undefined,
            pendingAlarms,
            governor,
          });
        } catch {
          // `onDestroy` is best-effort, matching TockActorDO.
        }
        sql.exec("DELETE FROM tock_virtual_actors WHERE actor_key = ?", actorKey);
        return { destroyed: true, hadState: true };
      });
    };

    return { initActor, callActor, getStatus, destroyActor };
  };

  const runVirtualActorAlarm = async (
    actorKey: string,
    alarmId: string,
  ): Promise<VirtualActorAlarmRunResult> => {
    return withActorLock(actorKey, async () => {
      const loaded = loadVirtualActor(sql, actorKey);
      if (!loaded) {
        return { alarmId, ok: true, fired: false, remaining: 0 };
      }
      const state = loaded.state;
      const alarmIndex = state.alarms.findIndex((alarm) => alarm.id === alarmId);
      if (alarmIndex < 0) {
        return { alarmId, ok: true, fired: false, remaining: state.alarms.length };
      }
      const [alarm] = state.alarms.splice(alarmIndex, 1);
      alarmPolicy.record(actorKey);
      const pendingAlarms: PendingAlarmSchedule[] = [];
      let dirty = true;
      let outcome: SandboxActionOutcome | null = null;
      let actionError: unknown = null;
      try {
        outcome = await executeVirtualActorExport({
          state,
          source: state.serverSource,
          action: "onAlarm",
          payload: alarm?.payload ?? {},
          optional: true,
          passActorOnly: false,
          allowAlarmSchedule: true,
          minAlarmDelaySeconds,
          markDirty: () => {
            dirty = true;
          },
          pendingAlarms,
          governor,
        });
      } catch (cause) {
        actionError = cause;
      }
      const scheduledAlarms = applyPendingAlarmPolicy(actorKey, state, pendingAlarms);
      if (dirty) {
        state.meta = { ...state.meta, updatedAt: Date.now() };
        try {
          writeVirtualActorRow(sql, actorKey, state, loaded.version + 1);
        } catch (cause) {
          return {
            alarmId,
            ok: false,
            fired: true,
            error: errorMessage(cause),
            remaining: state.alarms.length,
          };
        }
      }
      try {
        await flushPendingAlarms(actorKey, scheduledAlarms);
      } catch (cause) {
        return {
          alarmId,
          ok: false,
          fired: true,
          error: errorMessage(cause),
          remaining: state.alarms.length,
        };
      }
      if (actionError !== null) {
        return {
          alarmId,
          ok: false,
          fired: true,
          error: errorMessage(actionError),
          remaining: state.alarms.length,
        };
      }
      return {
        alarmId,
        ok: true,
        fired: true,
        ...(outcome && !outcome.missing ? { value: outcome.value } : {}),
        remaining: state.alarms.length,
      };
    });
  };

  return {
    getStub: makeStub,
    runVirtualActorAlarm,
  };
}
