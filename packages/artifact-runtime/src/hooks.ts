import type { ArtifactDbQueryOptions, ArtifactRecordItem, ArtifactStateScope } from "@kiko/protocol/artifacts"
import { useCallback, useEffect, useRef, useState } from "preact/hooks"
import {
  defaultBridge,
  type ArtifactBridgeClient,
  type DbMutationResponse,
  type DomainChangePayload,
} from "./bridge-client.js"

/**
 * Reactive persistent artifact state hook.
 * Hydrates synchronously from `initialState` (zero flicker), stays live-synced across tabs,
 * and handles optimistic updates + conflict resync automatically.
 */
export function useArtifactState<T = unknown>(
  scope: ArtifactStateScope = "personal",
  fallback?: T,
  bridge: ArtifactBridgeClient = defaultBridge,
) {
  const initial = bridge.state.peek(scope)
  const [value, setLocalValue] = useState<T>(() =>
    initial && initial.value !== null && initial.value !== undefined ? (initial.value as T) : (fallback as T),
  )
  const [version, setVersion] = useState<number>(() => initial?.version ?? 0)
  const [loading, setLoading] = useState<boolean>(() => !initial)
  const [saving, setSaving] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const versionRef = useRef(version)
  versionRef.current = version

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await bridge.state.get(scope)
      versionRef.current = res.version
      setVersion(res.version)
      if (res.value !== null && res.value !== undefined) {
        setLocalValue(res.value as T)
      }
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      return null
    } finally {
      setLoading(false)
    }
  }, [bridge, scope])

  useEffect(() => {
    const unsub = bridge.state.subscribe(scope, (update) => {
      if (update.version >= versionRef.current) {
        versionRef.current = update.version
        setVersion(update.version)
        if (update.value !== null && update.value !== undefined) {
          setLocalValue(update.value as T)
        }
        setLoading(false)
      }
    })
    if (!bridge.state.peek(scope)) {
      void refresh()
    }
    return unsub
  }, [bridge, scope, refresh])

  const setValue = useCallback(
    async (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(value) : next
      setLocalValue(resolved)
      setSaving(true)
      setError(null)
      try {
        const expected = versionRef.current > 0 ? versionRef.current : undefined
        const res = await bridge.state.patch(scope, resolved, expected)
        if (res.ok) {
          versionRef.current = res.version
          setVersion(res.version)
          setLocalValue(res.value as T)
        } else if (res.conflict) {
          versionRef.current = res.currentVersion
          setVersion(res.currentVersion)
          setLocalValue(res.currentValue as T)
          setError("State updated in another session; synced latest value.")
        }
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setError(msg)
        return { ok: false as const, error: msg }
      } finally {
        setSaving(false)
      }
    },
    [bridge, scope, value],
  )

  return { value, version, loading, saving, error, setValue, refresh } as const
}

/**
 * Reactive dataset slot hook.
 * Hydrates synchronously from `initialDatasets` and subscribes to live routine/webhook/agent pushes.
 */
export function useDataset<T = unknown>(
  slot: string,
  fallback?: T,
  bridge: ArtifactBridgeClient = defaultBridge,
) {
  const initial = bridge.data.peek(slot)
  const [snapshot, setSnapshot] = useState<T>(() =>
    initial && initial.snapshot !== undefined ? (initial.snapshot as T) : (fallback as T),
  )
  const [sequence, setSequence] = useState<number>(() => initial?.sequence ?? 0)
  const [updatedAt, setUpdatedAt] = useState<number>(() => initial?.updatedAt ?? 0)
  const [loading, setLoading] = useState<boolean>(() => !initial)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await bridge.data.read(slot)
      setSnapshot((res.snapshot !== undefined ? res.snapshot : fallback) as T)
      setSequence(res.sequence)
      setUpdatedAt(res.updatedAt)
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      return null
    } finally {
      setLoading(false)
    }
  }, [bridge, slot, fallback])

  useEffect(() => {
    const unsub = bridge.data.subscribe(slot, (payload) => {
      setSnapshot((payload.snapshot !== undefined ? payload.snapshot : fallback) as T)
      setSequence(payload.sequence)
      setUpdatedAt(payload.updatedAt)
      setLoading(false)
    })
    if (!bridge.data.peek(slot)) {
      void refresh()
    }
    return unsub
  }, [bridge, slot, fallback, refresh])

  return { data: snapshot, sequence, updatedAt, loading, error, refresh } as const
}

/**
 * Reactive SQLite collection hook backed by `bridge.db`.
 * Loads records, subscribes to live multi-tab `db_event` updates, and exposes `put`/`patch`/`remove`.
 */
