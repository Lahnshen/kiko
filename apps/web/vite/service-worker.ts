import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Plugin } from "vite"
import type { BootClosureReport } from "./build-guards"

/**
 * Writes dist/sw.js with this build's id and its shell: the document at `/` (Workers assets redirects `/index.html`
 * there, and Chromium refuses a redirected response for a navigation), the boot closure (JS and CSS) and the Latin font face. The worker precaches the shell, serves navigations from the network with navigation
 * preload and falls back to the cached shell offline (Phase 5).
 */
export function serviceWorker(options: { readonly buildId: string; readonly reportFile: string; readonly outDir: string }): Plugin {
  return {
    name: "kiko:service-worker",
    apply: "build",
    closeBundle() {
      const report = JSON.parse(readFileSync(options.reportFile, "utf8")) as BootClosureReport
      const font = readFileSync(join(options.outDir, "index.html"), "utf8").match(/\/assets\/allo-latin-[\w-]+\.woff2/)?.[0]
      const shell = ["/", ...report.files.map((file) => `/${file}`), ...(font ? [font] : [])]
      writeFileSync(
        join(options.outDir, "sw.js"),
        WORKER.replace("__BUILD_ID__", JSON.stringify(options.buildId)).replace("__SHELL__", JSON.stringify(shell)),
      )
    },
  }
}

const WORKER = `// Yuki's service worker, generated per build by vite/service-worker.ts. Precaches the app shell, serves navigations
// with navigation preload and falls back to the cached shell when the network is gone. /api requests pass through.
const BUILD = __BUILD_ID__
const SHELL = __SHELL__
const CACHE = \`yuki-shell-\${BUILD}\`

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable()
      const names = await caches.keys()
      await Promise.all(names.filter((name) => name.startsWith("yuki-shell-") && name !== CACHE).map((name) => caches.delete(name)))
      await self.clients.claim()
    })(),
  )
})

// A page loads its chunks before this worker controls it; once it does, keep them so the next visit reads them from here.
self.addEventListener("message", (event) => {
  if (event.data?.type !== "loaded-assets" || !Array.isArray(event.data.urls)) return
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      const paths = new Set(
        event.data.urls
          .map((href) => new URL(href, self.location.origin))
          .filter((url) => url.origin === self.location.origin && url.pathname.startsWith("/assets/"))
          .map((url) => url.pathname),
      )
      await Promise.all(
        [...paths].map(async (path) => {
          if (await cache.match(path)) return
          const response = await fetch(path).catch(() => null)
          if (response?.ok) await cache.put(path, response)
        }),
      )
    })(),
  )
})

self.addEventListener("fetch", (event) => {
  const request = event.request
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const preloaded = await event.preloadResponse
          return preloaded || (await fetch(request))
        } catch {
          const shell = await caches.match("/", { cacheName: CACHE })
          return shell || Response.error()
        }
      })(),
    )
    return
  }

  // Hashed assets never change: serve them from this build's cache, and keep any fetched one (the lazy shell and
  // thread chunks) so the next offline reload has them too.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE)
        const cached = await cache.match(request)
        if (cached) return cached
        const response = await fetch(request)
        if (response.ok) event.waitUntil(cache.put(request, response.clone()))
        return response
      })(),
    )
  }
})
`
