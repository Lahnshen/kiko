/**
 * Screenshots of the sidebar's channel icons and the icon & color picker, from a seeded cache with no backend.
 *   node apps/web/e2e/shots.ts --origin http://localhost:8801 --out <dir> --label after
 */
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { closeAll, makeEnv } from "./harness.ts"

const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name)
  return at >= 0 ? process.argv[at + 1]! : fallback
}
const origin = arg("--origin", "http://localhost:8801")
const out = arg("--out", "/tmp/kiko-shots")
const label = arg("--label", "shot")
mkdirSync(out, { recursive: true })

/** Mirrors the operator's reference sidebar: folder sections with pinned and unpinned threads, then recents. */
const channels: ReadonlyArray<{ readonly title: string; readonly icon?: string; readonly tone?: string; readonly folder?: string; readonly pinned?: boolean }> = [
  { title: "basehub daily posts", icon: "megaphone", tone: "sage", folder: "Base", pinned: true },
  { title: "AlonBase threads", icon: "brain", tone: "ochre", folder: "Base", pinned: true },
  { title: "base insider news", icon: "globe", tone: "sky", folder: "Base" },
  { title: "Robinhood earnings", icon: "chart-line-up", tone: "sage", folder: "Robinhood", pinned: true },
  { title: "Robinhood app review", folder: "Robinhood" },
  { title: "Design tokens", icon: "palette", tone: "rose", folder: "Design", pinned: true },
  { title: "Design crits", folder: "Design" },
  { title: "weekly posts", icon: "star", tone: "plum" },
  { title: "mascot" },
  { title: "weekly recap" },
  { title: "base insider news" },
  { title: "october x analytics" },
]
const sections = [
  { name: "Base", tint: "green" },
  { name: "Robinhood", tint: "blue" },
  { name: "Design", tint: "rose" },
]
const now = Date.now()
const snapshot = {
  v: 1,
  schemaVersion: 5,
  savedAt: now,
  sessions: channels.map((channel, index) => ({ id: `chan-${index}`, title: channel.title, updatedAt: now - index * 60_000, icon: channel.icon ?? null, tone: channel.tone ?? null, preview: "" })),
}

const env = await makeEnv(origin)
const session = await env.open({
  host: "https://kiko.test",
  setup: async (context) => {
    await context.addInitScript((value) => {
      localStorage.setItem("kiko.onboarding.done.v1", "1")
      localStorage.setItem("kiko.sidebar.sections.v1", value.sections)
      localStorage.setItem("kiko:l0:v2", value.snapshot)
    }, { snapshot: JSON.stringify(snapshot), sections: JSON.stringify(sections) })
  },
})
const { page } = session
await page.setViewportSize({ width: 1280, height: 800 })
// Pinned channels show their icon in the sidebar; they come from the IndexedDB cache the app boots from.
await page.waitForLoadState("load")
await page.evaluate(
  (rows) =>
    new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("tock", 5)
      open.onupgradeneeded = () => {
        for (const store of ["sessions", "meta", "outbox", "drafts", "thread_entries"]) open.result.createObjectStore(store, store === "sessions" ? { keyPath: "id" } : undefined)
        open.result.createObjectStore("thread_meta", { keyPath: "sessionId" })
      }
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const tx = open.result.transaction(["sessions", "meta"], "readwrite")
        for (const row of rows) tx.objectStore("sessions").put(row)
        tx.objectStore("meta").put(5, "schemaVersion")
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      }
    }),
  channels.map((channel, index) => ({
    id: `chan-${index}`,
    title: channel.title,
    preview: "",
    messageCount: 3,
    updatedAt: now - index * 60_000,
    busy: false,
    needs: null,
    needsKind: null,
    meta: {
      title: channel.title,
      icon: channel.icon ?? null,
      tone: channel.tone ?? null,
      pinned: channel.pinned ?? false,
      pinnedAt: channel.pinned ? now - index : null,
      folder: channel.folder ?? null,
      unread: false,
    },
  })),
)
await page.reload()
await page.getByText("basehub daily posts").first().waitFor({ timeout: 15_000 })
// The reference shows Robinhood and Design collapsed, with their child counts.
for (const folder of ["Robinhood", "Design"]) await page.getByText(folder, { exact: true }).first().click()
await page.mouse.move(900, 400)
await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
await page.waitForTimeout(800)
await page.locator("aside").first().screenshot({ path: join(out, `sidebar-${label}.png`) })
await page.screenshot({ path: join(out, `app-${label}.png`) })
await page.getByText("basehub daily posts").first().click({ button: "right" })
await page.getByText("Icon & color…").click()
await page.getByRole("dialog").waitFor()
await page.waitForTimeout(500)
await page.getByRole("dialog").screenshot({ path: join(out, `icon-picker-${label}.png`) })
console.log("wrote", join(out, `sidebar-${label}.png`), join(out, `icon-picker-${label}.png`))
await closeAll()
