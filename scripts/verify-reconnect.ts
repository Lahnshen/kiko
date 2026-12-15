/**
 * The reconnect path, end to end on a real backend: the app's socket drops mid-session, the backend changes while the
 * app cannot reach it, and once the app reconnects it shows the change without a reload.
 *   node scripts/verify-reconnect.ts [--app <web dist>] [--state <dir>] [--split] (build apps/server first for --split)
 */
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WebSocketRoute } from "playwright"
import { assert, closeAll, expectText, gatewayTo, makeEnv, seedLocalStorage } from "../apps/web/e2e/harness.ts"

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : undefined
}
const here = new URL("..", import.meta.url).pathname
const app = flag("app") ?? join(here, "apps/web/dist")
const state = flag("state") ?? mkdtempSync(join(tmpdir(), "kiko-reconnect-"))
const PORT = 8804
const ORIGIN = `http://127.0.0.1:${PORT}`
const KEY = "r".repeat(64)
const PROTOCOLS = ["kiko.v4", `kiko.auth.${Buffer.from(KEY).toString("base64url")}`]

const backend = {
  backendOrigin: ORIGIN,
  cfAccountId: "acct-local",
  cfSubdomain: "local",
  workerName: "yuki",
  r2Enabled: false,
  maxFileBytes: 4_194_304,
  deployedVersion: "0.3.0",
  latestVersion: "0.3.0",
  updateAvailable: false,
  updatedAt: 1,
}

const config = process.argv.includes("--split") ? ["--config", "wrangler.split.jsonc"] : []
const serve = (): ChildProcess =>
  spawn("npx", ["wrangler", "dev", ...config, "--port", String(PORT), "--ip", "127.0.0.1", "--var", `KIKO_ACCESS_KEY:${KEY}`, "--persist-to", state], {
    cwd: join(here, "apps/server"),
    detached: true,
    stdio: "ignore",
  })

const health = async () => fetch(`${ORIGIN}/api/v1/health`).then((res) => res.ok, () => false)

const healthy = async (ms = 90_000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await health()) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`no backend answered on ${ORIGIN} within ${ms} ms`)
}

const stop = async (child: ChildProcess) => {
  if (child.pid) process.kill(-child.pid, "SIGTERM")
  while (await health()) await new Promise((resolve) => setTimeout(resolve, 200))
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const chatId = () => {
  let time = Date.now()
  let head = ""
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[time % 32]! + head
    time = Math.floor(time / 32)
  }
  let tail = ""
  for (let i = 0; i < 16; i++) tail += CROCKFORD[Math.floor(Math.random() * 32)]!
  return `chat_${head}${tail}`
}

const rpc = (tag: string, payload: unknown) =>
  new Promise<unknown>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, PROTOCOLS)
    const deadline = setTimeout(() => {
      reject(new Error(`${tag}: timed out`))
      socket.close()
    }, 20_000)
    socket.addEventListener("close", () => {
      clearTimeout(deadline)
      reject(new Error(`${tag}: closed before replying`))
    })
    socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload })))
    socket.addEventListener("message", (event) => {
      const frames = [JSON.parse(String(event.data))].flat() as Array<{ _tag: string; requestId?: string; exit?: { _tag: string; value?: unknown } }>
      const exit = frames.find((frame) => frame._tag === "Exit" && frame.requestId === "1")
      if (!exit) return
      socket.close()
      if (exit.exit?._tag === "Success") resolve(exit.exit.value)
      else reject(new Error(`${tag} failed: ${JSON.stringify(exit.exit)}`))
    })
    socket.addEventListener("error", () => reject(new Error(`${tag}: the socket failed`)))
  })

const sessionCookie = [
  { name: "__session", value: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "user_ret", exp: 1 })).toString("base64url")}.sig`, domain: "app.kiko.works", path: "/" },
  { name: "__client_uat", value: "1765400000", domain: "app.kiko.works", path: "/" },
]
const fakeClerk = readFileSync(join(here, "apps/web/e2e/fake-clerk.js"), "utf8")

const running = serve()
try {
  await healthy()
  const threadId = chatId()
  await rpc("session.create", { threadId })
  await rpc("thread.update", { threadId, title: "Lisbon trip" })

  let held = false
  const sockets: WebSocketRoute[] = []
  const env = await makeEnv(`file:${app}`)
  const session = await env.open({
    setup: async (context) => {
      await context.addCookies(sessionCookie)
      await seedLocalStorage({
        "kiko.backend.config.v1": JSON.stringify({ ...backend, clerkUserId: "user_ret" }),
        "kiko.onboarding.done.v1.user_ret": "1",
        "kiko.onboarding.done.v1": "1",
      })(context)
      await context.route(/clerk\.browser\.js/, (route) => route.fulfill({ contentType: "application/javascript", body: fakeClerk }))
      await context.route(/^https:\/\/clerk\.kiko\.works\/v1\//, (route) => route.abort())
      await context.route(/\/api\/control\/health$/, (route) =>
        route.fulfill({ json: { webBuildId: null, latestServerVersion: "0.3.0", cfOAuthClientId: "local", cfOAuthRedirectUri: "https://app.kiko.works/connect/callback" } }),
      )
      await context.route(/\/api\/control\/backend$/, (route) => route.fulfill({ json: { connected: true, backend } }))
      await gatewayTo(context, ORIGIN, KEY, {
        admit: (socket) => {
          if (held) {
            void socket.close({ code: 1006 })
            return false
          }
          sockets.push(socket)
          return true
        },
      })
    },
  })
  const { page } = session
  await expectText(session, "Lisbon trip", 20_000)
  console.log("PASS the app lists the backend's thread")

  held = true
  for (const socket of sockets) await socket.close({ code: 1006 })
  await page.getByText(/Reconnecting|live connection dropped/i).first().waitFor({ timeout: 15_000 })
  console.log("PASS the dropped socket shows the reconnecting state")

  await rpc("thread.update", { threadId, title: "Lisbon and Porto" })
  console.log("changed the thread's title on the backend while the app was disconnected")

  held = false
  const retry = page.getByRole("button", { name: "Retry now" }).first()
  if (await retry.isVisible().catch(() => false)) await retry.click()
  await page.getByText("Lisbon and Porto").first().waitFor({ timeout: 20_000 })
  assert(!(await page.getByText("Lisbon trip", { exact: true }).first().isVisible().catch(() => false)), "the old title is still shown")
  console.log("PASS after reconnecting the app shows the change made while it was disconnected")
} finally {
  await closeAll()
  await stop(running).catch(() => undefined)
}
