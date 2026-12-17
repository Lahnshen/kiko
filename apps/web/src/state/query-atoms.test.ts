// @vitest-environment happy-dom
import { RegistryContext } from "@effect/atom-react"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { PERSISTED_QUERY_PREFIX } from "~/lib/query-cache"
import {
  appRegistry,
  clearQueries,
  getQueryData,
  invalidateAllQueries,
  invalidateQueries,
  type MutationView,
  type QueryOptions,
  type QueryView,
  useBackendMutation,
  useBackendQuery,
} from "./query-atoms"

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  localStorage.clear()
})

async function mount<T>(use: () => T): Promise<{ readonly current: () => T; readonly rerender: (next: () => T) => Promise<void> }> {
  let latest: T | undefined
  let hook = use
  const Probe = () => {
    latest = hook()
    return null
  }
  const container = document.createElement("div")
  root = createRoot(container)
  const render = () => root!.render(createElement(RegistryContext.Provider, { value: appRegistry }, createElement(Probe)))
  await act(async () => render())
  return {
    current: () => latest as T,
    rerender: async (next) => {
      hook = next
      await act(async () => render())
    },
  }
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))

let keySeq = 0
const freshDomain = () => `test-domain-${++keySeq}`

const counter = <A>(answers: (call: number) => A) => {
  let calls = 0
  return {
    get calls() {
      return calls
    },
    queryFn: async () => answers(++calls),
  }
}

describe("useBackendQuery", () => {
  it("is loading until the loader answers, then shows its data", async () => {
    const domain = freshDomain()
    let resolve!: (value: string) => void
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: () => new Promise<string>((r) => (resolve = r)) }))
    expect(view.current()).toMatchObject({ data: undefined, isLoading: true, isPending: true, isFetching: true, isFetched: false, isError: false })
    await act(async () => resolve("answer"))
    await settle()
    expect(view.current()).toMatchObject({ data: "answer", isLoading: false, isPending: false, isFetching: false, isFetched: true, isError: false, error: null })
    expect(getQueryData([domain])).toBe("answer")
  })

  it("keeps distinct keys apart", async () => {
    const domain = freshDomain()
    const view = await mount(() => [
      useBackendQuery({ queryKey: [domain, "a"], queryFn: async () => "a" }),
      useBackendQuery({ queryKey: [domain, "b"], queryFn: async () => "b" }),
    ])
    await settle()
    expect(view.current().map((query) => query.data)).toEqual(["a", "b"])
    expect(getQueryData([domain, "a"])).toBe("a")
    expect(getQueryData([domain, "b"])).toBe("b")
  })

  it("reports a failed load with its message", async () => {
    const domain = freshDomain()
    const view = await mount(() =>
      useBackendQuery<string>({
        queryKey: [domain],
        queryFn: async () => {
          throw new Error("backend said no")
        },
      }),
    )
    await settle()
    const query = view.current()
    expect(query).toMatchObject({ data: undefined, isError: true, isLoading: false, isPending: false, isFetched: true })
    expect(query.error?.message).toBe("backend said no")
    expect(getQueryData([domain])).toBeUndefined()
  })

  it("does not load while disabled", async () => {
    const domain = freshDomain()
    const loader = counter(() => "never")
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: loader.queryFn, enabled: false }))
    await settle()
    expect(loader.calls).toBe(0)
    expect(view.current()).toMatchObject({ data: undefined, isLoading: false, isFetching: false, isPending: true, isFetched: false })
  })

  it("refetches on demand", async () => {
    const domain = freshDomain()
    const loader = counter((call) => `answer ${call}`)
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: loader.queryFn }))
    await settle()
    expect(view.current().data).toBe("answer 1")
    await act(async () => view.current().refetch())
    await settle()
    expect(view.current().data).toBe("answer 2")
  })

  it("keeps cached data when a background refetch fails transiently", async () => {
    const domain = freshDomain()
    let calls = 0
    const view = await mount(() =>
      useBackendQuery<string>({
        queryKey: [domain],
        queryFn: async () => {
          calls += 1
          if (calls === 1) return "steady data"
          throw new Error("transient reconnect error")
        },
      }),
    )
    await settle()
    expect(view.current()).toMatchObject({ data: "steady data", isError: false })
    await act(async () => view.current().refetch())
    await settle()
    expect(view.current()).toMatchObject({ data: "steady data", isError: false })
  })

  it("keeps the previous key's data as a placeholder while the next key loads, when asked", async () => {
    const domain = freshDomain()
    const pending = new Map<string, (value: string) => void>()
    const options = (query: string, keepPrevious: boolean): QueryOptions<string> => ({
      queryKey: [domain, query, keepPrevious],
      queryFn: () => (query === "first" ? Promise.resolve(`${query} results`) : new Promise<string>((r) => pending.set(query, r))),
      keepPrevious,
    })
    const view = await mount(() => useBackendQuery(options("first", true)))
    await settle()
    await view.rerender(() => useBackendQuery(options("second", true)))
    expect(view.current()).toMatchObject({ data: "first results", isPlaceholderData: true })
    await act(async () => pending.get("second")!("second results"))
    await settle()
    expect(view.current()).toMatchObject({ data: "second results", isPlaceholderData: false })
    await view.rerender(() => useBackendQuery(options("third", false)))
    expect(view.current()).toMatchObject({ data: undefined, isPlaceholderData: false })
  })
})

