import type { PackageId, PackageScope } from "@kiko/protocol/packages"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { callBackend } from "~/backend/calls"
import { registerSandboxedSlotRenderer } from "../SlotOutlet"

export const SANDBOX_MIN_HEIGHT = 48
export const SANDBOX_MAX_HEIGHT = 4000
const DEFAULT_INITIAL_HEIGHT = 240
const BUNDLE_CACHE_MAX_ENTRIES = 32
const bundleCache = new Map<string, Promise<string>>()

export function clearSlotBundleCache(): void {
  bundleCache.clear()
}

function loadSlotBundle(assetUrl: string): Promise<string> {
  const cached = bundleCache.get(assetUrl)
  if (cached) return cached

  const request = fetch(assetUrl).then((response) => {
    if (!response.ok) {
      throw new Error(`Failed to fetch package slot bundle ${assetUrl} (${response.status})`)
    }
    return response.text()
  })
  const tracked = request.catch((error: unknown) => {
    bundleCache.delete(assetUrl)
    throw error
  })
  bundleCache.set(assetUrl, tracked)
  while (bundleCache.size > BUNDLE_CACHE_MAX_ENTRIES) {
    const oldest = bundleCache.keys().next().value
    if (oldest === undefined) break
    bundleCache.delete(oldest)
  }
  return tracked
}

const THEME_CSS_VARS = [
  "--background",
  "--foreground",
  "--card",
  "--border",
  "--primary",
  "--muted-foreground",
  "--radius",
  "--font-sans",
  "--font-mono",
] as const

export type PackageSandboxThemeVar = (typeof THEME_CSS_VARS)[number]

const FALLBACK_THEME_VARS: Readonly<Record<PackageSandboxThemeVar, string>> = {
  "--background": "#141414",
  "--foreground": "#f3f3f3",
  "--card": "#242424",
  "--border": "rgba(255, 255, 255, 0.08)",
  "--primary": "#6b5ea0",
  "--muted-foreground": "#9a9a9a",
  "--radius": "0.5rem",
  "--font-sans": 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--font-mono": "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
}

const DISALLOWED_CSP_CHARS_RE = /[\s;,'"<>\\`@?#\u0000-\u001f\u007f]/
const WILDCARD_SUBDOMAIN_RE = /^\*\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/
function toCloneable(value: unknown): unknown {
  if (value === undefined) return {}
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return {}
  }
}

function channelIdOfScope(scope: PackageScope): string | undefined {
  return scope.startsWith("channel:") ? scope.slice("channel:".length) : undefined
}

function isValidIpv4(host: string): boolean {
  return IPV4_RE.test(host) && host.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255)
}

function isLocalhostHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]"
}

function sanitizeConnectOrigin(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256) return null
  if (DISALLOWED_CSP_CHARS_RE.test(raw) || raw.toLowerCase().includes("javascript:")) return null

  const match = /^(https|wss|http|ws):\/\/([^/]+)\/?$/i.exec(raw)
  if (!match) return null

  const scheme = match[1]!.toLowerCase()
  const authority = match[2]!
  let host: string
  let port: string | null = null

  if (authority.startsWith("[")) {
    const ipv6 = /^(\[[0-9a-fA-F:]+\])(?::(\*|[1-9][0-9]{0,4}))?$/.exec(authority)
    if (!ipv6) return null
    host = ipv6[1]!.toLowerCase()
    port = ipv6[2] ?? null
  } else {
    const colonIdx = authority.lastIndexOf(":")
    if (colonIdx !== -1) {
      host = authority.slice(0, colonIdx).toLowerCase()
      port = authority.slice(colonIdx + 1)
      if (!/^(\*|[1-9][0-9]{0,4})$/.test(port)) return null
    } else {
      host = authority.toLowerCase()
    }
  }

  if (port && port !== "*") {
    const portNum = Number(port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
  }

  if (scheme === "http" || scheme === "ws") {
    if (!isLocalhostHost(host)) return null
  } else if (!host.startsWith("[")) {
    if (host.startsWith("*.")) {
      if (!WILDCARD_SUBDOMAIN_RE.test(host)) return null
    } else if (host.includes("*")) {
      return null
    } else if (IPV4_RE.test(host)) {
      if (!isValidIpv4(host)) return null
    } else if (!HOSTNAME_RE.test(host) || (host !== "localhost" && !host.includes("."))) {
      return null
    }
  }

  const probeHost = host.startsWith("*.") ? `sub.${host.slice(2)}` : host
  const probePort = port && port !== "*" ? `:${port}` : ""
  try {
    if (new URL(`${scheme}://${probeHost}${probePort}`).protocol !== `${scheme}:`) return null
  } catch {
    return null
  }

  return `${scheme}://${host}${port ? `:${port}` : ""}`
}

