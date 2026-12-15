import type { AssistantMessage, EntryRecord, LiveState } from "@kiko/protocol"
import {
  PackageScope,
  PackageStateSnapshot,
  type PackageId,
} from "@kiko/protocol/packages"
import type {
  TockActiveThread,
  TockClientMessage,
  TockClientSdk,
  TockIconOverride,
  TockPackageStateHandle,
  TockShortcutSpec,
  TockStreamingState,
} from "@tock/package-sdk/client"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { callBackend } from "~/backend/calls"
import { subscribeAppEvent } from "~/lib/live-sync"
import {
  pushAppToast,
  sendMessage as sendAppMessage,
  titleOf,
  useActiveThreadId,
  useAppStore,
  useSessionById,
  useThreadCommitted,
  useThreadRunActive,
} from "~/state/app-store"
import { clearRegisteredIconOverrides, setRegisteredIconOverrides } from "../icon-registry"
import {
  getPackageSlotSnapshot,
  registerPackageShortcut,
  setPackageIconOverrides,
  subscribePackageSlots,
} from "../slot-store"

declare global {
  var __TOCK_SDK_REGISTRY__: Map<string, TockClientSdk> | undefined
}

const decodeScope = Schema.decodeUnknownOption(PackageScope)
const decodeStateSnapshot = Schema.decodeUnknownOption(PackageStateSnapshot)

export function toPackageScope(channelId: string | null | undefined): PackageScope {
  if (!channelId) return "global"
  const candidate = channelId.startsWith("channel:") ? channelId : `channel:${channelId}`
  const parsed = decodeScope(candidate)
  return Option.isSome(parsed) ? parsed.value : "global"
}

export function getSdkRegistry(): Map<string, TockClientSdk> {
  if (!globalThis.__TOCK_SDK_REGISTRY__) {
    globalThis.__TOCK_SDK_REGISTRY__ = new Map<string, TockClientSdk>()
  }
  return globalThis.__TOCK_SDK_REGISTRY__
}

export function registerPackageSdk(sdk: TockClientSdk): void {
  getSdkRegistry().set(sdk.packageId, sdk)
}

const packageShortcutDisposers = new Map<PackageId, Set<() => void>>()
let shortcutListenerAttached = false
let slotStoreSubscribed = false
let hadStoreIconOverrides = false

const VALID_VIEW_BOX =
  /^\s*-?\d+(?:\.\d+)?(?:\s+|,\s*)-?\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?(?:\s+|,\s*)\d+(?:\.\d+)?\s*$/
const DANGEROUS_SVG_TAGS =
  /<\s*(?:script|foreignObject|iframe|object|embed|style|link|meta|base)\b[^>]*>(?:[\s\S]*?<\s*\/\s*(?:script|foreignObject|iframe|object|embed|style|link|meta|base)\s*>)?/gi
const SVG_EVENT_ATTRS = /\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi
const SVG_UNSAFE_HREF =
  /\s(?:xlink:)?(?:href|src)\s*=\s*(?:"[^"]*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'[^']*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi

function sanitizeIconOverrides(
  overrides: Readonly<Record<string, TockIconOverride>>,
): Record<string, TockIconOverride> {
  const clean: Record<string, TockIconOverride> = {}
  for (const [name, entry] of Object.entries(overrides)) {
    if (!name || typeof entry?.svgInnerHtml !== "string") continue
    const svgInnerHtml = entry.svgInnerHtml
      .replace(DANGEROUS_SVG_TAGS, "")
      .replace(SVG_EVENT_ATTRS, "")
      .replace(SVG_UNSAFE_HREF, "")
      .trim()
    if (!svgInnerHtml) continue
    const viewBox =
      typeof entry.viewBox === "string" && VALID_VIEW_BOX.test(entry.viewBox)
        ? entry.viewBox.trim()
        : undefined
    clean[name] = viewBox ? { viewBox, svgInnerHtml } : { svgInnerHtml }
  }
  return clean
}

function isTypingContext(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return (
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
    null
  )
}