describe("invalidation", () => {
  it("refetches mounted queries in the invalidated domain only", async () => {
    const changed = freshDomain()
    const untouched = freshDomain()
    const a = counter((call) => call)
    const b = counter((call) => call)
    const view = await mount(() => [
      useBackendQuery({ queryKey: [changed, "list"], queryFn: a.queryFn }),
      useBackendQuery({ queryKey: [untouched], queryFn: b.queryFn }),
    ])
    await settle()
    await act(async () => invalidateQueries([changed]))
    await settle()
    expect(view.current().map((query) => query.data)).toEqual([2, 1])
    await act(async () => invalidateQueries([changed], [untouched]))
    await settle()
    expect(view.current().map((query) => query.data)).toEqual([3, 2])
  })

  it("refetches every mounted query on invalidateAllQueries", async () => {
    const a = counter((call) => call)
    const b = counter((call) => call)
    const [first, second] = [freshDomain(), freshDomain()]
    const view = await mount(() => [
      useBackendQuery({ queryKey: [first], queryFn: a.queryFn }),
      useBackendQuery({ queryKey: [second], queryFn: b.queryFn }),
    ])
    await settle()
    await act(async () => invalidateAllQueries())
    await settle()
    expect(view.current().map((query) => query.data)).toEqual([2, 2])
  })
})

describe("persisted queries", () => {
  it("start from the stored answer and store each new one", async () => {
    const domain = freshDomain()
    const id = JSON.stringify([domain])
    localStorage.setItem(PERSISTED_QUERY_PREFIX + id, JSON.stringify({ models: ["cached"] }))
    let resolve!: (value: { models: string[] }) => void
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: () => new Promise((r) => (resolve = r)), persist: true }))
    expect(view.current().data).toEqual({ models: ["cached"] })
    await act(async () => resolve({ models: ["fresh"] }))
    await settle()
    expect(view.current().data).toEqual({ models: ["fresh"] })
    expect(JSON.parse(localStorage.getItem(PERSISTED_QUERY_PREFIX + id)!)).toMatchObject({ v: 1, value: { models: ["fresh"] } })
  })

  it("drops an expired stored answer and starts loading instead", async () => {
    const domain = freshDomain()
    const id = JSON.stringify([domain])
    localStorage.setItem(
      PERSISTED_QUERY_PREFIX + id,
      JSON.stringify({ v: 1, at: Date.now() - 8 * 24 * 60 * 60 * 1000, value: { models: ["ancient"] } }),
    )
    let resolve!: (value: { models: string[] }) => void
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: () => new Promise((r) => (resolve = r)), persist: true }))
    expect(view.current().data).toBeUndefined()
    expect(localStorage.getItem(PERSISTED_QUERY_PREFIX + id)).toBeNull()
    await act(async () => resolve({ models: ["fresh"] }))
    await settle()
    expect(view.current().data).toEqual({ models: ["fresh"] })
  })

  it("keeps a fresh stored answer with its timestamp", async () => {
    const domain = freshDomain()
    const id = JSON.stringify([domain])
    const at = Date.now() - 60_000
    localStorage.setItem(PERSISTED_QUERY_PREFIX + id, JSON.stringify({ v: 1, at, value: { models: ["recent"] } }))
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: () => new Promise(() => undefined), persist: true }))
    expect(view.current().data).toEqual({ models: ["recent"] })
  })

  it("are not stored unless asked", async () => {
    const domain = freshDomain()
    await mount(() => useBackendQuery({ queryKey: [domain], queryFn: async () => "answer" }))
    await settle()
    expect(localStorage.getItem(PERSISTED_QUERY_PREFIX + JSON.stringify([domain]))).toBeNull()
  })

  it("are forgotten and refetched by clearQueries", async () => {
    const domain = freshDomain()
    const loader = counter((call) => call)
    const view = await mount(() => useBackendQuery({ queryKey: [domain], queryFn: loader.queryFn, persist: true }))
    await settle()
    const unmounted = PERSISTED_QUERY_PREFIX + JSON.stringify([freshDomain()])
    localStorage.setItem(unmounted, "1")
    localStorage.setItem("unrelated", "kept")
    await act(async () => clearQueries())
    await settle()
    expect(localStorage.getItem(unmounted)).toBeNull()
    expect(localStorage.getItem("unrelated")).toBe("kept")
    expect(view.current().data).toBe(2)
    expect(JSON.parse(localStorage.getItem(PERSISTED_QUERY_PREFIX + JSON.stringify([domain]))!).value).toBe(2)
  })
})

