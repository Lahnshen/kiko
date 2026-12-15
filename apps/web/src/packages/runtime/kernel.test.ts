// @vitest-environment happy-dom
import type {
  PackageId,
  PackageManifest,
  ResolvedPackageEntry,
  ResolvedProfile,
} from "@kiko/protocol/packages"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as AuthSession from "~/backend/AuthSession"
import * as BackendConfig from "~/backend/BackendConfig"
import { BackendSync } from "~/backend/BackendSync"
import * as calls from "~/backend/calls"
import { ConnectionSupervisor, layer as supervisorLayer } from "~/backend/ConnectionSupervisor"
import { liveSyncHub, subscribeAppEvent } from "~/lib/live-sync"
import { useAppStore } from "~/state/app-store"
import { FakeBackend, FakeWebSocket, useBackend } from "~/testing/fake-backend"
import { AdditiveSlot, ExclusiveSlot, registerSandboxedSlotRenderer } from "../SlotOutlet"
import { getPackageSlotSnapshot, resetPackageSlots } from "../slot-store"
import { clearUiModuleCache, rewritePackageImports } from "./loader"
import { PackageKernel } from "./PackageKernel"
import {
  PACKAGE_BOOT_CRASH_WINDOW_MS,
  PACKAGE_BOOT_MARKER_KEY,
  beginPackageStage2Boot,
  didPreviousBootCrash,
  isSafeModeUrl,
  settlePackageStage2Boot,
} from "./safe-mode"
import { clearSdkRegistry, createPackageSdk, getPackageSdk } from "./sdk-host"
import { clearSkinCache, syncPackageSkins, unmountAllSkins } from "./skins"

function makeResolvedEntry(input: {
  readonly id: PackageId
  readonly version?: string
  readonly kind?: ResolvedPackageEntry["kind"]
  readonly trust?: PackageManifest["tock"]["trust"]
  readonly order?: number
  readonly enabled?: boolean
  readonly degraded?: boolean
  readonly entries?: PackageManifest["tock"]["entries"]
  readonly slots?: PackageManifest["tock"]["slots"]
  readonly config?: Record<string, unknown>
  readonly connect?: readonly string[]
}): ResolvedPackageEntry {
  const version = input.version ?? "1.0.0"
  const kind = input.kind ?? "package"
  return {
    id: input.id,
    kind,
    version,
    enabled: input.enabled ?? true,
    degraded: input.degraded ?? false,
    order: input.order ?? 10,
    config: input.config ?? {},
    manifest: {
      name: input.id,
      version,
      tock: {
        apiVersion: "^1.0.0",
        kind,
        ...(input.trust ? { trust: input.trust } : {}),
        ...(input.entries ? { entries: input.entries } : {}),
        ...(input.slots ? { slots: input.slots } : {}),
      },
    },
    grantedPermissions: input.connect ? { connect: [...input.connect] } : {},
  }
}

function makeProfile(
  packages: readonly ResolvedPackageEntry[],
  opts?: {
    readonly epoch?: number
    readonly scope?: ResolvedProfile["scope"]
    readonly exclusiveSlots?: Record<string, PackageId>
  },
): ResolvedProfile {
  return {
    scope: opts?.scope ?? "global",
    epoch: opts?.epoch ?? 1,
    packages: [...packages],
    exclusiveSlots: opts?.exclusiveSlots ?? {},
    disabledIds: [],
  }
}

const flush = async (ticks = 6): Promise<void> => {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

const waitForCondition = async (check: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
  }
}

let root: Root | undefined
const getHost = (): HTMLDivElement => {
  let el = document.body.querySelector("#kernel-test-root") as HTMLDivElement | null
  if (!el) {
    el = document.createElement("div")
    el.id = "kernel-test-root"
    document.body.appendChild(el)
  }
  return el
}

