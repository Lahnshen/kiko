import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as AsyncResult from "effect/reactivity/AsyncResult"
import * as Atom from "effect/reactivity/Atom"
import * as AtomRegistry from "effect/reactivity/AtomRegistry"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as Schema from "effect/Schema"
import { createContext, useCallback, useRef, useState } from "react"
import { clearPersistedQueries, PERSISTED_QUERY_PREFIX } from "~/lib/query-cache"
import { storedJson } from "../lib/web-storage"

/**
 * Backend reads as atoms (Phase 3, replacing TanStack Query). Each query key gets one runtime atom that loads with
 * the latest loader and refreshes when its domain key (the first element) is invalidated through Reactivity, which is
 * how LiveSync turns `domain.changed` pushes into refetches. Persisted queries start from their last answer (B6).
 */

/** The app's one atom registry; main provides it to React, and LiveSync invalidates through it. */
export const appRegistry = AtomRegistry.make()

export type QueryKey = readonly unknown[]

const IDLE_TTL = "10 minutes"
const MAX_TRACKED_QUERIES = 256

const reactivityAtom = Atom.make(Reactivity.make)

const loaders = new Map<string, () => Promise<unknown>>()
const domains = new Set<string>()
const persisted = new Set<string>()
const owners = new Map<string, symbol>()
const keyId = (key: QueryKey) => JSON.stringify(key)

function touchMap<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_TRACKED_QUERIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function touchSet(set: Set<string>, value: string): void {
  set.delete(value)
  set.add(value)
  while (set.size > MAX_TRACKED_QUERIES) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function releaseQuery(id: string, owner: symbol): void {
  if (owners.get(id) !== owner) return
  owners.delete(id)
  loaders.delete(id)
  persisted.delete(id)
}

function reactivityService(): Reactivity.Reactivity | undefined {
  const result = appRegistry.get(reactivityAtom)
  return AsyncResult.isSuccess(result) ? result.value : undefined
}

/** Answers older than this are dropped at boot instead of being painted as current. */
const PERSISTED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const PersistedEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  at: Schema.Number,
  value: Schema.Unknown,
})
const decodeEnvelope = Schema.decodeUnknownOption(PersistedEnvelope)
const persistedAnswer = (id: string) => storedJson(PERSISTED_QUERY_PREFIX + id, Schema.Unknown, undefined)

const readPersisted = (id: string): unknown => {
  const raw = persistedAnswer(id).read()
  if (raw === undefined) return undefined
  const envelope = decodeEnvelope(raw)
  if (Option.isNone(envelope)) {
    // Bare value written before answers carried their timestamp.
    return raw
  }
  if (Date.now() - envelope.value.at > PERSISTED_MAX_AGE_MS) {
    persistedAnswer(id).remove()
    return undefined
  }
  return envelope.value.value
}

const writePersisted = (id: string, value: unknown) =>
  persistedAnswer(id).write({ v: 1, at: Date.now(), value })

/** A backend read that failed; `message` is what the UI shows. */
class QueryError extends Schema.TaggedError<QueryError, { readonly brand: unique symbol }>()("QueryError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const queryAtom = Atom.family((id: string) => {
  const domain = String((JSON.parse(id) as QueryKey)[0])
  touchSet(domains, domain)
  const initial = persisted.has(id) ? readPersisted(id) : undefined
  const load = Effect.tryPromise({
    try: () => loaders.get(id)!(),
    catch: (cause) => new QueryError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  }).pipe(Effect.tap((value) => (persisted.has(id) ? Effect.sync(() => writePersisted(id, value)) : Effect.void)))
  const base = Atom.make(load, initial === undefined ? undefined : { initialValue: initial })
  const owner = Symbol()
  touchMap(owners, id, owner)
  const atom = Atom.transform(
    base,
    (get) => {
      const reactivity = get(reactivityAtom)
      if (AsyncResult.isSuccess(reactivity)) {
        get.addFinalizer(reactivity.value.registerUnsafe([domain], () => get.refresh(base)))
      }
      get.addFinalizer(() => releaseQuery(id, owner))
      get.subscribe(base, (value) => get.setSelf(value))
      return get.once(base)
    },
    { initialValueTarget: base },
  )
  return atom.pipe(Atom.setIdleTTL(IDLE_TTL))
})

const idleAtom = Atom.make(AsyncResult.initial<unknown, QueryError>())

/** Refetches every mounted query whose domain (its key's first element) is one of `keys`. */
export function invalidateQueries(...keys: ReadonlyArray<QueryKey>): void {
  reactivityService()?.invalidateUnsafe(keys.map((key) => String(key[0])))
}

/** Refetches every mounted query (a new socket session may have missed pushes). */
export const invalidateAllQueries = (): void => invalidateQueries(...[...domains].map((domain) => [domain]))

/** Forgets cached and persisted answers (sign-out, disconnect) and refetches what is mounted. */
export function clearQueries(): void {
  clearPersistedQueries()
  invalidateAllQueries()
}

/** True under main's provider; SSR tests and previews render without backend queries. */
export const BackendQueriesContext = createContext(false)