function matchesShortcut(event: KeyboardEvent, keys: string): boolean {
  const tokens = keys
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  if (tokens.length === 0) return false

  let wantsMod = false
  let wantsCtrl = false
  let wantsMeta = false
  let wantsShift = false
  let wantsAlt = false
  let targetKey = ""

  for (const token of tokens) {
    if (token === "mod") wantsMod = true
    else if (token === "ctrl" || token === "control") wantsCtrl = true
    else if (token === "meta" || token === "cmd" || token === "command") wantsMeta = true
    else if (token === "shift") wantsShift = true
    else if (token === "alt" || token === "option") wantsAlt = true
    else targetKey = token === "esc" ? "escape" : token
  }
  if (!targetKey) return false

  if (wantsMod) {
    if (!event.metaKey && !event.ctrlKey) return false
    if (wantsCtrl && !event.ctrlKey) return false
    if (wantsMeta && !event.metaKey) return false
  } else if (event.ctrlKey !== wantsCtrl || event.metaKey !== wantsMeta) {
    return false
  }

  if (event.altKey !== wantsAlt) return false
  const eventKey = event.key === " " ? "space" : event.key.toLowerCase()
  if (eventKey !== targetKey) return false
  if (event.shiftKey !== wantsShift && !(targetKey.length === 1 && !/[a-z0-9]/i.test(targetKey))) {
    return false
  }
  return true
}

function handlePackageShortcutKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing) return
  const target = (typeof event.composedPath === "function" ? event.composedPath()[0] : null) ?? event.target
  if (isTypingContext(target)) return
  const snap = getPackageSlotSnapshot()
  if (snap.safeMode || snap.shortcuts.length === 0) return
  for (const shortcut of snap.shortcuts) {
    if (snap.crashed.has(shortcut.packageId)) continue
    if (matchesShortcut(event, shortcut.keys)) {
      event.preventDefault()
      try {
        shortcut.onTrigger()
      } catch {
        // isolate package shortcut callback failures
      }
      return
    }
  }
}

function syncHostRuntimeWithSlotStore(): void {
  const snap = getPackageSlotSnapshot()
  const shouldListen = !snap.safeMode && snap.shortcuts.length > 0
  if (typeof window !== "undefined") {
    if (shouldListen && !shortcutListenerAttached) {
      window.addEventListener("keydown", handlePackageShortcutKeyDown)
      shortcutListenerAttached = true
    } else if (!shouldListen && shortcutListenerAttached) {
      window.removeEventListener("keydown", handlePackageShortcutKeyDown)
      shortcutListenerAttached = false
    }
  }
  if (snap.safeMode || (hadStoreIconOverrides && snap.iconOverrides.size === 0)) {
    clearRegisteredIconOverrides()
  }
  hadStoreIconOverrides = snap.iconOverrides.size > 0
}

function ensureSlotStoreSync(): void {
  if (slotStoreSubscribed) return
  slotStoreSubscribed = true
  subscribePackageSlots(syncHostRuntimeWithSlotStore)
  syncHostRuntimeWithSlotStore()
}

function disposePackageShortcuts(packageId: PackageId): void {
  const set = packageShortcutDisposers.get(packageId)
  if (!set) return
  packageShortcutDisposers.delete(packageId)
  for (const dispose of set) dispose()
}

export function unregisterPackageSdk(packageId: PackageId): void {
  disposePackageShortcuts(packageId)
  getSdkRegistry().delete(packageId)
}

export function getPackageSdk(packageId: string): TockClientSdk | undefined {
  return getSdkRegistry().get(packageId)
}

export function clearSdkRegistry(): void {
  const disposerSets = Array.from(packageShortcutDisposers.values())
  packageShortcutDisposers.clear()
  for (const set of disposerSets) {
    for (const dispose of set) dispose()
  }
  clearRegisteredIconOverrides()
  getSdkRegistry().clear()
  syncHostRuntimeWithSlotStore()
}

function projectMessages(entries: readonly EntryRecord[]): readonly TockClientMessage[] {
  const out: TockClientMessage[] = []
  for (const entry of entries) {
    const models = entry.model ?? []
    for (let index = 0; index < models.length; index += 1) {
      const msg = models[index]!
      if (msg.role === "user") {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : msg.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n")
        out.push({
          id: `${entry.id}:u:${index}`,
          role: "user",
          text,
          ...(msg.timestamp !== undefined ? { timestamp: msg.timestamp } : {}),
        })
      } else if (msg.role === "assistant") {
        const text = msg.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n")
        out.push({
          id: `${entry.id}:a:${index}`,
          role: "assistant",
          text,
          ...(msg.timestamp !== undefined ? { timestamp: msg.timestamp } : {}),
        })
      }
    }
  }
  return out
}

function extractStreamingText(
  live: LiveState | null | undefined,
  streaming: AssistantMessage | null | undefined,
): string {
  const blocks = live?.generation?.message?.content ?? streaming?.content
  if (!blocks || blocks.length === 0) return ""
  let text = ""
  for (const block of blocks) {
    if (block.type === "text") text += block.text
  }
  return text
}