const renderNode = async (element: ReturnType<typeof createElement>): Promise<HTMLDivElement> => {
  root ??= createRoot(getHost())
  await act(async () => root!.render(element))
  return getHost()
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  sessionStorage.clear()
  unmountAllSkins()
  clearSkinCache()
  clearUiModuleCache()
  clearSdkRegistry()
  resetPackageSlots()
  registerSandboxedSlotRenderer(null)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  document.body.innerHTML = ""
  window.history.replaceState(null, "", "/")
  sessionStorage.clear()
  unmountAllSkins()
  clearSkinCache()
  clearUiModuleCache()
  clearSdkRegistry()
  resetPackageSlots()
  registerSandboxedSlotRenderer(null)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function connectSupervisorWsUrl(): Promise<string> {
  const backend = useBackend(new FakeBackend())
  vi.stubGlobal("WebSocket", FakeWebSocket)
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")

  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.sync(() => {
        const answer = backend.http(url, {})
        if (answer === "network") throw new Error("offline")
        return HttpClientResponse.fromWeb(request, answer)
      }),
    ),
  )
  const syncLayer = Layer.effect(
    BackendSync,
    Effect.gen(function* () {
      return BackendSync.of({
        syncing: yield* SubscriptionRef.make(false),
        latestWebBuildId: yield* SubscriptionRef.make(Option.none<string>()),
        refresh: Effect.succeedNone,
      })
    }),
  )

  return Effect.runPromise(
    Effect.gen(function* () {
      const supervisor = yield* ConnectionSupervisor
      yield* SubscriptionRef.changes(supervisor.phase).pipe(
        Stream.filter((p) => p._tag === "Connected"),
        Stream.runHead,
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.die(new Error("ConnectionSupervisor did not connect")),
        }),
      )
      return backend.open[0]?.url ?? ""
    }).pipe(
      Effect.provide(
        supervisorLayer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(AuthSession.layer, BackendConfig.layer, httpLayer, syncLayer),
          ),
        ),
      ),
      Effect.scoped,
    ),
  )
}

