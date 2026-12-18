#!/usr/bin/env bun
/**
 * End-to-end smoke test for Kiko's installers, wrapper and self-update on macOS, Linux and Windows (CI:
 * .github/workflows/selfhost-platforms.yml). It packs the bundle, serves it like app.kiko.works does, installs it
 * without a pairing code or background service into a scratch KIKO_HOME, runs a command on "this computer", then
 * updates it from the local "web app" to a higher version and checks the new bundle is running.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnSyncOptionsWithStringEncoding } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const WINDOWS = process.platform === "win32"
const HERE = dirname(fileURLToPath(import.meta.url))
const SELFHOST_DIR = resolve(HERE, "..")
const REPO_ROOT = resolve(SELFHOST_DIR, "../..")
const SERVER_BUILD = join(REPO_ROOT, "apps/server/.split-dist/index.js")
const PACK_SCRIPT = join(SELFHOST_DIR, "scripts/pack.ts")
const ARCHIVE = "kiko-selfhost.tar.gz"
const HEALTH_TIMEOUT_MS = 90_000
const UPDATE_TIMEOUT_MS = 120_000

class StepFailure extends Error {}

const baseDir = mkdtempSync(join(tmpdir(), "kiko-install-smoke-"))
const packDir = join(baseDir, "pack")
const updatePackDir = join(baseDir, "pack-update")
const kikoHome = join(baseDir, "kiko-home")
const userHome = join(baseDir, "user-home")
const workDir = join(baseDir, "work")
mkdirSync(userHome, { recursive: true })

let wrapperPath = ""
let runnerOrigin = ""
let accessKey = ""
let initialVersion = ""
let wrapperChild: ChildProcess | null = null
let wrapperOutput = ""
let activePackDir = packDir
let activeOrigin = ""
let packServer: ReturnType<typeof Bun.serve> | null = null

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function redact(text: string): string {
  let out = text.replace(/Access key:\s+\S+/g, "Access key: [redacted]")
  if (accessKey !== "") out = out.split(accessKey).join("[redacted]")
  return out
}

/** The test runner's environment, without this machine's own Kiko settings or secrets. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (name.toUpperCase().startsWith("KIKO_")) continue
    if (name === "VAULT_MASTER_KEY") continue
    env[name] = value
  }
  return { ...env, ...extra }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function tarExecutable(): string {
  if (!WINDOWS) return "tar"
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
}

function runChecked(file: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding = {}): void {
  const result = spawnSync(file, [...args], { ...options, stdio: "inherit" })
  if (result.error) throw new Error(`${file} could not start: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`${file} ${args.join(" ")} exited with ${result.status ?? result.signal ?? "no status"}`)
}

function runCaptured(
  file: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(file, [...args], { ...options, encoding: "utf8" })
  if (result.error) throw new Error(`${file} could not start: ${result.error.message}`)
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

/** Streams a command's output without blocking the event loop, so the local pack server can keep answering. */
function runStreaming(file: string, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(file, [...args], { ...options, stdio: ["ignore", "inherit", "inherit"], windowsHide: WINDOWS })
    child.once("error", rejectRun)
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun()
      else rejectRun(new Error(`${file} exited with ${code ?? signal ?? "no status"}`))
    })
  })
}

function readEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {}
  if (!existsSync(path)) return values
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#")) continue
    const at = line.indexOf("=")
    if (at < 1) continue
    const key = line.slice(0, at).trim()
    let value = line.slice(at + 1).trim()
    if (value.length >= 2) {
      const first = value.slice(0, 1)
      const last = value.slice(-1)
      if ((first === "'" && last === "'") || (first === '"' && last === '"')) value = value.slice(1, -1)
    }
    values[key] = value
  }
  return values
}

