import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "vite"
import type { BootClosureReport } from "./build-guards"

/**
 * Writes dist/sw.js with this build's id and its shell: the document at `/` (Workers assets redirects `/index.html`
 * there, and Chromium refuses a redirected response for a navigation), the boot closure (JS and CSS) and the Latin font face. The worker precaches the shell and serves navigations cache-first from `/` with stale-while-revalidate
 * in the background (Phase 5), so offline and dead connections paint immediately. Brand, font, vendor and immutable
 * versioned package assets are served cache-first; all other `/api/` routes pass through untouched.
 */
export function serviceWorker(options: { readonly buildId: string; readonly reportFile: string; readonly outDir: string }): Plugin {
  return {
    name: "kiko:service-worker",
    apply: "build",
    closeBundle() {
      const report = JSON.parse(readFileSync(options.reportFile, "utf8")) as BootClosureReport
      const font = readFileSync(join(options.outDir, "index.html"), "utf8").match(/\/assets\/allo-latin-[\w-]+\.woff2/)?.[0]
      const shell = [
        "/",
        ...report.files.map((file) => `/${file}`),
        ...(report.precacheExtras ?? []).map((file) => `/${file}`),
        ...(font ? [font] : []),
      ]
      writeFileSync(join(options.outDir, "sw.js"), buildServiceWorkerSource(options.buildId, shell, `/${report.entry}`))
    },
  }
}

export function buildServiceWorkerSource(buildId: string, shell: readonly string[], entryAsset?: string): string {
  const inferredEntry =
    entryAsset ?? shell.find((item) => /^\/assets\/index-[\w-]+\.js$/.test(item)) ?? shell.find((item) => item.endsWith(".js")) ?? ""
  return WORKER_TEMPLATE.replace("__BUILD_ID__", () => JSON.stringify(buildId))
    .replace("__SHELL__", () => JSON.stringify(shell))
    .replace("__ENTRY_ASSET__", () => JSON.stringify(inferredEntry))
}