/** The cached answer of a query, if it has one. */
export function getQueryData<A>(key: QueryKey): A | undefined {
  const result = appRegistry.get(queryAtom(keyId(key)))
  return AsyncResult.isSuccess(result) ? (result.value as A) : undefined
}

export interface QueryView<A> {
  readonly data: A | undefined
  readonly error: QueryError | null
  readonly isLoading: boolean
  /** No data yet, whether or not a fetch is running (TanStack's status "pending"). */
  readonly isPending: boolean
  readonly isFetching: boolean
  readonly isFetched: boolean
  readonly isError: boolean
  readonly isPlaceholderData: boolean
  readonly refetch: () => void
}

export interface QueryOptions<A> {
  readonly queryKey: QueryKey
  readonly queryFn: () => Promise<A>
  readonly enabled?: boolean
  /** Keep showing the previous key's data while a new key loads (search boxes). */
  readonly keepPrevious?: boolean
  /** Start from the last answer stored in localStorage, then revalidate (B6). */
  readonly persist?: boolean
}

export function useBackendQuery<A>(options: QueryOptions<A>): QueryView<A> {
  const enabled = options.enabled ?? true
  const id = keyId(options.queryKey)
  touchMap(loaders, id, options.queryFn)
  if (options.persist) touchSet(persisted, id)
  const atom = enabled ? queryAtom(id) : idleAtom
  const result = useAtomValue(atom) as AsyncResult.AsyncResult<A, QueryError>
  const refresh = useAtomRefresh(atom)
  const previous = useRef<A | undefined>(undefined)
  const value = Option.getOrUndefined(AsyncResult.value(result))
  if (value !== undefined) previous.current = value
  const placeholder = value === undefined && options.keepPrevious === true && previous.current !== undefined
  const failure = AsyncResult.isFailure(result) ? AsyncResult.error(result) : undefined
  return {
    data: placeholder ? previous.current : value,
    error: failure?._tag === "Some" ? failure.value : null,
    isLoading: enabled && value === undefined && !AsyncResult.isFailure(result),
    isPending: value === undefined && !AsyncResult.isFailure(result),
    isFetching: enabled && (AsyncResult.isInitial(result) || result.waiting),
    isFetched: AsyncResult.isSuccess(result) || AsyncResult.isFailure(result),
    isError: AsyncResult.isFailure(result) && value === undefined,
    isPlaceholderData: placeholder,
    refetch: refresh,
  }
}

export interface MutationView<V, R> {
  readonly mutate: (variables: V, callbacks?: MutationCallbacks<V, R>) => void
  readonly mutateAsync: (variables: V, options?: { readonly signal?: AbortSignal }) => Promise<R>
  readonly isPending: boolean
  readonly error: Error | null
  readonly data: R | undefined
  readonly reset: () => void
}

export interface MutationCallbacks<V, R> {
  readonly onSuccess?: (data: R, variables: V) => void
  readonly onError?: (error: Error, variables: V) => void
  readonly onSettled?: () => void
}

export interface MutationOptions<V, R> extends MutationCallbacks<V, R> {
  readonly mutationFn: (variables: V, signal?: AbortSignal) => Promise<R>
}

/** A backend write: tracks its own pending state and error; `onSuccess` invalidates what it changed. */
export function useBackendMutation<V, R>(options: MutationOptions<V, R>): MutationView<V, R> {
  const [state, setState] = useState<{ readonly pending: number; readonly error: Error | null; readonly data: R | undefined }>({
    pending: 0,
    error: null,
    data: undefined,
  })
  const latest = useRef(options)
  latest.current = options
  const mutateAsync = useCallback(async (variables: V, options?: { readonly signal?: AbortSignal }): Promise<R> => {
    const signal = options?.signal
    setState((prev) => ({ ...prev, pending: prev.pending + 1, error: null }))
    try {
      const data = await latest.current.mutationFn(variables, signal)
      setState((prev) => ({ pending: prev.pending - 1, error: null, data }))
      latest.current.onSuccess?.(data, variables)
      return data
    } catch (cause) {
      if (signal?.aborted) {
        setState((prev) => ({ ...prev, pending: prev.pending - 1 }))
        throw signal.reason
      }
      const error = cause instanceof Error ? cause : new Error(String(cause))
      setState((prev) => ({ ...prev, pending: prev.pending - 1, error }))
      latest.current.onError?.(error, variables)
      throw error
    } finally {
      latest.current.onSettled?.()
    }
  }, [])
  const mutate = useCallback(
    (variables: V, callbacks?: MutationCallbacks<V, R>) => {
      mutateAsync(variables).then(
        (data) => callbacks?.onSuccess?.(data, variables),
        (error: Error) => callbacks?.onError?.(error, variables),
      ).finally(() => callbacks?.onSettled?.())
    },
    [mutateAsync],
  )
  return {
    mutate,
    mutateAsync,
    isPending: state.pending > 0,
    error: state.error,
    data: state.data,
    reset: () => setState({ pending: 0, error: null, data: undefined }),
  }
}