function startPackServer(): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname
      console.log(`[serve] ${request.method} ${pathname}`)
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("method not allowed", { status: 405 })
      if (pathname === "/install.sh" || pathname === "/install.ps1") {
        const sourcePath = join(activePackDir, pathname.slice(1))
        if (!existsSync(sourcePath)) return new Response("not found", { status: 404 })
        const source = readFileSync(sourcePath, "utf8").replaceAll("__KIKO_APP__", activeOrigin)
        return new Response(request.method === "HEAD" ? null : source, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        })
      }
      if (pathname.startsWith("/selfhost/")) {
        const name = pathname.slice("/selfhost/".length)
        if (name === "" || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
          return new Response("not found", { status: 404 })
        }
        const filePath = join(activePackDir, name)
        if (!existsSync(filePath) || !statSync(filePath).isFile()) return new Response("not found", { status: 404 })
        const bytes = readFileSync(filePath)
        const contentType = name.endsWith(".sha256")
          ? "text/plain; charset=utf-8"
          : name.endsWith(".tar.gz")
            ? "application/gzip"
            : "application/octet-stream"
        return new Response(request.method === "HEAD" ? null : bytes, {
          status: 200,
          headers: { "content-type": contentType, "content-length": String(bytes.length), "cache-control": "no-store" },
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  activeOrigin = `http://127.0.0.1:${server.port}`
  return server
}

async function runStep(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}: ${errorMessage(error)}`)
    throw new StepFailure(name)
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json()
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`expected a JSON object, got HTTP ${response.status}`)
  }
  return parsed as Record<string, unknown>
}

function authHeaders(key: string, json = false): Record<string, string> {
  return { authorization: `Bearer ${key}`, ...(json ? { "content-type": "application/json" } : {}) }
}

function wrapperEnv(): NodeJS.ProcessEnv {
  return cleanEnv({ HOME: userHome, USERPROFILE: userHome, KIKO_COMPUTER: "1" })
}

/** `cmd.exe /d /s /c` with the whole command quoted, so paths with spaces work on Windows. */
function windowsCmdArgs(args: readonly string[]): string[] {
  return ["/d", "/s", "/c", `""${wrapperPath}" ${args.join(" ")}"`]
}

function runWrapperCommand(args: readonly string[], timeout = 60_000) {
  if (WINDOWS) {
    const comspec = process.env.ComSpec ?? "cmd.exe"
    return runCaptured(comspec, windowsCmdArgs(args), {
      env: wrapperEnv(),
      timeout,
      windowsVerbatimArguments: true,
    })
  }
  return runCaptured(wrapperPath, args, { env: wrapperEnv(), timeout })
}

function spawnWrapper(): ChildProcess {
  const env = wrapperEnv()
  let child: ChildProcess
  if (WINDOWS) {
    const comspec = process.env.ComSpec ?? "cmd.exe"
    child = spawn(comspec, windowsCmdArgs(["start"]), {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
  } else {
    // Its own process group so the whole tree can be cleaned up if the wrapper does not stop.
    child = spawn(wrapperPath, ["start"], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  }
  child.stdout?.on("data", (chunk: Buffer) => {
    wrapperOutput += chunk.toString()
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    wrapperOutput += chunk.toString()
  })
  child.on("error", (error) => {
    wrapperOutput += `\nspawn error: ${error.message}\n`
  })
  return child
}

function wrapperExited(): boolean {
  return wrapperChild === null || wrapperChild.exitCode !== null || wrapperChild.signalCode !== null
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => resolveExit(false), timeoutMs)
    child.once("exit", () => {
      clearTimeout(timer)
      resolveExit(true)
    })
  })
}

async function stopRunningWrapper(): Promise<void> {
  const child = wrapperChild
  if (child === null) return
  wrapperChild = null
  if (child.exitCode !== null || child.signalCode !== null) return
  if (WINDOWS) {
    try {
      runWrapperCommand(["stop"], 60_000)
    } catch (error) {
      console.log(`[stop] kiko stop failed: ${errorMessage(error)}`)
    }
    if (await waitForExit(child, 10_000)) return
    if (child.pid !== undefined) {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" })
    }
    if (!(await waitForExit(child, 10_000))) throw new Error("the wrapper did not stop")
    return
  }
  child.kill("SIGTERM")
  if (await waitForExit(child, 20_000)) return
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      // The group is already gone.
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // Already gone.
  }
  if (!(await waitForExit(child, 5_000))) throw new Error("the wrapper did not stop after SIGKILL")
}

async function pollHealth(origin: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  let last = "no answer"
  while (Date.now() < deadline) {
    if (wrapperExited()) {
      throw new Error(`the wrapper exited (${String(wrapperChild?.exitCode)}) before the server was healthy\n${redact(wrapperOutput)}`)
    }
    try {
      const response = await fetch(`${origin}/api/v1/health`, { signal: AbortSignal.timeout(3_000) })
      if (response.status === 200) {
        const body = await readJson(response)
        if (body.ok === true) return body
      }
      last = `HTTP ${response.status}`
    } catch (error) {
      last = errorMessage(error)
    }
    await sleep(500)
  }
  throw new Error(`health did not answer 200 within ${timeoutMs} ms (${last})`)
}

function bumpVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(version)
  if (match === null) return `${version}-update`
  const major = match[1]!
  const minor = match[2]!
  const patch = Number(match[3]!)
  const rest = match[4] ?? ""
  return `${major}.${minor}.${patch + 1}${rest}`
}

function buildUpdatePack(newVersionTarget: (version: string) => void): void {
  const archivePath = join(packDir, ARCHIVE)
  if (!existsSync(archivePath)) throw new Error(`no packed archive at ${archivePath}`)
  mkdirSync(workDir, { recursive: true })
  const tarEnv = { ...process.env, COPYFILE_DISABLE: "1" }
  runChecked(tarExecutable(), ["-xzf", archivePath, "-C", workDir], { cwd: baseDir, env: tarEnv })
  const bundlePath = join(workDir, "kiko", "bundle.json")
  const bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as Record<string, unknown>
  if (typeof bundle.version !== "string") throw new Error("packed bundle.json has no version")
  const newVersion = bumpVersion(bundle.version)
  writeFileSync(bundlePath, `${JSON.stringify({ ...bundle, version: newVersion }, null, 2)}\n`)
  mkdirSync(updatePackDir, { recursive: true })
  const outArchive = join(updatePackDir, ARCHIVE)
  runChecked(tarExecutable(), ["-czf", outArchive, "-C", workDir, "kiko"], { cwd: baseDir, env: tarEnv })
  const digest = createHash("sha256").update(readFileSync(outArchive)).digest("hex")
  writeFileSync(join(updatePackDir, `${ARCHIVE}.sha256`), `${digest}  ${ARCHIVE}\n`)
  for (const file of ["install.sh", "install.ps1"]) {
    const from = join(packDir, file)
    if (existsSync(from)) cpSync(from, join(updatePackDir, file))
  }
  newVersionTarget(newVersion)
}

function dumpFailureOutput(): void {
  if (wrapperOutput.trim() !== "") {
    console.log("\n--- wrapper output (redacted) ---")
    console.log(redact(wrapperOutput))
  }
  const logDir = join(kikoHome, "logs")
  if (!existsSync(logDir)) return
  for (const name of readdirSync(logDir).sort()) {
    const path = join(logDir, name)
    try {
      if (!statSync(path).isFile()) continue
      console.log(`\n--- logs/${name} (redacted) ---`)
      console.log(redact(readFileSync(path, "utf8")))
    } catch (error) {
      console.log(`could not read ${path}: ${errorMessage(error)}`)
    }
  }
}

async function main(): Promise<void> {
  let failed = false
  let updateVersion = ""
  try {
    await runStep("pack self-host bundle", () => {
      if (!existsSync(SERVER_BUILD)) {
        console.log("[build] backend build missing; running bun run --cwd apps/server build")
        runChecked(process.execPath, ["run", "--cwd", "apps/server", "build"], { cwd: REPO_ROOT })
      } else {
        console.log("[pack] using the existing backend build")
      }
      runChecked(process.execPath, [PACK_SCRIPT, "--out", packDir], { cwd: REPO_ROOT })
    })

    await runStep("serve installers and bundle", () => {
      packServer = startPackServer()
      console.log(`[serve] listening on ${activeOrigin}`)
    })

    await runStep("install without a pairing code or service", async () => {
      const installEnv = cleanEnv({ HOME: userHome, USERPROFILE: userHome })
      if (WINDOWS) {
        const script = `$env:KIKO_HOME=${powershellQuote(kikoHome)}; $env:KIKO_NO_SERVICE='1'; irm ${powershellQuote(`${activeOrigin}/install.ps1`)} | iex`
        await runStreaming("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
          env: installEnv,
          cwd: baseDir,
        })
        wrapperPath = join(kikoHome, "bin", "kiko.cmd")
      } else {
        const command = `curl -fsSL ${activeOrigin}/install.sh | KIKO_HOME=${shellQuote(kikoHome)} sh -s -- --no-service`
        await runStreaming("sh", ["-c", command], { env: installEnv, cwd: baseDir })
        wrapperPath = join(kikoHome, "bin", "kiko")
      }
      if (!existsSync(wrapperPath)) throw new Error(`the installer did not write ${wrapperPath}`)
      const installedBundle = JSON.parse(readFileSync(join(kikoHome, "app", "bundle.json"), "utf8")) as { version?: unknown }
      if (typeof installedBundle.version !== "string") throw new Error("installed app/bundle.json has no version")
      initialVersion = installedBundle.version
      console.log(`[install] installed version ${initialVersion}; wrapper at ${wrapperPath}`)
    })

    await runStep("start the wrapper and wait for health", async () => {
      const envValues = readEnvFile(join(kikoHome, "kiko.env"))
      const port = envValues.KIKO_PORT ?? ""
      if (!/^\d+$/.test(port)) throw new Error("kiko.env has no KIKO_PORT")
      runnerOrigin = `http://127.0.0.1:${port}`
      wrapperChild = spawnWrapper()
      const health = await pollHealth(runnerOrigin, HEALTH_TIMEOUT_MS)
      console.log(`[health] ${runnerOrigin}/api/v1/health -> version ${String(health.version)}`)
    })

    await runStep("read the access key with the wrapper's key command", () => {
      const result = runWrapperCommand(["key"])
      if (result.status !== 0) {
        throw new Error(`kiko key exited ${String(result.status)}: ${redact(result.stderr || result.stdout)}`)
      }
      const match = /^Access key:\s+(\S+)\s*$/m.exec(result.stdout)
      if (match?.[1] === undefined) throw new Error("kiko key printed no access key")
      accessKey = match[1]
      console.log(`[key] read the access key (${accessKey.length} characters)`)
    })

    await runStep("run a command on this computer", async () => {
      const response = await fetch(`${runnerOrigin}/api/v1/host/exec`, {
        method: "POST",
        headers: authHeaders(accessKey, true),
        body: JSON.stringify({ command: "echo smoke-ok" }),
        signal: AbortSignal.timeout(60_000),
      })
      const body = await readJson(response)
      if (response.status !== 200) throw new Error(`exec answered HTTP ${response.status}: ${JSON.stringify(body)}`)
      if (body.ok !== true) throw new Error(`exec failed: ${JSON.stringify(body)}`)
      if (body.exitCode !== 0) throw new Error(`command exited ${String(body.exitCode)}: ${String(body.stderr)}`)
      if (typeof body.stdout !== "string" || !body.stdout.includes("smoke-ok")) {
        throw new Error(`stdout did not contain smoke-ok: ${JSON.stringify(body.stdout)}`)
      }
      console.log(`[exec] stdout: ${JSON.stringify(body.stdout.trim())}`)
    })

    await runStep("report this computer's platform", async () => {
      const response = await fetch(`${runnerOrigin}/api/v1/host/info`, {
        headers: authHeaders(accessKey),
        signal: AbortSignal.timeout(10_000),
      })
      const body = await readJson(response)
      if (response.status !== 200 || body.ok !== true) throw new Error(`info answered HTTP ${response.status}: ${JSON.stringify(body)}`)
      if (body.platform !== process.platform) {
        throw new Error(`info platform is ${String(body.platform)}, expected ${process.platform}`)
      }
      if (body.version !== initialVersion) {
        throw new Error(`info version is ${String(body.version)}, expected ${initialVersion}`)
      }
      console.log(`[info] platform ${String(body.platform)}, version ${String(body.version)}`)
    })

    await runStep("pack a higher version for the update", () => {
      buildUpdatePack((version) => {
        updateVersion = version
      })
      console.log(`[update] packed version ${updateVersion} (was ${initialVersion})`)
    })

    await runStep("self-update from the local app", async () => {
      activePackDir = updatePackDir
      console.log(`[update] now serving version ${updateVersion}`)
      const startResponse = await fetch(`${runnerOrigin}/api/v1/host/update`, {
        method: "POST",
        headers: authHeaders(accessKey),
        signal: AbortSignal.timeout(30_000),
      })
      const startBody = await readJson(startResponse)
      if (startResponse.status !== 202) {
        throw new Error(`update start answered HTTP ${startResponse.status}: ${JSON.stringify(startBody)}`)
      }
      if (startBody.ok !== true) throw new Error(`update start failed: ${JSON.stringify(startBody)}`)
      console.log(`[update] POST /api/v1/host/update -> 202 (${String(startBody.state)})`)

      const deadline = Date.now() + UPDATE_TIMEOUT_MS
      let lastState = typeof startBody.state === "string" ? startBody.state : ""
      let healthBody: Record<string, unknown> | null = null
      let infoBody: Record<string, unknown> | null = null
      let lastNote = "no answer yet"
      let updateFailed: string | null = null
      while (Date.now() < deadline) {
        if (wrapperExited()) {
          throw new Error(`the wrapper exited (${String(wrapperChild?.exitCode)}) during the update\n${redact(wrapperOutput)}`)
        }
        try {
          const statusResponse = await fetch(`${runnerOrigin}/api/v1/host/update`, {
            headers: authHeaders(accessKey),
            signal: AbortSignal.timeout(3_000),
          })
          if (statusResponse.status === 200) {
            const status = await readJson(statusResponse)
            if (typeof status.state === "string") lastState = status.state
            if (lastState === "failed") {
              updateFailed = typeof status.error === "string" ? status.error : "the update failed"
              break
            }
          } else {
            lastNote = `update status HTTP ${statusResponse.status}`
          }
        } catch (error) {
          // The runner exits with 75 (or the wrapper swaps it) while restarting, so the connection can drop here.
          lastNote = errorMessage(error)
        }
        try {
          const healthResponse = await fetch(`${runnerOrigin}/api/v1/health`, { signal: AbortSignal.timeout(3_000) })
          if (healthResponse.status === 200) {
            healthBody = await readJson(healthResponse)
            const infoResponse = await fetch(`${runnerOrigin}/api/v1/host/info`, {
              headers: authHeaders(accessKey),
              signal: AbortSignal.timeout(3_000),
            })
            if (infoResponse.status === 200) {
              infoBody = await readJson(infoResponse)
              if (infoBody.ok === true && infoBody.version === updateVersion) break
              lastNote = `health ${String(healthBody.version)}, info ${String(infoBody.version)}`
            } else {
              lastNote = `info HTTP ${infoResponse.status}`
            }
          } else {
            lastNote = `health HTTP ${healthResponse.status}`
          }
        } catch (error) {
          lastNote = errorMessage(error)
        }
        await sleep(500)
      }
      if (updateFailed !== null) throw new Error(`update failed: ${updateFailed}`)
      if (infoBody?.version !== updateVersion || healthBody?.ok !== true) {
        throw new Error(`the updated server did not answer with version ${updateVersion} within 120 s (last state: ${lastState}; ${lastNote})`)
      }
      if (healthBody.version !== updateVersion) {
        // The runner does not pass its bundle version into the Worker today, so /api/v1/health reports the version
        // the backend was compiled with while /api/v1/host/info reports the bundle's version.
        console.log(
          `[update] note: /api/v1/health reports ${String(healthBody.version)} and /api/v1/host/info reports ${updateVersion}`,
        )
      }
      console.log(`[update] server restarted: health 200, /api/v1/host/info version ${updateVersion} (last update state: ${lastState})`)

      const installedBundle = JSON.parse(readFileSync(join(kikoHome, "app", "bundle.json"), "utf8")) as { version?: unknown }
      if (installedBundle.version !== updateVersion) {
        throw new Error(`app/bundle.json has version ${String(installedBundle.version)}, expected ${updateVersion}`)
      }
      const oldAppDir = join(kikoHome, "app.old")
      if (existsSync(oldAppDir)) {
        const oldBundlePath = join(oldAppDir, "bundle.json")
        if (existsSync(oldBundlePath)) {
          const oldBundle = JSON.parse(readFileSync(oldBundlePath, "utf8")) as { version?: unknown }
          if (oldBundle.version !== initialVersion) {
            throw new Error(`app.old has version ${String(oldBundle.version)}, expected ${initialVersion}`)
          }
          console.log(`[update] app.old keeps version ${initialVersion}`)
        }
      } else {
        console.log("[update] app.old was already cleaned up")
      }
      if (existsSync(join(kikoHome, "app.next"))) throw new Error("app.next is still present after the swap")
      console.log(`[update] running version ${updateVersion}`)
    })

    await runStep("stop the wrapper", async () => {
      await stopRunningWrapper()
    })
  } catch (error) {
    failed = true
    if (!(error instanceof StepFailure)) console.error(`FAIL setup: ${errorMessage(error)}`)
    dumpFailureOutput()
  } finally {
    try {
      await stopRunningWrapper()
    } catch (error) {
      console.error(`[cleanup] stopping the wrapper failed: ${errorMessage(error)}`)
    }
    try {
      packServer?.stop(true)
    } catch {
      // Already stopped.
    }
    try {
      rmSync(baseDir, { recursive: true, force: true })
    } catch (error) {
      console.error(`[cleanup] could not remove ${baseDir}: ${errorMessage(error)}`)
    }
  }
  if (failed) process.exit(1)
  console.log("PASS self-hosted install smoke test")
}

await main()