describe("Phase 2 Frontend Package Kernel", () => {
  it("appends ?safe=1 to WebSocket URL in ConnectionSupervisor when page URL has ?safe=1", async () => {
    window.history.replaceState(null, "", "/?safe=1")
    expect(isSafeModeUrl()).toBe(true)
    const connectedUrl = await connectSupervisorWsUrl()
    expect(connectedUrl).toContain("?safe=1")
  })

  it("activates Safe Mode in PackageKernel on ?safe=1 and skips external skins and slots", async () => {
    // Pre-mount a stale skin to confirm Safe Mode clears it immediately.
    const stale = document.createElement("style")
    stale.setAttribute("data-tock-skin", "@alex/old-skin")
    stale.textContent = ":root { --bg: red; }"
    document.head.appendChild(stale)

    window.history.replaceState(null, "", "/?safe=1")
    const callSpy = vi.spyOn(calls, "callBackend")

    await renderNode(createElement(PackageKernel, { activeThreadId: "ch-safe" }))
    await flush()

    expect(callSpy).not.toHaveBeenCalled()
    expect(document.head.querySelectorAll("style[data-tock-skin]").length).toBe(0)
    const snap = getPackageSlotSnapshot()
    expect(snap.safeMode).toBe(true)
    expect(snap.bootState).toBe("safe_mode")
    expect(snap.exclusive.size).toBe(0)
    expect(snap.additive.size).toBe(0)
  })

  it("detects crash-loops via sessionStorage marker within 15s and enters Safe Mode on next boot", async () => {
    const t0 = 1_000_000
    expect(didPreviousBootCrash(t0)).toBe(false)

    beginPackageStage2Boot(t0)
    expect(sessionStorage.getItem(PACKAGE_BOOT_MARKER_KEY)).toBe(String(t0))
    expect(didPreviousBootCrash(t0 + 5_000)).toBe(true)

    // Expired marker (>15s) does not false-trigger Safe Mode and clears itself.
    expect(didPreviousBootCrash(t0 + PACKAGE_BOOT_CRASH_WINDOW_MS + 1)).toBe(false)
    expect(sessionStorage.getItem(PACKAGE_BOOT_MARKER_KEY)).toBeNull()

    // Simulate an unsettled crash right before PackageKernel mounts.
    beginPackageStage2Boot(Date.now())
    const callSpy = vi.spyOn(calls, "callBackend")

    await renderNode(createElement(PackageKernel))
    await flush()

    expect(callSpy).not.toHaveBeenCalled()
    expect(getPackageSlotSnapshot().safeMode).toBe(true)
    expect(getPackageSlotSnapshot().bootState).toBe("safe_mode")
    // Consuming the crash marker allows the user to recover after disabling the broken package.
    expect(sessionStorage.getItem(PACKAGE_BOOT_MARKER_KEY)).toBeNull()

    settlePackageStage2Boot()
    expect(didPreviousBootCrash()).toBe(false)
  })

  it("mounts CSS skins in deterministic order, caches fetches, live-swaps, and unmounts in < 5ms", async () => {
    const cssByUrl: Record<string, string> = {
      "/api/packages/pkg/%40tock-ext%2Ftheme-midnight/1.0.0/theme.css": ":root { --surface: #111; }",
      "/api/packages/pkg/%40tock-ext%2Ftheme-midnight/1.1.0/theme.css": ":root { --surface: #000; }",
      "/api/packages/pkg/%40tock-ext%2Ffont-mono/1.0.0/fonts.css": ":root { --font-mono: monospace; }",
      "/api/packages/pkg/%40tock-ext%2Fcustom-polish/1.0.0/extra.css": ".pill { border-radius: 99px; }",
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const body = cssByUrl[url]
      return body
        ? new Response(body, { status: 200, headers: { "content-type": "text/css" } })
        : new Response("Not found", { status: 404 })
    })

    // Deliberately list packages out of tier order (other -> fonts -> theme).
    const profile1 = makeProfile(
      [
        makeResolvedEntry({
          id: "@tock-ext/custom-polish",
          kind: "skin",
          order: 1,
          entries: { css: "extra.css" },
        }),
        makeResolvedEntry({
          id: "@tock-ext/font-mono",
          kind: "skin",
          order: 2,
          entries: { css: "fonts.css" },
          slots: { exclusive: [{ slot: "fonts.pack" }] },
        }),
        makeResolvedEntry({
          id: "@tock-ext/theme-midnight",
          kind: "skin",
          order: 99,
          entries: { css: "theme.css" },
          slots: { exclusive: [{ slot: "theme.tokens" }] },
        }),
      ],
      {
        exclusiveSlots: {
          "theme.tokens": "@tock-ext/theme-midnight",
          "fonts.pack": "@tock-ext/font-mono",
        },
      },
    )

    await syncPackageSkins(profile1, { fetchImpl: fetchMock })

    const styles1 = Array.from(document.head.querySelectorAll<HTMLStyleElement>("style[data-tock-skin]"))
    expect(styles1.map((el) => el.getAttribute("data-tock-skin"))).toEqual([
      "@tock-ext/theme-midnight",
      "@tock-ext/font-mono",
      "@tock-ext/custom-polish",
    ])
    expect(styles1[0]?.textContent).toBe(":root { --surface: #111; }")
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Re-syncing identical profile hits in-memory cache (0 new fetches).
    await syncPackageSkins(profile1, { fetchImpl: fetchMock })
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Live swap: bump theme version & remove custom-polish.
    const profile2 = makeProfile(
      [
        makeResolvedEntry({
          id: "@tock-ext/theme-midnight",
          version: "1.1.0",
          kind: "skin",
          entries: { css: "theme.css" },
          slots: { exclusive: [{ slot: "theme.tokens" }] },
        }),
      ],
      { exclusiveSlots: { "theme.tokens": "@tock-ext/theme-midnight" } },
    )
    await syncPackageSkins(profile2, { fetchImpl: fetchMock })

    const styles2 = Array.from(document.head.querySelectorAll<HTMLStyleElement>("style[data-tock-skin]"))
    expect(styles2.map((el) => `${el.getAttribute("data-tock-skin")}@${el.getAttribute("data-tock-version")}`)).toEqual([
      "@tock-ext/theme-midnight@1.1.0",
    ])
    expect(styles2[0]?.textContent).toBe(":root { --surface: #000; }")

    // Instant unmount on disable / Safe Mode.
    const tStart = performance.now()
    unmountAllSkins()
    const elapsedMs = performance.now() - tStart
    expect(document.head.querySelectorAll("style[data-tock-skin]").length).toBe(0)
    expect(elapsedMs).toBeLessThan(5)
  })

  it("rewrites @tock/sdk, react, and react/jsx-runtime static imports including minified adjacent imports", () => {
    const src = [
      `import React, { useState as useS } from "react";`,
      `import { jsx } from 'react/jsx-runtime';`,
      `import { useTockSdk } from "@tock/sdk";`,
      `import{useEffect}from"react";import*as Sdk from"@tock/package-sdk/client";`,
      `export default function Widget() { return null; }`,
    ].join("\n")

    const rewritten = rewritePackageImports(src, "@alex/tock-pomodoro")
    expect(rewritten).toContain("globalThis.__TOCK_UI_RUNTIME__.react")
    expect(rewritten).toContain("useState: useS")
    expect(rewritten).toContain("const { useEffect } = globalThis.__TOCK_UI_RUNTIME__.react;")
    expect(rewritten).toContain('const Sdk = globalThis.__TOCK_UI_RUNTIME__.getSdkModule("@alex/tock-pomodoro");')
    expect(rewritten).toContain("globalThis.__TOCK_UI_RUNTIME__.jsxRuntime")
    expect(rewritten).not.toContain('from "@tock/sdk"')
    expect(rewritten).not.toContain('from"react"')
    expect(rewritten).not.toContain('from"@tock/package-sdk/client"')
  })

  it("bridges @tock/sdk usePackageState with package.stateGet, package.statePatch, and live package.state.changed events", async () => {
    const stateStore = { version: 1, value: { minutes: 25, running: false } }
    const callSpy = vi.spyOn(calls, "callBackend").mockImplementation((async (
      tag: string,
      payload: Record<string, unknown>,
    ) => {
      if (tag === "package.stateGet") {
        return {
          packageId: payload.id,
          scope: payload.scope ?? "global",
          version: stateStore.version,
          value: stateStore.value,
          updatedAt: Date.now(),
        }
      }
      if (tag === "package.statePatch") {
        expect(payload.expectedVersion).toBe(stateStore.version)
        stateStore.version += 1
        stateStore.value = payload.value as typeof stateStore.value
        return {
          packageId: payload.id,
          scope: payload.scope ?? "global",
          version: stateStore.version,
          value: stateStore.value,
          updatedAt: Date.now(),
        }
      }
      if (tag === "package.call") {
        return { ok: true, value: { started: true, action: payload.action }, durationMs: 2 }
      }
      return null
    }) as typeof calls.callBackend)

    const seenAppEvents: unknown[] = []
    const offApp = subscribeAppEvent("package.state.changed", (payload) => seenAppEvents.push(payload))

    const sdk = createPackageSdk({
      packageId: "@alex/tock-pomodoro",
      version: "1.0.0",
      config: { defaultMinutes: 25 },
      scope: "global",
      activeChannelId: "ch-1",
    })
    expect(getPackageSdk("@alex/tock-pomodoro")).toBe(sdk)

    let latestPatch: ((next: { minutes: number; running: boolean }) => Promise<void>) | null = null
    function PomoConsumer() {
      const st = sdk.usePackageState<{ minutes: number; running: boolean }>()
      const settings = sdk.usePackageSettings<{ defaultMinutes: number }>()
      latestPatch = st.patch
      return createElement(
        "div",
        { "data-testid": "pomo-state" },
        `${settings.defaultMinutes}|v${st.version}|${st.value?.minutes ?? 0}|${String(st.value?.running ?? false)}`,
      )
    }

    const host = await renderNode(createElement(PomoConsumer))
    await flush()
    expect(host.querySelector('[data-testid="pomo-state"]')?.textContent).toBe("25|v1|25|false")

    // Optimistic patch via package.statePatch
    await act(async () => {
      await latestPatch!({ minutes: 30, running: true })
    })
    expect(host.querySelector('[data-testid="pomo-state"]')?.textContent).toBe("25|v2|30|true")

    // Live WS package.state.changed push (arriving as UnknownAppEvent from @kiko/protocol)
    await act(async () => {
      liveSyncHub.dispatchEvent({
        seq: 42,
        event: "unknown",
        name: "package.state.changed",
        payload: {
          packageId: "@alex/tock-pomodoro",
          scope: "global",
          version: 3,
          value: { minutes: 40, running: true },
          updatedAt: Date.now(),
        },
      })
    })
    expect(seenAppEvents.length).toBe(1)
    expect(host.querySelector('[data-testid="pomo-state"]')?.textContent).toBe("25|v3|40|true")

    // callServer unwraps PackageExecutionResult.value and toast updates app-store
    const res = await sdk.callServer<{ started: boolean }>("start", { minutes: 25 })
    expect(res).toEqual({ started: true, action: "start" })
    sdk.toast("Sprint started", "success")
    expect(useAppStore.getState().lastToast?.title).toBe("Sprint started")

    offApp()
    expect(callSpy).toHaveBeenCalled()
  })

  it("resolves skin + sandboxed slot + native ESM slot in PackageKernel and hot-updates live on WS packages event", async () => {
    const nativeV1Code = [
      `import { createElement } from "react";`,
      `import { useTockSdk } from "@tock/sdk";`,
      `export function ProseMessage({ props }) {`,
      `  const sdk = useTockSdk();`,
      `  const cfg = sdk.usePackageSettings();`,
      `  return createElement("article", { "data-testid": "native-prose" }, cfg.prefix + ":" + String(props.text ?? ""));`,
      `}`,
    ].join("\n")

    const nativeV2Code = [
      `import { createElement } from "react";`,
      `import { useTockSdk } from "@tock/sdk";`,
      `export function ProseMessage({ props }) {`,
      `  const sdk = useTockSdk();`,
      `  const cfg = sdk.usePackageSettings();`,
      `  return createElement("article", { "data-testid": "native-prose" }, "v2:" + cfg.prefix + ":" + String(props.text ?? ""));`,
      `}`,
    ].join("\n")

    const assets: Record<string, string> = {
      "/api/packages/pkg/%40alex%2Ftheme-warm/1.0.0/skin.css": ":root { --accent: #f59e0b; }",
      "/api/packages/pkg/%40alex%2Ftheme-cool/1.0.0/skin.css": ":root { --accent: #0ea5e9; }",
      "/api/packages/pkg/%40alex%2Fstreamed-prose/1.0.0/dist/ui.js": nativeV1Code,
      "/api/packages/pkg/%40alex%2Fstreamed-prose/2.0.0/dist/ui.js": nativeV2Code,
    }

    const fetchedUrls: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        fetchedUrls.push(url)
        const body = assets[url]
        return body
          ? new Response(body, { status: 200 })
          : new Response("Not found", { status: 404 })
      }),
    )

    let activeProfile = makeProfile(
      [
        makeResolvedEntry({
          id: "@alex/theme-warm",
          kind: "skin",
          trust: "declarative",
          entries: { css: "skin.css" },
          slots: { exclusive: [{ slot: "theme.tokens" }] },
        }),
        makeResolvedEntry({
          id: "@community/weather-pill",
          kind: "package",
          trust: "sandboxed",
          order: 5,
          entries: { ui: "dist/widget.js" },
          slots: {
            additive: [{ slot: "chrome.overlay", id: "weather", title: "Weather Pill" }],
          },
          connect: ["https://api.weather.example"],
        }),
        makeResolvedEntry({
          id: "@alex/streamed-prose",
          version: "1.0.0",
          kind: "package",
          trust: "native",
          order: 2,
          config: { prefix: "PROSE" },
          entries: { ui: "dist/ui.js" },
          slots: {
            exclusive: [{ slot: "chat.message", export: "ProseMessage" }],
          },
        }),
      ],
      {
        epoch: 1,
        scope: "channel:ch-42",
        exclusiveSlots: {
          "theme.tokens": "@alex/theme-warm",
          "chat.message": "@alex/streamed-prose",
        },
      },
    )

    const resolveScopes: string[] = []
    vi.spyOn(calls, "callBackend").mockImplementation((async (
      tag: string,
      payload: Record<string, unknown>,
    ) => {
      if (tag === "package.resolve") {
        resolveScopes.push(String(payload.scope ?? ""))
        return activeProfile
      }
      return null
    }) as typeof calls.callBackend)

    registerSandboxedSlotRenderer(({ entry }) =>
      createElement(
        "div",
        { "data-testid": "sandboxed-frame", "data-url": entry.uiAssetUrl },
        entry.title ?? entry.packageId,
      ),
    )

    function TestApp() {
      return createElement(
        "div",
        null,
        createElement(PackageKernel, { activeThreadId: "ch-42" }),
        createElement(
          ExclusiveSlot,
          { name: "chat.message", props: { text: "Hello world" } },
          createElement("p", { "data-testid": "default-bubble" }, "Default"),
        ),
        createElement(AdditiveSlot, { name: "chrome.overlay" }),
      )
    }

    const host = await renderNode(createElement(TestApp))
    await waitForCondition(
      () =>
        getPackageSlotSnapshot().bootState === "ready" &&
        sessionStorage.getItem(PACKAGE_BOOT_MARKER_KEY) === null,
    )

    expect(resolveScopes).toEqual(["channel:ch-42"])
    // Stage 2 boot marker must be settled after clean boot!
    expect(sessionStorage.getItem(PACKAGE_BOOT_MARKER_KEY)).toBeNull()

    // Declarative skin mounted
    const skinEl1 = document.head.querySelector<HTMLStyleElement>('style[data-tock-skin="@alex/theme-warm"]')
    expect(skinEl1?.textContent).toBe(":root { --accent: #f59e0b; }")

    // Native ESM slot dynamically imported & rendered with bound @tock/sdk
    expect(host.querySelector('[data-testid="native-prose"]')?.textContent).toBe("PROSE:Hello world")

    // Sandboxed slot populated in slot-store WITHOUT executing its JS in host realm!
    expect(fetchedUrls.some((u) => u.includes("weather-pill"))).toBe(false)
    const sandboxNode = host.querySelector('[data-testid="sandboxed-frame"]')
    expect(sandboxNode?.textContent).toBe("Weather Pill")
    expect(sandboxNode?.getAttribute("data-url")).toBe(
      "/api/packages/pkg/%40community%2Fweather-pill/1.0.0/dist/widget.js",
    )

    // Hot-update via live WS domain.changed (domain: "packages") with zero reload!
    activeProfile = makeProfile(
      [
        makeResolvedEntry({
          id: "@alex/theme-cool",
          kind: "skin",
          trust: "declarative",
          entries: { css: "skin.css" },
          slots: { exclusive: [{ slot: "theme.tokens" }] },
        }),
        makeResolvedEntry({
          id: "@alex/streamed-prose",
          version: "2.0.0",
          kind: "package",
          trust: "native",
          order: 2,
          config: { prefix: "LIVE" },
          entries: { ui: "dist/ui.js" },
          slots: {
            exclusive: [{ slot: "chat.message", export: "ProseMessage" }],
          },
        }),
      ],
      {
        epoch: 2,
        scope: "channel:ch-42",
        exclusiveSlots: {
          "theme.tokens": "@alex/theme-cool",
          "chat.message": "@alex/streamed-prose",
        },
      },
    )

    await act(async () => {
      liveSyncHub.dispatchEvent({
        seq: 100,
        event: "domain.changed",
        payload: { domain: "packages", action: "upsert", id: "@alex/streamed-prose" },
      })
    })
    await waitForCondition(
      () =>
        getPackageSlotSnapshot().epoch === 2 &&
        sessionStorage.getItem(PACKAGE_BOOT_MARKER_KEY) === null,
    )

    expect(resolveScopes).toEqual(["channel:ch-42", "channel:ch-42"])
    expect(getPackageSlotSnapshot().epoch).toBe(2)
    expect(document.head.querySelector('style[data-tock-skin="@alex/theme-warm"]')).toBeNull()
    expect(
      document.head.querySelector('style[data-tock-skin="@alex/theme-cool"]')?.textContent,
    ).toBe(":root { --accent: #0ea5e9; }")
    expect(host.querySelector('[data-testid="native-prose"]')?.textContent).toBe(
      "v2:LIVE:Hello world",
    )
    expect(host.querySelector('[data-testid="sandboxed-frame"]')).toBeNull()
  })

  it("aborts stale syncPackageSkins fetches without mutating DOM and forwards ?safe=1 on crash-loop WS reconnect", async () => {
    let stale = false
    const profile = makeProfile(
      [
        makeResolvedEntry({
          id: "@alex/late-skin",
          kind: "skin",
          entries: { css: "late.css" },
          slots: { exclusive: [{ slot: "theme.tokens" }] },
        }),
      ],
      { exclusiveSlots: { "theme.tokens": "@alex/late-skin" } },
    )
    const fetchMock = vi.fn(async () => {
      stale = true
      return new Response(":root { --late: 1; }", { status: 200 })
    })
    const mounted = await syncPackageSkins(profile, { fetchImpl: fetchMock, isStale: () => stale })
    expect(mounted).toEqual([])
    expect(document.head.querySelector('style[data-tock-skin="@alex/late-skin"]')).toBeNull()

    // Unsettled crash marker causes ConnectionSupervisor to dial with ?safe=1 without ?safe=1 in URL
    beginPackageStage2Boot(Date.now())
    const wsUrl = await connectSupervisorWsUrl()
    expect(wsUrl).toContain("?safe=1")
  })

  it("resets usePackageState on scope change and ignores stale stateGet after newer WS push", async () => {
    let resolveSlowGet: ((val: unknown) => void) | null = null
    vi.spyOn(calls, "callBackend").mockImplementation((async (
      tag: string,
      payload: Record<string, unknown>,
    ) => {
      if (tag === "package.stateGet" && payload.scope === "channel:ch-a") {
        return new Promise<unknown>((resolve) => {
          resolveSlowGet = resolve
        })
      }
      if (tag === "package.stateGet" && payload.scope === "channel:ch-b") {
        return {
          packageId: payload.id,
          scope: "channel:ch-b",
          version: 1,
          value: { label: "channel-b" },
          updatedAt: Date.now(),
        }
      }
      return null
    }) as typeof calls.callBackend)

    const sdk = createPackageSdk({
      packageId: "@alex/scope-state",
      version: "1.0.0",
      config: {},
      scope: "global",
      activeChannelId: null,
    })

    function ScopeConsumer() {
      const st = sdk.usePackageState<{ label: string }>("channel")
      return createElement(
        "div",
        { "data-testid": "scope-state" },
        `v${st.version}|${st.value?.label ?? "empty"}|${String(st.loading)}`,
      )
    }

    useAppStore.setState({ activeThreadId: "ch-a" })
    const host = await renderNode(createElement(ScopeConsumer))
    await flush(2)

    // Newer WS push arrives BEFORE slow initial stateGet resolves
    await act(async () => {
      liveSyncHub.dispatchEvent({
        seq: 50,
        event: "unknown",
        name: "package.state.changed",
        payload: {
          packageId: "@alex/scope-state",
          scope: "channel:ch-a",
          version: 5,
          value: { label: "fresh-ws" },
          updatedAt: Date.now(),
        },
      })
    })
    expect(host.querySelector('[data-testid="scope-state"]')?.textContent).toBe("v5|fresh-ws|false")

    // Stale stateGet (version 2) resolves late and must NOT overwrite version 5
    await act(async () => {
      resolveSlowGet?.({
        packageId: "@alex/scope-state",
        scope: "channel:ch-a",
        version: 2,
        value: { label: "stale-get" },
        updatedAt: Date.now(),
      })
    })
    await flush(2)
    expect(host.querySelector('[data-testid="scope-state"]')?.textContent).toBe("v5|fresh-ws|false")

    // Switching active thread resets version & loads channel:ch-b cleanly (version 1 < old 5 must apply!)
    await act(async () => {
      useAppStore.setState({ activeThreadId: "ch-b" })
    })
    await flush(4)
    expect(host.querySelector('[data-testid="scope-state"]')?.textContent).toBe("v1|channel-b|false")
  })
})
