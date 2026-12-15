/**
 * C1 way out, end to end: this branch's app against a backend still on the previous protocol shows the update screen,
 * its "Update backend" posts the control plane's in-place redeploy, and the app lands connected on the new backend.
 * The redeploy is played locally: the old checkout's server stops and this checkout's starts on the same port and the
 * same Durable Object state. The control plane's half (the deploy reaching a real Worker) is the canary's.
 *   node scripts/verify-protocol-upgrade.ts --old <checkout on the previous protocol> [--app <web dist>] [--state <dir>]
 */
import { spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, closeAll, expectText, gatewayTo, makeEnv, seedLocalStorage } from "../apps/web/e2e/harness.ts"

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : undefined
}
const here = new URL("..", import.meta.url).pathname
const oldTree = flag("old")
if (oldTree === undefined) throw new Error("--old <checkout on the previous protocol> is required")
const app = flag("app") ?? join(here, "apps/web/dist")
const state = flag("state") ?? mkdtempSync(join(tmpdir(), "kiko-proto-"))
const PORT = 8802
const ORIGIN = `http://127.0.0.1:${PORT}`
const KEY = "k".repeat(64)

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

const serve = (tree: string): ChildProcess =>
  spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--var", `KIKO_ACCESS_KEY:${KEY}`, "--persist-to", state], {
    cwd: join(tree, "apps/server"),
    detached: true,
    stdio: "ignore",
  })

const health = async (): Promise<{ protocol: number } | null> =>
  fetch(`${ORIGIN}/api/v1/health`).then((res) => res.json() as Promise<{ protocol: number }>, () => null)

const healthy = async (ms = 90_000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const answer = await health()
    if (answer) return answer
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`no backend answered on ${ORIGIN} within ${ms} ms`)
}

const stop = async (child: ChildProcess) => {
  if (child.pid) process.kill(-child.pid, "SIGTERM")
  while (await health()) await new Promise((resolve) => setTimeout(resolve, 200))
}

const sessionCookie = [
  { name: "__session", value: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: "user_ret", exp: 1 })).toString("base64url")}.sig`, domain: "app.kiko.works", path: "/" },
  { name: "__client_uat", value: "1765400000", domain: "app.kiko.works", path: "/" },
]
const fakeClerk = readFileSync(join(here, "apps/web/e2e/fake-clerk.js"), "utf8")

let running = serve(oldTree)
try {
  const before = await healthy()
  console.log(`old backend on ${ORIGIN}: protocol ${before.protocol}`)
  const deploys: unknown[] = []
  const frames: string[] = []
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
      await gatewayTo(context, ORIGIN, KEY, { frames })
      await context.route(/\/api\/control\/cloudflare\/deploy$/, async (route) => {
        deploys.push(route.request().postDataJSON())
        await stop(running)
        running = serve(here)
        const after = await healthy()
        console.log(`redeployed backend on ${ORIGIN}: protocol ${after.protocol}`)
        await route.fulfill({ json: { ok: true, backend } })
      })
    },
  })

  await expectText(session, "Your backend needs an update", 20_000)
  console.log("PASS the app refuses the old backend with the update screen")
  await session.page.getByRole("button", { name: "Update backend" }).first().click()
  await session.page.getByText("Your backend needs an update").first().waitFor({ state: "hidden", timeout: 120_000 })
  const deadline = Date.now() + 30_000
  while (!frames.some((frame) => frame.includes("events.subscribed")) && Date.now() < deadline) await session.page.waitForTimeout(250)
  assert(deploys.length === 1, `expected one redeploy request, saw ${deploys.length}`)
  assert(JSON.stringify(deploys[0]).includes('"accountId":"acct-local"') && JSON.stringify(deploys[0]).includes('"workerName":"yuki"'), `the redeploy names another Worker: ${JSON.stringify(deploys[0])}`)
  assert((await health())?.protocol === 4, "the backend after the update does not speak protocol 4")
  assert(frames.some((frame) => frame.includes("events.subscribed")), "the app never received events.subscribed from the updated backend")
  console.log(`PASS "Update backend" redeployed ${JSON.stringify(deploys[0])} and the app is live on protocol 4 (events.subscribed received)`)
} finally {
  await closeAll()
  await stop(running).catch(() => undefined)
}