function defaultNavigate(path: string): void {
  if (typeof window === "undefined") return
  window.history.pushState(null, "", path)
  window.dispatchEvent(new PopStateEvent("popstate"))
}

function unwrapCallResult(result: unknown): unknown {
  if (
    Predicate.isObject(result) &&
    "value" in result &&
    ("ok" in result || "fuelUsed" in result || "durationMs" in result)
  ) {
    return result.value
  }
  return result
}

export interface CreatePackageSdkInput {
  readonly packageId: PackageId
  readonly version: string
  readonly config: Readonly<Record<string, unknown>>
  readonly scope: PackageScope
  readonly activeChannelId?: string | null
  readonly navigate?: (path: string) => void
  readonly register?: boolean
}

export function createPackageSdk(input: CreatePackageSdkInput): TockClientSdk {
  const { packageId, version, config, scope, activeChannelId } = input
  const navigateImpl = input.navigate ?? defaultNavigate

  const useActiveThread = (): TockActiveThread | null => {
    const activeId = useActiveThreadId()
    const session = useSessionById(activeId)
    return useMemo(() => {
      if (!activeId) return null
      return {
        id: activeId,
        title: titleOf(session),
        channelId: activeId,
      }
    }, [activeId, session])
  }

  const useMessages = (threadId?: string): readonly TockClientMessage[] => {
    const activeId = useActiveThreadId()
    const targetId = threadId ?? activeId
    const committed = useThreadCommitted(targetId)
    return useMemo(() => projectMessages(committed.entries), [committed.entries])
  }

  const useStreamingState = (threadId?: string): TockStreamingState => {
    const activeId = useActiveThreadId()
    const targetId = threadId ?? activeId
    const busy = useThreadRunActive(targetId)
    const streamingText = useAppStore((s) =>
      extractStreamingText(s.live[targetId]?.live, s.live[targetId]?.streaming),
    )
    return useMemo(() => ({ busy, streamingText }), [busy, streamingText])
  }

  const sendMessage = async (
    text: string,
    opts?: { readonly threadId?: string },
  ): Promise<void> => {
    const targetId = opts?.threadId ?? activeChannelId ?? useAppStore.getState().activeThreadId
    await sendAppMessage(targetId, text)
  }

  const toast = (
    message: string,
    kind: "info" | "success" | "warning" | "error" = "info",
  ): void => {
    pushAppToast({ type: kind, title: message })
  }

  const usePackageState = <T = unknown>(
    stateScope?: "global" | "channel",
  ): TockPackageStateHandle<T> => {
    const activeId = useActiveThreadId()
    const resolvedScope: PackageScope =
      stateScope === "global"
        ? "global"
        : stateScope === "channel"
          ? toPackageScope(activeChannelId ?? activeId)
          : scope

    const [state, setState] = useState<{
      readonly value: T
      readonly version: number
      readonly loading: boolean
    }>({
      // oxlint-disable-next-line kiko/no-as-cast -- initial state before package.stateGet resolves
      value: undefined as T,
      version: 0,
      loading: true,
    })

    const stateRef = useRef(state)
    stateRef.current = state
    const scopeRef = useRef(resolvedScope)
    scopeRef.current = resolvedScope
    const prevScopeRef = useRef(resolvedScope)
    const mountedRef = useRef(true)

    // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- tracks mounted lifetime to prevent post-unmount state writes from in-flight patch RPCs
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads initial package state snapshot via backend RPC and subscribes to live package.state.changed events for this package and scope
    useEffect(() => {
      let cancelled = false

      if (prevScopeRef.current !== resolvedScope) {
        prevScopeRef.current = resolvedScope
        const reset = {
          // oxlint-disable-next-line kiko/no-as-cast -- initial state before package.stateGet resolves for the new scope
          value: undefined as T,
          version: 0,
          loading: true,
        }
        stateRef.current = reset
        setState(reset)
      }

      const applySnapshot = (raw: unknown): boolean => {
        const decoded = decodeStateSnapshot(raw)
        if (Option.isNone(decoded)) return false
        const snap = decoded.value
        if (snap.packageId !== packageId || snap.scope !== resolvedScope) return false
        if (snap.version < stateRef.current.version) return true
        const next = {
          // oxlint-disable-next-line kiko/no-as-cast -- generic package state value is schema-owned by the package
          value: snap.value as T,
          version: snap.version,
          loading: false,
        }
        stateRef.current = next
        setState(next)
        return true
      }

      const off = subscribeAppEvent("package.state.changed", (payload) => {
        if (!cancelled) applySnapshot(payload)
      })

      void callBackend("package.stateGet", { id: packageId, scope: resolvedScope })
        .then((raw) => {
          if (cancelled) return
          if (!applySnapshot(raw)) {
            setState((prev) => ({ ...prev, loading: false }))
          }
        })
        .catch(() => {
          if (!cancelled) setState((prev) => ({ ...prev, loading: false }))
        })

      return () => {
        cancelled = true
        off()
      }
    }, [resolvedScope])

    const patch = useCallback(
      async (next: T | ((prev: T) => T)): Promise<void> => {
        const targetScope = resolvedScope
        const current = stateRef.current
        const nextValue =
          typeof next === "function"
            ? // oxlint-disable-next-line kiko/no-as-cast -- narrows functional state updater matching React setState pattern
              (next as (prev: T) => T)(current.value)
            : next
        const raw = await callBackend("package.statePatch", {
          id: packageId,
          scope: targetScope,
          value: nextValue,
          expectedVersion: current.version,
        })
        if (!mountedRef.current || scopeRef.current !== targetScope) return
        const decoded = decodeStateSnapshot(raw)
        if (Option.isSome(decoded) && decoded.value.version >= stateRef.current.version) {
          const updated = {
            // oxlint-disable-next-line kiko/no-as-cast -- generic package state value is schema-owned by the package
            value: decoded.value.value as T,
            version: decoded.value.version,
            loading: false,
          }
          stateRef.current = updated
          setState(updated)
        }
      },
      [resolvedScope],
    )

    return useMemo(
      () => ({
        value: state.value,
        version: state.version,
        loading: state.loading,
        patch,
      }),
      [state.value, state.version, state.loading, patch],
    )
  }

  const usePackageSettings = <
    T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  >(): T => {
    // oxlint-disable-next-line kiko/no-as-cast -- resolved package config object validated by package settingsSchema
    return config as T
  }

  const callServer = async <R = unknown>(
    action: string,
    args?: Readonly<Record<string, unknown>>,
    opts?: { readonly channelId?: string | null },
  ): Promise<R> => {
    const effectiveChannel =
      opts?.channelId !== undefined
        ? opts.channelId
        : (activeChannelId ?? useAppStore.getState().activeThreadId)
    const raw = await callBackend("package.call", {
      id: packageId,
      action,
      ...(args ? { args: { ...args } } : {}),
      ...(effectiveChannel ? { channelId: effectiveChannel } : {}),
    })
    // oxlint-disable-next-line kiko/no-as-cast -- package server action return type is package-defined
    return unwrapCallResult(raw) as R
  }

  const onServerEvent = <E = unknown>(
    eventName: string,
    handler: (payload: E) => void,
  ): (() => void) =>
    subscribeAppEvent(eventName, (payload) => {
      if (
        Predicate.isObject(payload) &&
        typeof payload.packageId === "string" &&
        payload.packageId !== packageId
      ) {
        return
      }
      // oxlint-disable-next-line kiko/no-as-cast -- package server event payload is package-defined
      handler(payload as E)
    })

  const registerShortcut = (shortcut: TockShortcutSpec): (() => void) => {
    ensureSlotStoreSync()
    if (getPackageSlotSnapshot().safeMode) return () => {}
    const unregister = registerPackageShortcut(packageId, shortcut)
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      const set = packageShortcutDisposers.get(packageId)
      set?.delete(dispose)
      if (set && set.size === 0) packageShortcutDisposers.delete(packageId)
      unregister()
    }
    let set = packageShortcutDisposers.get(packageId)
    if (!set) {
      set = new Set()
      packageShortcutDisposers.set(packageId, set)
    }
    set.add(dispose)
    syncHostRuntimeWithSlotStore()
    return dispose
  }

  const setIconOverrides = (overrides: Readonly<Record<string, TockIconOverride>>): void => {
    ensureSlotStoreSync()
    if (getPackageSlotSnapshot().safeMode) return
    const clean = sanitizeIconOverrides(overrides)
    setPackageIconOverrides(clean)
    setRegisteredIconOverrides(clean)
  }

  const sdk: TockClientSdk = {
    packageId,
    version,
    useActiveThread,
    useMessages,
    useStreamingState,
    sendMessage,
    navigate: navigateImpl,
    toast,
    usePackageState,
    usePackageSettings,
    callServer,
    onServerEvent,
    registerShortcut,
    setIconOverrides,
  }

  if (input.register !== false) registerPackageSdk(sdk)
  return sdk
}