export function buildPackageSandboxCsp(connectAllowlist: readonly string[]): string {
  const seen = new Set<string>()
  const allowed: string[] = []
  for (const item of connectAllowlist) {
    const safe = sanitizeConnectOrigin(item)
    if (safe && !seen.has(safe)) {
      seen.add(safe)
      allowed.push(safe)
    }
  }
  const connectSrc = allowed.length > 0 ? allowed.join(" ") : "'none'"
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' blob:",
    "style-src 'unsafe-inline'",
    "img-src data: blob: https:",
    "font-src data: https:",
    `connect-src ${connectSrc}`,
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join("; ")
}

export function clampSandboxHeight(rawHeight: number): number {
  if (!Number.isFinite(rawHeight)) return SANDBOX_MIN_HEIGHT
  return Math.min(SANDBOX_MAX_HEIGHT, Math.max(SANDBOX_MIN_HEIGHT, Math.round(rawHeight)))
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function sanitizeCssValue(value: string): string {
  return value.replace(/<\/style/gi, "").replace(/[;\r\n<>{}\u0000-\u001f\u007f]/g, "").trim()
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

function readHostThemeVars(): Record<PackageSandboxThemeVar, string> {
  const resolved = { ...FALLBACK_THEME_VARS }
  if (typeof window === "undefined" || typeof document === "undefined") return resolved
  try {
    const computed = window.getComputedStyle(document.documentElement)
    for (const varName of THEME_CSS_VARS) {
      const value = sanitizeCssValue(computed.getPropertyValue(varName))
      if (value) resolved[varName] = value
    }
  } catch {
    return resolved
  }
  return resolved
}

function readHostThemeMode(): string {
  return typeof document === "undefined" ? "lighter" : document.documentElement.dataset.theme || "lighter"
}

export interface SandboxedSlotHtmlInput {
  readonly packageId: PackageId | string
  readonly version?: string
  readonly slot: string
  readonly exportName?: string
  readonly title?: string
  readonly nonce: string
  readonly connectAllowlist: readonly string[]
  readonly themeVars?: Readonly<Partial<Record<PackageSandboxThemeVar, string>>>
  readonly themeMode?: string
  readonly config?: Readonly<Record<string, unknown>>
  readonly props?: Readonly<Record<string, unknown>>
  readonly bundleCode?: string
}

export function buildSandboxedSlotHtml(input: SandboxedSlotHtmlInput): string {
  const csp = buildPackageSandboxCsp(input.connectAllowlist)
  const hostVars = readHostThemeVars()
  const cssLines = THEME_CSS_VARS.map((name) => {
    const safe = sanitizeCssValue(input.themeVars?.[name] ?? hostVars[name]) || FALLBACK_THEME_VARS[name]
    return `  ${name}: ${safe};`
  }).join("\n")

  const themeMode = input.themeMode ?? readHostThemeMode()
  const bootConfig = {
    nonce: input.nonce,
    packageId: input.packageId,
    version: input.version ?? "0.0.0",
    slot: input.slot,
    exportName: input.exportName ?? "default",
    config: toCloneable(input.config ?? {}),
    props: toCloneable(input.props ?? {}),
    bundleCode: typeof input.bundleCode === "string" ? input.bundleCode : null,
  }

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtmlAttr(themeMode)}" data-package-id="${escapeHtmlAttr(input.packageId)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}" />
  <title>${escapeHtmlAttr(input.title ?? input.packageId)}</title>
  <style>
:root {
${cssLines}
}
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; width: 100%; min-height: 100%; background: var(--background); color: var(--foreground); font-family: var(--font-sans); }
#tock-package-root { width: 100%; min-height: 100%; }
  </style>
</head>
<body>
  <div id="tock-package-root"></div>
  <script>
(() => {
  const BOOT = ${safeJsonForScript(bootConfig)};
  const NONCE = BOOT.nonce;
  const PACKAGE_ID = BOOT.packageId;
  const pending = new Map();
  const stateListeners = new Set();
  let seq = 0;

  function post(type, fields, expectReply) {
    const requestId = expectReply ? "req_" + (++seq) : undefined;
    const payload = Object.assign({ type, nonce: NONCE, packageId: PACKAGE_ID }, requestId ? { requestId } : null, fields || null);
    if (!expectReply) { window.parent.postMessage(payload, "*"); return; }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error("Package bridge request timed out: " + type)); }, 30000);
      pending.set(requestId, { resolve, reject, timer });
      window.parent.postMessage(payload, "*");
    });
  }

  async function mountBundle(code, extraProps, extraConfig) {
    if (typeof code !== "string" || !code.trim()) return;
    const root = document.getElementById("tock-package-root");
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    try {
      const mod = await import(url);
      const target = mod && (mod[BOOT.exportName] || mod.default || mod.mount);
      if (typeof target === "function") {
        await target({ root, sdk: window.tockPackage, slot: BOOT.slot, props: extraProps || BOOT.props, config: extraConfig || BOOT.config });
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.nonce !== NONCE || data.packageId !== PACKAGE_ID) return;
    if (data.type === "tock:pkg:response" && typeof data.requestId === "string") {
      const entry = pending.get(data.requestId);
      if (!entry) return;
      pending.delete(data.requestId);
      clearTimeout(entry.timer);
      if (data.ok) entry.resolve(data.result);
      else entry.reject(new Error(typeof data.error === "string" ? data.error : "Package bridge error"));
    } else if (data.type === "tock:pkg:stateChanged") {
      for (const listener of stateListeners) { try { listener({ scope: data.scope, value: data.value, version: data.version }); } catch {} }
    } else if (data.type === "tock:pkg:themeUpdate" && data.themeVars && typeof data.themeVars === "object") {
      const rootStyle = document.documentElement.style;
      for (const [k, v] of Object.entries(data.themeVars)) {
        if (typeof k === "string" && k.startsWith("--") && typeof v === "string") rootStyle.setProperty(k, v);
      }
    } else if (data.type === "tock:pkg:loadBundle" && typeof data.code === "string") {
      void mountBundle(data.code, data.props, data.config);
    }
  });

  const api = Object.freeze({
    packageId: PACKAGE_ID,
    version: BOOT.version,
    slot: BOOT.slot,
    config: BOOT.config,
    props: BOOT.props,
    callServer(action, args, opts) { return post("tock:pkg:call", { action, args, channelId: opts && opts.channelId }, true); },
    getState(scope) { return post("tock:pkg:stateGet", { scope }, true); },
    patchState(value, opts) { return post("tock:pkg:statePatch", { value, scope: opts && opts.scope, expectedVersion: opts && opts.expectedVersion }, true); },
    sendMessage(text, opts) { return post("tock:pkg:sendMessage", { text, threadId: opts && opts.threadId }, true); },
    toast(message, kind) { post("tock:pkg:toast", { message, kind }, false); },
    resize(height) { post("tock:pkg:resize", { height }, false); },
    onStateChange(handler) {
      if (typeof handler !== "function") return () => {};
      stateListeners.add(handler);
      return () => { stateListeners.delete(handler); };
    },
  });

  Object.defineProperty(window, "tockPackage", { value: api, writable: false, configurable: false });
  if (BOOT.bundleCode) void mountBundle(BOOT.bundleCode, BOOT.props, BOOT.config);
  post("tock:pkg:ready", null, false);
})();
  </script>