describe("bounded query tracking", () => {
  it("prunes the oldest query keys beyond the LRU cap", async () => {
    const oldest = freshDomain()
    const others = Array.from({ length: 260 }, () => freshDomain())
    let oldestCalls = 0
    const view = await mount(() => {
      const first = useBackendQuery({
        queryKey: [oldest],
        queryFn: async () => `answer-${++oldestCalls}`,
        persist: true,
      })
      const rest = others.map((domain) =>
        useBackendQuery({ queryKey: [domain], queryFn: async () => "ok", persist: true }),
      )
      return { first, rest }
    })
    await settle()
    await settle()
    expect(view.current().first.data).toBe("answer-1")
    const oldestId = PERSISTED_QUERY_PREFIX + JSON.stringify([oldest])
    expect(localStorage.getItem(oldestId)).toBeNull()
    const newestId = PERSISTED_QUERY_PREFIX + JSON.stringify([others[others.length - 1]])
    expect(JSON.parse(localStorage.getItem(newestId)!).value).toBe("ok")
    const persistedCount = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
      .filter((key) => key?.startsWith(PERSISTED_QUERY_PREFIX)).length
    expect(persistedCount).toBe(256)
    await act(async () => invalidateQueries([oldest]))
    await settle()
    expect(oldestCalls).toBe(1)
    expect(localStorage.getItem(oldestId)).toBeNull()
  })
})

describe("useBackendMutation", () => {
  it("tracks a write from pending to its answer", async () => {
    const calls: string[] = []
    let resolve!: (value: number) => void
    const view = await mount(() =>
      useBackendMutation<string, number>({
        mutationFn: () => new Promise((r) => (resolve = r)),
        onSuccess: (data, variables) => calls.push(`success ${variables} ${data}`),
        onSettled: () => calls.push("settled"),
      }),
    )
    let answer: Promise<number> | undefined
    await act(async () => {
      answer = view.current().mutateAsync("rename")
    })
    expect(view.current().isPending).toBe(true)
    await act(async () => resolve(7))
    await expect(answer).resolves.toBe(7)
    expect(view.current()).toMatchObject({ isPending: false, data: 7, error: null })
    expect(calls).toEqual(["success rename 7", "settled"])
    await act(async () => view.current().reset())
    expect(view.current()).toMatchObject({ isPending: false, data: undefined, error: null })
  })

  it("keeps a failure as an Error and passes it to the callbacks", async () => {
    const calls: string[] = []
    const view = await mount(() =>
      useBackendMutation<string, number>({
        mutationFn: async () => {
          throw "refused"
        },
        onError: (error, variables) => calls.push(`error ${variables} ${error.message}`),
      }),
    )
    let failure: unknown
    await act(async () => {
      await view.current().mutateAsync("delete").catch((error: unknown) => (failure = error))
    })
    expect(failure).toBeInstanceOf(Error)
    expect(view.current().error?.message).toBe("refused")
    expect(view.current().isPending).toBe(false)
    expect(calls).toEqual(["error delete refused"])
  })

  it("an aborted write stops its call and ends pending without an error", async () => {
    const calls: string[] = []
    const view = await mount(() =>
      useBackendMutation<string, number>({
        mutationFn: (_name, signal) =>
          new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
        onError: (error) => calls.push(`error ${error.message}`),
        onSettled: () => calls.push("settled"),
      }),
    )
    const controller = new AbortController()
    let answer: Promise<number> | undefined
    await act(async () => {
      answer = view.current().mutateAsync("status", { signal: controller.signal })
    })
    expect(view.current().isPending).toBe(true)
    const failure = answer?.catch((error: unknown) => error)
    await act(async () => controller.abort())
    expect(await failure).toBe(controller.signal.reason)
    expect(view.current()).toMatchObject({ isPending: false, error: null })
    expect(calls).toEqual(["settled"])
  })

  it("mutate reports through per-call callbacks", async () => {
    const calls: string[] = []
    let fail = false
    const view = await mount(() =>
      useBackendMutation<string, string>({
        mutationFn: async (name) => {
          if (fail) throw new Error("no")
          return name.toUpperCase()
        },
      }),
    )
    const callbacks = (label: string): Parameters<MutationView<string, string>["mutate"]>[1] => ({
      onSuccess: (data) => calls.push(`${label} ok ${data}`),
      onError: (error) => calls.push(`${label} failed ${error.message}`),
      onSettled: () => calls.push(`${label} settled`),
    })
    await act(async () => view.current().mutate("a", callbacks("first")))
    await settle()
    fail = true
    await act(async () => view.current().mutate("b", callbacks("second")))
    await settle()
    expect(calls).toEqual(["first ok A", "first settled", "second failed no", "second settled"])
  })
})

export type { QueryView }