const WORKER_TEMPLATE = `// Yuki's service worker, generated per build by vite/service-worker.ts. Precaches the app shell, serves navigations
// cache-first from the cached shell with background revalidation so offline and dead connections paint immediately.
// Brand, font and vendor files and immutable versioned package assets are served cache-first; all other /api routes
// pass through untouched.
const BUILD = __BUILD_ID__
const SHELL = __SHELL__
const ENTRY_ASSET = __ENTRY_ASSET__
const SHELL_CACHE_PREFIX = "yuki-shell-"
const STATIC_CACHE_PREFIX = "yuki-static-"
const SHELL_CACHE = \`\${SHELL_CACHE_PREFIX}\${BUILD}\`
const STATIC_CACHE = \`\${STATIC_CACHE_PREFIX}\${BUILD}\`
const PACKAGE_CACHE = "yuki-package-assets"
const USER_FILES_CACHE = "yuki-user-files"
const MAX_CACHED_USER_FILE_BYTES = 15 * 1024 * 1024
const PACKAGE_VERSION_SEGMENT_RE = /^\\d+\\.\\d+\\.\\d+(?:[-+%][0-9A-Za-z.+%-]+)?$/
const PACKAGE_ASSET_PATH_RE = /^\\/api\\/packages\\/pkg\\/((?:@[^/]+\\/)?[^/]+)\\/([^/]+)\\/(.+)$/
const IMMUTABLE_USER_FILE_PATH_RE = /^\\/api\\/(?:v1\\/)?files\\/[^/]+$/
const STATIC_PREFIXES = ["/brand/", "/fonts/", "/vendor/"]
const SHELL_PATH = "/"
const SERVICE_WORKER_PATH = "/sw.js"
const NAV_NETWORK_TIMEOUT_MS = 1500
const SIGN_OUT_PATH = "/api/control/signout"
const BACKEND_CONTROL_PATH = "/api/control/backend"
const CLEAR_ALL_MESSAGE_TYPES = new Set([
  "clear-cache",
  "cache-clear",
  "clear-caches",
  "clear-browser-cache",
  "clear-all-caches",
])
const CLEAR_SHELL_MESSAGE_TYPES = new Set([
  "clear-shell-cache",
])
const CLEAR_PACKAGE_MESSAGE_TYPES = new Set([
  "clear-package-cache",
  "clear-package-assets",
  "sign-out",
  "signout",
  "signed-out",
  "logout",
])
const TUNNEL_MODE_CACHE = "yuki-tunnel-mode"
const TUNNEL_MODE_KEY = "/__kiko-tunnel-mode"
const TUNNEL_REQUEST_TIMEOUT_MS = 60000
let tunnelMode
let tunnelModeLoad = null

function isTunnelApiPath(pathname) {
  return pathname.startsWith("/api/") && !pathname.startsWith("/api/control/")
}

async function loadTunnelMode() {
  try {
    const cache = await caches.open(TUNNEL_MODE_CACHE)
    const stored = await cache.match(TUNNEL_MODE_KEY)
    const on = stored ? (await stored.text()) === "1" : false
    if (tunnelMode === undefined) tunnelMode = on
  } catch {
    if (tunnelMode === undefined) tunnelMode = false
  }
}

function ensureTunnelMode() {
  if (tunnelMode !== undefined) return Promise.resolve(tunnelMode === true)
  if (tunnelModeLoad === null) {
    tunnelModeLoad = loadTunnelMode().finally(() => {
      tunnelModeLoad = null
    })
  }
  return tunnelModeLoad.then(() => tunnelMode === true)
}

async function persistTunnelMode(on) {
  try {
    const cache = await caches.open(TUNNEL_MODE_CACHE)
    await cache.put(TUNNEL_MODE_KEY, new Response(on ? "1" : "0"))
  } catch {}
}

function requestHeaders(request) {
  const headers = []
  try {
    if (request.headers && typeof request.headers.forEach === "function") {
      request.headers.forEach((value, key) => headers.push([key, value]))
    }
  } catch {}
  return headers
}

async function pickTunnelClient(clientId) {
  if (clientId && typeof self.clients.get === "function") {
    const client = await self.clients.get(clientId)
    if (client && client.type === "window") return client
  }
  if (typeof self.clients.matchAll !== "function") return null
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  return windows && windows.length > 0 ? windows[0] : null
}

function isBinaryChunk(value) {
  return (
    Object.prototype.toString.call(value) === "[object ArrayBuffer]" ||
    (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(value))
  )
}

function parseTunnelReplyHead(data) {
  const status = typeof data.status === "number" && data.status >= 200 && data.status <= 599 ? data.status : 502
  const statusText = typeof data.statusText === "string" ? data.statusText : ""
  const headers = []
  if (Array.isArray(data.headers)) {
    for (const pair of data.headers) {
      if (Array.isArray(pair) && pair.length >= 2) headers.push([String(pair[0]), String(pair[1])])
    }
  }
  return { status, statusText, headers }
}

function requestThroughTunnelClient(client, request, url) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    let headTimer = null
    let inactivityTimer = null
    let streamController = null
    let settled = false
    let finished = false

    const clearHeadTimer = () => {
      if (headTimer !== null) {
        clearTimeout(headTimer)
        headTimer = null
      }
    }
    const clearTimers = () => {
      clearHeadTimer()
      if (inactivityTimer !== null) {
        clearTimeout(inactivityTimer)
        inactivityTimer = null
      }
    }
    const settleReject = (error) => {
      if (settled) return
      settled = true
      finished = true
      clearTimers()
      channel.port1.onmessage = null
      reject(error)
    }
    const failStream = (error) => {
      if (finished) return
      finished = true
      clearTimers()
      if (streamController) {
        try {
          streamController.error(error)
        } catch {}
      }
    }
    const resetInactivityTimer = () => {
      if (inactivityTimer !== null) clearTimeout(inactivityTimer)
      inactivityTimer = setTimeout(() => {
        inactivityTimer = null
        failStream(new Error("tunnel stream timed out"))
      }, TUNNEL_REQUEST_TIMEOUT_MS)
    }
    const isNullBody = (status) => request.method === "HEAD" || status === 204 || status === 205 || status === 304

    headTimer = setTimeout(() => {
      headTimer = null
      settleReject(new Error("tunnel request timed out"))
    }, TUNNEL_REQUEST_TIMEOUT_MS)

    channel.port1.onmessage = (event) => {
      const data = event.data
      if (!settled) {
        clearHeadTimer()
        if (!data || typeof data !== "object") {
          settleReject(new Error("invalid tunnel reply"))
          return
        }
        if (data.error) {
          settleReject(new Error(String(data.error)))
          return
        }
        const head = parseTunnelReplyHead(data)
        if (data.head === true) {
          settled = true
          if (isNullBody(head.status)) {
            finished = true
            try {
              resolve(new Response(null, { status: head.status, statusText: head.statusText, headers: head.headers }))
            } catch (error) {
              reject(error)
            }
            return
          }
          try {
            const stream = new ReadableStream({
              start(controller) {
                streamController = controller
              },
              cancel() {
                finished = true
                clearTimers()
                try {
                  channel.port1.postMessage({ cancel: true })
                } catch {}
              },
            })
            resolve(new Response(stream, { status: head.status, statusText: head.statusText, headers: head.headers }))
          } catch (error) {
            reject(error)
            return
          }
          resetInactivityTimer()
          return
        }
        // An older page answers in one message with the whole body.
        finished = true
        try {
          resolve(
            new Response(isNullBody(head.status) ? null : (data.body ?? null), {
              status: head.status,
              statusText: head.statusText,
              headers: head.headers,
            }),
          )
        } catch (error) {
          reject(error)
        }
        return
      }
      if (finished) return
      if (!data || typeof data !== "object") {
        failStream(new Error("invalid tunnel reply"))
        return
      }
      if (data.error) {
        failStream(new Error(String(data.error)))
        return
      }
      if (data.done === true) {
        finished = true
        clearTimers()
        if (streamController) {
          try {
            streamController.close()
          } catch {}
        }
        return
      }
      if (data.chunk !== undefined && isBinaryChunk(data.chunk)) {
        if (streamController) {
          try {
            const view = ArrayBuffer.isView(data.chunk)
              ? new Uint8Array(data.chunk.buffer, data.chunk.byteOffset, data.chunk.byteLength)
              : new Uint8Array(data.chunk)
            if (view.byteLength > 0) streamController.enqueue(view)
          } catch {}
        }
        resetInactivityTimer()
      }
    }
    try {
      client.postMessage(
        { type: "kiko-tunnel-fetch", url: url.href, method: request.method, headers: requestHeaders(request), stream: true },
        [channel.port2],
      )
    } catch (error) {
      settleReject(error)
    }
  })
}

function tunnelRequiredResponse() {
  return new Response(JSON.stringify({ ok: false, error: "tunnel_required" }), {
    status: 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

async function tunnelFetchThroughClient(event, request, url) {
  try {
    const client = await pickTunnelClient(event.clientId)
    if (!client) return new Response("Tunnel unavailable", { status: 503 })
    return await requestThroughTunnelClient(client, request, url)
  } catch {
    return new Response("Tunnel request failed", { status: 502 })
  }
}

async function networkFetch(event, request) {
  const url = new URL(request.url)
  const on = await ensureTunnelMode()
  if (on && isTunnelApiPath(url.pathname)) return tunnelFetchThroughClient(event, request, url)
  return fetch(request)
}

// A worker restarted after the page set tunnel mode reads it back from Cache Storage; until it finishes an
// unknown mode is treated as off, and the page also posts the mode on every boot and controller change.
void ensureTunnelMode()

function isStaticAssetPath(pathname) {
  return STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

function isImmutablePackageAssetPath(pathname) {
  const match = PACKAGE_ASSET_PATH_RE.exec(pathname)
  return match !== null && PACKAGE_VERSION_SEGMENT_RE.test(match[2])
}

function isImmutableUserFileRequest(request, pathname) {
  return IMMUTABLE_USER_FILE_PATH_RE.test(pathname) && !request.headers?.get?.("range")
}

async function clearPackageCache() {
  await Promise.all([caches.delete(PACKAGE_CACHE), caches.delete(USER_FILES_CACHE)])
}

async function cacheFirstUserFile(event, request, key) {
  const cache = await caches.open(USER_FILES_CACHE)
  const cached = await cache.match(key)
  if (cached) return cached
  const response = await networkFetch(event, request)
  if (response.status === 401 || response.status === 403) {
    event.waitUntil(caches.delete(USER_FILES_CACHE))
    return response
  }
  if (response.ok && response.status === 200) {
    const len = Number(response.headers.get("content-length") || 0)
    if (!Number.isFinite(len) || len <= MAX_CACHED_USER_FILE_BYTES) {
      const copy = response.clone()
      event.waitUntil(cache.put(key, copy).catch(() => {}))
    }
  }
  return response
}

async function clearShellCaches() {
  const names = await caches.keys()
  await Promise.all(
    names
      .filter((name) => name.startsWith(SHELL_CACHE_PREFIX))
      .map((name) => caches.delete(name)),
  )
}

async function clearAllCaches() {
  const names = await caches.keys()
  await Promise.all(
    names
      .filter((name) => name.startsWith("yuki-"))
      .map((name) => caches.delete(name)),
  )
}

async function cacheFirst(cacheName, request, key, event) {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(key)
  if (cached) return cached
  const response = await networkFetch(event, request)
  if (response.ok) {
    try {
      await cache.put(key, response.clone())
    } catch {}
  }
  return response
}

function isCacheableShellResponse(response) {
  if (!response || !response.ok || response.type !== "basic") return false
  const contentType = response.headers.get("content-type") || ""
  return contentType.toLowerCase().includes("text/html")
}

function isCacheableAssetResponse(response) {
  if (!response || !response.ok) return false
  const contentType = (response.headers.get("content-type") || "").toLowerCase()
  return !contentType.includes("text/html")
}

async function cacheShellResponse(response) {
  if (!isCacheableShellResponse(response)) return
  const copy = response.clone()
  await writeValidatedShellResponse(copy)
}

async function writeValidatedShellResponse(copy) {
  try {
    if (ENTRY_ASSET) {
      const html = await copy.clone().text()
      // Never poison an old build's SHELL_CACHE with a newer deploy's index.html whose hashed chunks aren't in this build.
      if (!html.includes(ENTRY_ASSET)) {
        if (self.registration?.update) void self.registration.update().catch(() => {})
        return
      }
    }
    const cache = await caches.open(SHELL_CACHE)
    await cache.put(SHELL_PATH, copy)
  } catch {}
}

async function fetchWithTimeout(input, init, timeoutMs) {
  if (typeof AbortController !== "function" || typeof setTimeout !== "function") return fetch(input, init)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function revalidateShell(event, request) {
  try {
    const preloaded = event.preloadResponse
      ? await event.preloadResponse.catch(() => undefined)
      : undefined
    const response =
      preloaded ||
      (await fetchWithTimeout(request, { cache: "no-cache" }, NAV_NETWORK_TIMEOUT_MS))
    if (isCacheableShellResponse(response)) {
      await writeValidatedShellResponse(response.clone())
    }
  } catch {}
}

async function handleNavigation(event, request) {
  const cached = await caches.match(SHELL_PATH, { cacheName: SHELL_CACHE })
  if (cached) {
    // Paint from the cached shell immediately; the background revalidation updates the
    // cache for the next reload (or asks a newer service worker to take over).
    event.waitUntil(revalidateShell(event, request))
    return cached
  }
  try {
    const preloaded = event.preloadResponse
      ? await event.preloadResponse.catch(() => undefined)
      : undefined
    const response =
      preloaded ||
      (await fetchWithTimeout(request, { cache: "no-cache" }, NAV_NETWORK_TIMEOUT_MS))
    if (isCacheableShellResponse(response)) {
      event.waitUntil(writeValidatedShellResponse(response.clone()))
    }
    return response
  } catch {
    return Response.error()
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable()
      const names = await caches.keys()
      await Promise.all(
        names
          .filter(
            (name) =>
              (name.startsWith(SHELL_CACHE_PREFIX) && name !== SHELL_CACHE) ||
              (name.startsWith(STATIC_CACHE_PREFIX) && name !== STATIC_CACHE),
          )
          .map((name) => caches.delete(name)),
      )
      await self.clients.claim()
    })(),
  )
})

// A page loads its chunks before this worker controls it; once it does, keep them so the next visit reads them from here.
self.addEventListener("message", (event) => {
  const data = event.data
  const type = data && typeof data === "object" ? data.type : undefined
  if (typeof type === "string" && CLEAR_ALL_MESSAGE_TYPES.has(type)) {
    event.waitUntil(clearAllCaches())
    return
  }
  if (typeof type === "string" && CLEAR_SHELL_MESSAGE_TYPES.has(type)) {
    event.waitUntil(clearShellCaches())
    return
  }
  if (typeof type === "string" && CLEAR_PACKAGE_MESSAGE_TYPES.has(type)) {
    event.waitUntil(clearPackageCache())
    return
  }
  if (type === "kiko-tunnel-mode") {
    tunnelMode = data.on === true
    event.waitUntil(persistTunnelMode(tunnelMode))
    return
  }
  if (type !== "loaded-assets" || !Array.isArray(data.urls)) return
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE)
      const paths = new Set(
        data.urls
          .map((href) => new URL(href, self.location.origin))
          .filter((url) => url.origin === self.location.origin && url.pathname.startsWith("/assets/"))
          .map((url) => url.pathname),
      )
      await Promise.all(
        [...paths].map(async (path) => {
          if (await cache.match(path)) return
          const response = await fetch(path).catch(() => null)
          if (isCacheableAssetResponse(response)) await cache.put(path, response)
        }),
      )
    })(),
  )
})

self.addEventListener("fetch", (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // Signing out or disconnecting/switching the backend ends the session that authorized cached
  // package assets; drop the shared bucket before the next user or backend reads from it.
  if (
    (request.method === "POST" && url.pathname === SIGN_OUT_PATH) ||
    (request.method === "DELETE" && url.pathname === BACKEND_CONTROL_PATH)
  ) {
    event.waitUntil(clearPackageCache())
    return
  }
  if (request.method === "HEAD") {
    if (isTunnelApiPath(url.pathname)) {
      if (tunnelMode === true) {
        event.respondWith(tunnelFetchThroughClient(event, request, url))
      } else if (tunnelMode === undefined) {
        // The first request that wakes an idle worker must wait for the stored flag before choosing a path.
        event.respondWith(
          ensureTunnelMode().then((on) => (on ? tunnelFetchThroughClient(event, request, url) : fetch(event.request))),
        )
      }
    }
    return
  }
  if (request.method !== "GET") {
    if (isTunnelApiPath(url.pathname)) {
      if (tunnelMode === true) {
        event.respondWith(tunnelRequiredResponse())
      } else if (tunnelMode === undefined) {
        event.respondWith(ensureTunnelMode().then((on) => (on ? tunnelRequiredResponse() : fetch(event.request))))
      }
    }
    return
  }

  if (isImmutablePackageAssetPath(url.pathname)) {
    event.respondWith(cacheFirst(PACKAGE_CACHE, request, url.href, event))
    return
  }
  if (isImmutableUserFileRequest(request, url.pathname)) {
    event.respondWith(cacheFirstUserFile(event, request, url.href))
    return
  }
  if (isTunnelApiPath(url.pathname)) {
    if (tunnelMode === true) {
      event.respondWith(tunnelFetchThroughClient(event, request, url))
    } else if (tunnelMode === undefined) {
      event.respondWith(
        ensureTunnelMode().then((on) => (on ? tunnelFetchThroughClient(event, request, url) : fetch(event.request))),
      )
    }
    return
  }
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/s/") ||
    url.pathname.startsWith("/slate-runtime/")
  ) {
    return
  }

  if (isStaticAssetPath(url.pathname)) {
    event.respondWith(cacheFirst(STATIC_CACHE, request, url.href, event))
    return
  }

  if (request.mode === "navigate" && url.pathname !== SERVICE_WORKER_PATH) {
    event.respondWith(handleNavigation(event, request))
    return
  }

  // Hashed assets never change: serve them from this build's cache, and keep any fetched one (the lazy shell and
  // thread chunks) so the next offline reload has them too.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE)
        const cached = await cache.match(request)
        if (cached) return cached
        const response = await fetch(request)
        if (isCacheableAssetResponse(response)) event.waitUntil(cache.put(request, response.clone()))
        return response
      })(),
    )
  }
})
`