</body>
</html>`
}

function createFrameNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return `pkg_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

function resolveBridgeScope(rawScope: unknown, defaultScope: PackageScope): PackageScope {
  if (rawScope === "global") return "global"
  if (rawScope === "channel") return defaultScope.startsWith("channel:") ? defaultScope : "global"
  return defaultScope
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isToastKind(value: unknown): value is "info" | "success" | "warning" | "error" {
  return value === "info" || value === "success" || value === "warning" || value === "error"
}

function postToSandbox(
  iframe: HTMLIFrameElement | null,
  nonce: string,
  packageId: PackageId,
  message: Readonly<Record<string, unknown>>,
): void {
  iframe?.contentWindow?.postMessage({ ...message, nonce, packageId }, "*")
}

export interface SandboxedSlotFrameProps {
  readonly entry: TockSlotEntryDescriptor
  readonly props?: Readonly<Record<string, unknown>>
  readonly fullHeight?: boolean
  readonly initialHeight?: number
  readonly bundleCode?: string
  readonly className?: string
}

const EMPTY_PROPS: Readonly<Record<string, unknown>> = {}

export function SandboxedSlotFrame({
  entry,
  props = EMPTY_PROPS,
  fullHeight = false,
  initialHeight = DEFAULT_INITIAL_HEIGHT,
  bundleCode,
  className,
}: SandboxedSlotFrameProps): ReactNode {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const fetchedBundleRef = useRef<string | null>(null)
  const frameReadyRef = useRef(false)
  const entryRef = useRef(entry)
  entryRef.current = entry
  const propsRef = useRef(props)
  propsRef.current = props
  const fullHeightRef = useRef(fullHeight)
  fullHeightRef.current = fullHeight

  const [height, setHeight] = useState<number>(() => clampSandboxHeight(initialHeight))

  const connectKey = entry.connectAllowlist.join("\n")
  const frameIdentity = `${entry.packageId}@${entry.version}:${entry.slot}:${entry.exportName}`

  const nonce = useMemo(() => {
    void frameIdentity
    void connectKey
    void bundleCode
    return createFrameNonce()
  }, [frameIdentity, connectKey, bundleCode])

  const srcDoc = useMemo(
    () =>
      buildSandboxedSlotHtml({
        packageId: entry.packageId,
        version: entry.version,
        slot: entry.slot,
        exportName: entry.exportName,
        title: entry.title,
        nonce,
        connectAllowlist: entry.connectAllowlist,
        config: entry.config,
        props: propsRef.current,
        bundleCode,
      }),
    [
      bundleCode,
      entry.config,
      entry.connectAllowlist,
      entry.exportName,
      entry.packageId,
      entry.slot,
      entry.title,
      entry.version,
      nonce,
    ],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- binds the nonce-authenticated postMessage bridge to window while the sandboxed iframe is mounted
  useEffect(() => {
    frameReadyRef.current = false
    const send = (message: Readonly<Record<string, unknown>>) =>
      postToSandbox(iframeRef.current, nonce, entryRef.current.packageId, message)

    const reply = (requestId: unknown, ok: boolean, payload: { readonly result?: unknown; readonly error?: string }) => {
      if (typeof requestId !== "string" || !requestId) return
      send({
        type: "tock:pkg:response",
        requestId,
        ok,
        ...(ok ? { result: payload.result } : { error: payload.error ?? "request_failed" }),
      })
    }

    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== "null") return
      const contentWindow = iframeRef.current?.contentWindow
      if (!contentWindow || event.source !== contentWindow) return
      const raw = event.data
      if (!isPlainRecord(raw)) return
      const currentEntry = entryRef.current
      if (raw.nonce !== nonce || raw.packageId !== currentEntry.packageId || typeof raw.type !== "string") return

      switch (raw.type) {
        case "tock:pkg:ready": {
          frameReadyRef.current = true
          if (fetchedBundleRef.current) {
            send({
              type: "tock:pkg:loadBundle",
              code: fetchedBundleRef.current,
              props: toCloneable(propsRef.current),
              config: toCloneable(currentEntry.config),
            })
          }
          break
        }
        case "tock:pkg:call": {
          if (typeof raw.action !== "string" || !raw.action || raw.action.length > 128) {
            reply(raw.requestId, false, { error: "invalid_action" })
            return
          }
          const args = isPlainRecord(raw.args) ? raw.args : undefined
          const boundChannelId = channelIdOfScope(currentEntry.scope)
          const run = currentEntry.sdk
            ? currentEntry.sdk.callServer(raw.action, args, boundChannelId ? { channelId: boundChannelId } : undefined)
            : callBackend("package.call", {
                id: currentEntry.packageId,
                action: raw.action,
                ...(args ? { args } : {}),
                ...(boundChannelId ? { channelId: boundChannelId } : {}),
              })
          void run.then(
            (result) => reply(raw.requestId, true, { result }),
            (err) => reply(raw.requestId, false, { error: err instanceof Error ? err.message : String(err) }),
          )
          break
        }
        case "tock:pkg:stateGet": {
          const scope = resolveBridgeScope(raw.scope, currentEntry.scope)
          void callBackend("package.stateGet", { id: currentEntry.packageId, scope }).then(
            (result) => reply(raw.requestId, true, { result }),
            (err) => reply(raw.requestId, false, { error: err instanceof Error ? err.message : String(err) }),
          )
          break
        }
        case "tock:pkg:statePatch": {
          const scope = resolveBridgeScope(raw.scope, currentEntry.scope)
          const expectedVersion =
            typeof raw.expectedVersion === "number" && Number.isInteger(raw.expectedVersion) ? raw.expectedVersion : undefined
          void callBackend("package.statePatch", {
            id: currentEntry.packageId,
            value: raw.value,
            scope,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          }).then(
            (result) => {
              reply(raw.requestId, true, { result })
              if (isPlainRecord(result)) {
                send({ type: "tock:pkg:stateChanged", scope, value: result.value, version: result.version })
              }
            },
            (err) => reply(raw.requestId, false, { error: err instanceof Error ? err.message : String(err) }),
          )
          break
        }
        case "tock:pkg:sendMessage": {
          if (currentEntry.config.allowSendMessage !== true) {
            reply(raw.requestId, false, { error: "permission_denied:sendMessage" })
            return
          }
          if (typeof raw.text !== "string" || !raw.text.trim()) {
            reply(raw.requestId, false, { error: "empty_message" })
            return
          }
          if (!currentEntry.sdk) {
            reply(raw.requestId, false, { error: "send_message_unavailable" })
            return
          }
          const boundThreadId = channelIdOfScope(currentEntry.scope)
          void currentEntry.sdk.sendMessage(raw.text, boundThreadId ? { threadId: boundThreadId } : undefined).then(
            () => reply(raw.requestId, true, { result: { sent: true } }),
            (err) => reply(raw.requestId, false, { error: err instanceof Error ? err.message : String(err) }),
          )
          break
        }
        case "tock:pkg:toast": {
          if (typeof raw.message !== "string" || !raw.message.trim()) return
          currentEntry.sdk?.toast(raw.message, isToastKind(raw.kind) ? raw.kind : undefined)
          reply(raw.requestId, true, { result: { ok: true } })
          break
        }
        case "tock:pkg:resize": {
          if (fullHeightRef.current || typeof raw.height !== "number" || !Number.isFinite(raw.height)) return
          setHeight(clampSandboxHeight(raw.height))
          break
        }
      }
    }

    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [nonce])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the package UI bundle asset over host fetch and posts it into the opaque-origin sandbox iframe
  useEffect(() => {
    fetchedBundleRef.current = null
    const assetUrl = entry.uiAssetUrl
    if (!assetUrl || bundleCode) return
    let cancelled = false
    void loadSlotBundle(assetUrl).then(
      (code) => {
        if (cancelled || !code) return
        fetchedBundleRef.current = code
        if (frameReadyRef.current) {
          postToSandbox(iframeRef.current, nonce, entryRef.current.packageId, {
            type: "tock:pkg:loadBundle",
            code,
            props: toCloneable(propsRef.current),
            config: toCloneable(entryRef.current.config),
          })
        }
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [bundleCode, entry.uiAssetUrl, nonce])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- forwards host theme changes and server state events to the live sandboxed iframe
  useEffect(() => {
    const pushTheme = () =>
      postToSandbox(iframeRef.current, nonce, entryRef.current.packageId, {
        type: "tock:pkg:themeUpdate",
        themeVars: readHostThemeVars(),
      })
    const observer =
      typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        ? new MutationObserver(pushTheme)
        : null
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style"] })

    const unsubState = entry.sdk?.onServerEvent("package.state.changed", (payload) => {
      const rec = isPlainRecord(payload) ? payload : { value: payload }
      postToSandbox(iframeRef.current, nonce, entryRef.current.packageId, {
        type: "tock:pkg:stateChanged",
        scope: rec.scope ?? entryRef.current.scope,
        value: rec.value,
        version: rec.version,
      })
    })

    return () => {
      observer?.disconnect()
      unsubState?.()
    }
  }, [entry.sdk, nonce])

  return (
    <iframe
      ref={iframeRef}
      title={entry.title ?? entry.packageId}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      className={className}
      data-package-id={entry.packageId}
      data-package-slot={entry.slot}
      style={{
        width: "100%",
        height: fullHeight ? "100%" : `${height}px`,
        border: 0,
        display: "block",
        background: "transparent",
      }}
    />
  )
}

export function installSandboxedSlotRenderer(): void {
  registerSandboxedSlotRenderer(({ entry, props }) => <SandboxedSlotFrame entry={entry} props={props} />)
}
