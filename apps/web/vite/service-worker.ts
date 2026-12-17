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
  const response = await fetch(request)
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

async function cacheFirst(cacheName, request, key) {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(key)
  if (cached) return cached
  const response = await fetch(request)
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
  if (request.method !== "GET") return

  if (isImmutablePackageAssetPath(url.pathname)) {
    event.respondWith(cacheFirst(PACKAGE_CACHE, request, url.href))
    return
  }
  if (isImmutableUserFileRequest(request, url.pathname)) {
    event.respondWith(cacheFirstUserFile(event, request, url.href))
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
    event.respondWith(cacheFirst(STATIC_CACHE, request, url.href))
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