export function useCollection<T = Record<string, unknown>>(
  collection: string,
  opts?: ArtifactDbQueryOptions,
  bridge: ArtifactBridgeClient = defaultBridge,
) {
  const optsKey = JSON.stringify(opts ?? null)
  const [items, setItems] = useState<readonly (ArtifactRecordItem & { readonly data: T })[]>([])
  const [total, setTotal] = useState<number>(0)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const parsedOpts = optsKey === "null" ? undefined : (JSON.parse(optsKey) as ArtifactDbQueryOptions)
      const res = await bridge.db.query(collection, parsedOpts)
      setItems(res.items as readonly (ArtifactRecordItem & { readonly data: T })[])
      setTotal(res.total)
      return res
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setError(msg)
      return null
    } finally {
      setLoading(false)
    }
  }, [bridge, collection, optsKey])

  useEffect(() => {
    void refresh()
    const unsub = bridge.db.subscribe(collection, (ev) => {
      // If query has a filter/prefix/offset, re-query to guarantee exact sort/filter fidelity.
      if (optsKey !== "null") {
        void refresh()
        return
      }
      setItems((prev) => {
        if (ev.op === "delete") {
          const next = prev.filter((item) => item.id !== ev.id)
          setTotal(next.length)
          return next
        }
        if (!ev.record) return prev
        const typed = ev.record as ArtifactRecordItem & { readonly data: T }
        const idx = prev.findIndex((item) => item.id === typed.id)
        if (idx >= 0) {
          const next = [...prev]
          next[idx] = typed
          return next
        }
        const next = [typed, ...prev]
        setTotal(next.length)
        return next
      })
    })
    return unsub
  }, [bridge, collection, optsKey, refresh])

  const put = useCallback(
    async (
      record: { readonly id?: string; readonly data: T; readonly sortKey?: string; readonly expectedVersion?: number },
    ): Promise<DbMutationResponse> => {
      const res = await bridge.db.put(collection, record)
      if (res.ok && optsKey === "null") {
        const typed = res.record as ArtifactRecordItem & { readonly data: T }
        setItems((prev) => {
          const idx = prev.findIndex((item) => item.id === typed.id)
          if (idx >= 0) {
            const next = [...prev]
            next[idx] = typed
            return next
          }
          const next = [typed, ...prev]
          setTotal(next.length)
          return next
        })
      } else if (res.ok) {
        void refresh()
      }
      return res
    },
    [bridge, collection, optsKey, refresh],
  )

  const patch = useCallback(
    async (
      id: string,
      patchObj: Partial<T> & Record<string, unknown>,
      patchOpts?: { readonly sortKey?: string; readonly expectedVersion?: number },
    ): Promise<DbMutationResponse> => {
      const res = await bridge.db.patch(collection, id, patchObj, patchOpts)
      if (res.ok && optsKey === "null") {
        const typed = res.record as ArtifactRecordItem & { readonly data: T }
        setItems((prev) => prev.map((item) => (item.id === typed.id ? typed : item)))
      } else if (res.ok) {
        void refresh()
      }
      return res
    },
    [bridge, collection, optsKey, refresh],
  )

  const remove = useCallback(
    async (id: string) => {
      const res = await bridge.db.delete(collection, id)
      if (res.ok) {
        setItems((prev) => {
          const next = prev.filter((item) => item.id !== id)
          setTotal(next.length)
          return next
        })
      }
      return res
    },
    [bridge, collection],
  )

  return { items, total, loading, error, refresh, put, patch, remove } as const
}

/**
 * Invokes an artifact's `server.js` action via `bridge.actions.invoke` with loading/error/data state.
 */
export function useAction<TResult = unknown, TArgs extends Record<string, unknown> = Record<string, unknown>>(
  name: string,
  bridge: ArtifactBridgeClient = defaultBridge,
) {
  const [data, setData] = useState<TResult | undefined>(undefined)
  const [loading, setLoading] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(
    async (args?: TArgs): Promise<TResult> => {
      setLoading(true)
      setError(null)
      try {
        const res = (await bridge.actions.invoke(name, args)) as TResult
        setData(res)
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setError(msg)
        throw err
      } finally {
        setLoading(false)
      }
    },
    [bridge, name],
  )

  const reset = useCallback(() => {
    setData(undefined)
    setError(null)
  }, [])

  return { run, data, loading, error, reset } as const
}

/**
 * Subscribes to live Tock backend domain-change events (e.g. "mcp", "tasks", "files", "schedules", "*").
 */
export function useDomainEvent(
  domains: string | readonly string[],
  handler: (event: DomainChangePayload) => void,
  bridge: ArtifactBridgeClient = defaultBridge,
): void {
  const handlerRef = useRef(handler)
  handlerRef.current = handler
  const key: string = Array.isArray(domains) ? domains.join(",") : String(domains)

  useEffect(() => {
    const parsed = key.includes(",") ? key.split(",") : key
    return bridge.onDomainChange(parsed, (ev) => handlerRef.current(ev))
  }, [bridge, key])
}
