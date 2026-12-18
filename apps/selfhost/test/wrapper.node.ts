/**
 * The `start` loop of the installed `bin/kiko` wrapper written by install.sh: swap staged updates in, restart on
 * exit 75, roll back an update that does not stay up, and stop with the runner. Runs under Node (`node --test`), as
 * the installed runner does.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { after, describe, it } from "node:test"

const here = dirname(fileURLToPath(import.meta.url))
const installSh = readFileSync(join(here, "..", "install.sh"), "utf8")

function extractWrapper(source: string): string {
  const match = source.match(/cat > "\$KIKO_HOME\/bin\/kiko" <<'EOF'\r?\n([\s\S]*?)\r?\nEOF\r?\n/)
  const wrapper = match?.[1]
  assert.ok(wrapper, "install.sh must write bin/kiko from the heredoc")
  return wrapper
}

const wrapperSource = extractWrapper(installSh)
const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`

const fakeNodeSource = `#!/bin/sh
set -u
VERSION=$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$KIKO_HOME/app/bundle.json" 2>/dev/null | head -n 1)
printf '%s %s\\n' "$VERSION" "$*" >> "$KIKO_HOME/runs.log"
if [ -f "$KIKO_HOME/app/behaviour" ]; then
  . "$KIKO_HOME/app/behaviour"
fi
exit 0
`

interface Home {
  readonly home: string
  readonly kiko: string
}

function setupHome(): Home {
  const home = makeTemp("kiko-wrapper-")
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  const kiko = join(bin, "kiko")
  writeFileSync(kiko, wrapperSource)
  chmodSync(kiko, 0o755)
  writeFileSync(
    join(home, "kiko.env"),
    `KIKO_PORT='1'\nKIKO_NODE=${shellQuote(join(home, "fake-node"))}\nKIKO_APP_URL='http://127.0.0.1:9'\n`,
  )
  const fakeNode = join(home, "fake-node")
  writeFileSync(fakeNode, fakeNodeSource)
  chmodSync(fakeNode, 0o755)
  return { home, kiko }
}

interface AppOptions {
  readonly marker?: string
}

function writeApp(dir: string, version: string, behaviour: string, options: AppOptions = {}): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "bundle.json"), `${JSON.stringify({ version })}\n`)
  writeFileSync(join(dir, "kiko-selfhost.mjs"), "")
  writeFileSync(join(dir, "behaviour"), `${behaviour}\n`)
  if (options.marker !== undefined) {
    mkdirSync(join(dir, "node_modules"), { recursive: true })
    writeFileSync(join(dir, "node_modules", "marker"), options.marker)
  }
}

function readVersion(dir: string): string {
  const bundle = JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8")) as { version: string }
  return bundle.version
}

function readRuns(home: string): string[] {
  const path = join(home, "runs.log")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
}

interface RunResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

interface WrapperProcess {
  readonly pid: number
  readonly done: Promise<RunResult>
  readonly signal: (signal: NodeJS.Signals) => void
  readonly kill: () => void
}

function startWrapper(home: string, timeoutMs = 5000): WrapperProcess {
  const child = spawn("/bin/sh", [join(home, "bin", "kiko"), "start"], {
    env: { PATH: process.env.PATH, HOME: home },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  const kill = () => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
    } catch {
      // The whole group is already gone.
    }
    try {
      child.kill("SIGKILL")
    } catch {
      // Already gone.
    }
  }
  const done = new Promise<RunResult>((resolve) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut })
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr, timedOut })
    })
  })
  return {
    pid: child.pid ?? -1,
    done,
    signal: (signal) => {
      child.kill(signal)
    },
    kill,
  }
}

async function runWrapper(home: string, timeoutMs = 5000): Promise<RunResult> {
  const proc = startWrapper(home, timeoutMs)
  try {
    return await proc.done
  } finally {
    proc.kill()
  }
}

function runKiko(
  home: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
  timeoutMs = 5000,
): Promise<RunResult> {
  const merged = { PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ...env }
  const spawnEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) spawnEnv[key] = value
  }
  const child = spawn("/bin/sh", [join(home, "bin", "kiko"), ...args], {
    env: spawnEnv,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  return new Promise<RunResult>((resolve) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut })
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr, timedOut })
    })
  })
}

function installFakeCommand(home: string, name: string, body: string): void {
  const dir = join(home, "fake-bin")
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "${name} $*" >> "$KIKO_TEST_LOG"
${body}
`,
  )
  chmodSync(path, 0o755)
}

function fakeEnv(home: string): Record<string, string> {
  const systemPath = process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin"
  return {
    PATH: `${join(home, "fake-bin")}:${systemPath}`,
    KIKO_TEST_LOG: join(home, "commands.log"),
  }
}

function commandLog(home: string): string[] {
  const path = join(home, "commands.log")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
}

function writeFakeCurl(home: string): void {
  installFakeCommand(
    home,
    "curl",
    `out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  if [ "$arg" = "-o" ]; then prev="-o"; else prev=""; fi
done
if [ -n "\${KIKO_TEST_CURL_FAIL:-}" ]; then exit 22; fi
if [ -z "$out" ]; then echo "fake curl: no output file" >&2; exit 2; fi
if [ -n "\${KIKO_TEST_CURL_EMPTY:-}" ]; then : > "$out"; exit 0; fi
cat > "$out" <<'SCRIPT'
#!/bin/sh
printf '%s|%s\\n' "\${KIKO_HOME:-}" "$*" > "$KIKO_TEST_RECORD"
exit "\${KIKO_TEST_UPDATE_EXIT:-0}"
SCRIPT
`,
  )
}

function updateEnv(home: string): Record<string, string> {
  return { ...fakeEnv(home), KIKO_TEST_RECORD: join(home, "update-record") }
}

function readUpdateRecord(home: string): { readonly kikoHome: string; readonly args: string } {
  const raw = readFileSync(join(home, "update-record"), "utf8").replace(/\n$/, "")
  const at = raw.indexOf("|")
  assert.ok(at >= 0, raw)
  return { kikoHome: raw.slice(0, at), args: raw.slice(at + 1) }
}

function writePlist(home: string): string {
  const plist = join(home, "Library", "LaunchAgents", "works.kiko.server.plist")
  mkdirSync(dirname(plist), { recursive: true })
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>works.kiko.server</string>
  <key>ProgramArguments</key><array><string>${join(home, "bin", "kiko")}</string><string>start</string></array>
</dict>
</plist>
`,
  )
  return plist
}

function writeUserUnit(home: string): string {
  const unit = join(home, ".config", "systemd", "user", "kiko.service")
  mkdirSync(dirname(unit), { recursive: true })
  writeFileSync(unit, `[Service]\nExecStart="${join(home, "bin", "kiko")}" start\n`)
  return unit
}

function statusField(stdout: string, label: string): string {
  const line = stdout.split("\n").find((candidate) => candidate.startsWith(`${label}:`))
  assert.ok(line, `missing ${label} line in:\n${stdout}`)
  return line.slice(line.indexOf(":") + 1).trim()
}

const currentUid = (): number => process.getuid?.() ?? 0

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the condition")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const stageThenExit75 = `n=0
if [ -f "$KIKO_HOME/run.count" ]; then n=$(cat "$KIKO_HOME/run.count"); fi
n=$((n + 1))
printf '%s\\n' "$n" > "$KIKO_HOME/run.count"
if [ "$n" -eq 1 ]; then
  cp -R "$KIKO_HOME/stage" "$KIKO_HOME/app.next"
  exit 75
fi
exit 0`

const exit75OnceThenExit0 = `n=0
if [ -f "$KIKO_HOME/run.count" ]; then n=$(cat "$KIKO_HOME/run.count"); fi
n=$((n + 1))
printf '%s\\n' "$n" > "$KIKO_HOME/run.count"
if [ "$n" -eq 1 ]; then exit 75; fi
exit 0`

const suite = process.platform === "win32" ? describe.skip : describe

suite("installed kiko wrapper", () => {
  it("runs the app once and passes KIKO_SUPERVISED and KIKO_HOME to it", async () => {
    const { home } = setupHome()
    writeApp(
      join(home, "app"),
      "1.0.0",
      `env | grep '^KIKO_' | sort > "$KIKO_HOME/child-env.log"
exit 0`,
    )
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const runs = readRuns(home)
    assert.equal(runs.length, 1)
    const first = runs[0]
    assert.ok(first !== undefined)
    assert.ok(first.startsWith("1.0.0 "), first)
    assert.ok(first.endsWith("kiko-selfhost.mjs start"), first)
    const childEnv = readFileSync(join(home, "child-env.log"), "utf8")
    assert.match(childEnv, /^KIKO_SUPERVISED=1$/m)
    const homeLine = childEnv.split("\n").find((line) => line.startsWith("KIKO_HOME="))
    assert.ok(homeLine, childEnv)
    assert.equal(realpathSync(homeLine.slice("KIKO_HOME=".length)), realpathSync(home))
  })

  it("starts the runner when HOME is unset", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", "exit 0")
    const result = await runKiko(home, ["start"], { HOME: undefined })
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.ok(!result.stderr.includes("HOME: parameter not set"), result.stderr)
    assert.equal(readRuns(home).length, 1)
  })

  it("passes a non-zero exit code through when nothing was staged", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", "exit 3")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 3)
    assert.ok(!result.stderr.includes("did not start"), result.stderr)
    assert.equal(existsSync(join(home, "app.old")), false)
    assert.equal(existsSync(join(home, "app.failed")), false)
  })

  it("restarts the same app on exit 75 without an update", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", exit75OnceThenExit0)
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["1.0.0", "1.0.0"])
    assert.equal(readVersion(join(home, "app")), "1.0.0")
  })

  it("swaps a staged app.next in and keeps the old app in app.old", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", stageThenExit75)
    writeApp(join(home, "stage"), "2.0.0", "exit 0")
    writeFileSync(join(home, "stage", ".ready"), "2.0.0")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["1.0.0", "2.0.0"])
    assert.equal(readVersion(join(home, "app")), "2.0.0")
    assert.equal(readVersion(join(home, "app.old")), "1.0.0")
    assert.equal(existsSync(join(home, "app", ".ready")), false)
    assert.equal(existsSync(join(home, "app", ".reuse-modules")), false)
    assert.equal(existsSync(join(home, "app.next")), false)
  })

  it("recovers app from app.old when a swap was interrupted before starting the staged update", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app.old"), "1.0.0", "exit 0")
    writeApp(join(home, "app.next"), "2.0.0", "exit 0")
    writeFileSync(join(home, "app.next", ".ready"), "2.0.0")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["2.0.0"])
    assert.equal(readVersion(join(home, "app")), "2.0.0")
    assert.equal(readVersion(join(home, "app.old")), "1.0.0")
    assert.equal(existsSync(join(home, "app.next")), false)
  })

  it("recovers app from app.old when a swap was interrupted and there is nothing staged", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app.old"), "1.0.0", "exit 0")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["1.0.0"])
    assert.equal(readVersion(join(home, "app")), "1.0.0")
    assert.equal(existsSync(join(home, "app.old")), false)
  })

  it("moves node_modules into the new app when .reuse-modules is set", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", stageThenExit75, { marker: "old marker" })
    writeApp(join(home, "stage"), "2.0.0", "exit 0")
    writeFileSync(join(home, "stage", ".ready"), "2.0.0")
    writeFileSync(join(home, "stage", ".reuse-modules"), "")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["1.0.0", "2.0.0"])
    assert.equal(readVersion(join(home, "app")), "2.0.0")
    assert.equal(readVersion(join(home, "app.old")), "1.0.0")
    assert.equal(readFileSync(join(home, "app", "node_modules", "marker"), "utf8"), "old marker")
    assert.equal(existsSync(join(home, "app.old", "node_modules")), false)
    assert.equal(existsSync(join(home, "app", ".ready")), false)
    assert.equal(existsSync(join(home, "app", ".reuse-modules")), false)
  })

  it("rolls back to the previous app when the updated app exits non-zero right away", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", stageThenExit75, { marker: "old marker" })
    writeApp(join(home, "stage"), "2.0.0", "exit 1")
    writeFileSync(join(home, "stage", ".ready"), "2.0.0")
    writeFileSync(join(home, "stage", ".reuse-modules"), "")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /the update to 2\.0\.0 did not start/, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["1.0.0", "2.0.0", "1.0.0"])
    assert.equal(readVersion(join(home, "app")), "1.0.0")
    assert.equal(readVersion(join(home, "app.failed")), "2.0.0")
    assert.equal(existsSync(join(home, "app.old")), false)
    assert.equal(readFileSync(join(home, "app", "node_modules", "marker"), "utf8"), "old marker")
    assert.equal(existsSync(join(home, "app.failed", "node_modules")), false)
  })

  it("forwards SIGTERM to the running app and exits 143", async () => {
    const { home } = setupHome()
    writeApp(
      join(home, "app"),
      "1.0.0",
      `echo $$ > "$KIKO_HOME/child.pid"
exec sleep 30`,
    )
    const proc = startWrapper(home)
    try {
      await waitFor(
        () =>
          existsSync(join(home, "child.pid")) &&
          readFileSync(join(home, "child.pid"), "utf8").trim().length > 0 &&
          readRuns(home).length > 0,
      )
      const childPid = Number(readFileSync(join(home, "child.pid"), "utf8").trim())
      assert.ok(Number.isInteger(childPid) && childPid > 0)
      proc.signal("SIGTERM")
      const result = await proc.done
      assert.equal(result.timedOut, false)
      assert.equal(result.code, 143)
      await waitFor(() => {
        try {
          process.kill(childPid, 0)
          return false
        } catch {
          return true
        }
      }, 1000)
    } finally {
      proc.kill()
      try {
        const childPid = Number(readFileSync(join(home, "child.pid"), "utf8").trim())
        process.kill(childPid, "SIGKILL")
      } catch {
        // Already gone or never started.
      }
    }
  })

  it("ignores a staged app.next without .ready and leaves it in place", async () => {
    const { home } = setupHome()
    writeApp(join(home, "app"), "1.0.0", "exit 0")
    writeApp(join(home, "app.next"), "2.0.0", "exit 0")
    const result = await runWrapper(home)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const versions = readRuns(home).map((line) => line.split(" ")[0])
    assert.deepEqual(versions, ["1.0.0"])
    assert.equal(readVersion(join(home, "app")), "1.0.0")
    assert.equal(readVersion(join(home, "app.next")), "2.0.0")
    assert.equal(existsSync(join(home, "app.old")), false)
    assert.equal(existsSync(join(home, "app.failed")), false)
  })

  it("status reports a running launchd job, version, connected relay and data folder", async () => {
    const { home } = setupHome()
    writePlist(home)
    mkdirSync(join(home, "app"), { recursive: true })
    writeFileSync(join(home, "app", "bundle.json"), `${JSON.stringify({ version: "2.3.4" })}\n`)
    mkdirSync(join(home, "data"), { recursive: true })
    writeFileSync(join(home, "data", "relay-status.json"), `${JSON.stringify({ state: "connected" })}\n`)
    installFakeCommand(
      home,
      "launchctl",
      `if [ "$1" = "print" ]; then
  printf 'gui/%s/works.kiko.server = {\\n\\tstate = running\\n\\tpid = 4242\\n}\\n' "$(id -u)"
fi
exit 0`,
    )
    const result = await runKiko(home, ["status"], fakeEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(statusField(result.stdout, "Service"), "running")
    assert.equal(statusField(result.stdout, "Version"), "2.3.4")
    assert.equal(statusField(result.stdout, "Relay"), "connected")
    assert.equal(statusField(result.stdout, "Port"), "1")
    assert.equal(realpathSync(statusField(result.stdout, "Data")), realpathSync(join(home, "data")))
    const log = commandLog(home)
    assert.ok(
      log.includes(`launchctl print gui/${currentUid()}/works.kiko.server`),
      log.join("\n"),
    )
  })

  it("status reports no service and not linked when nothing is installed", async () => {
    const { home } = setupHome()
    installFakeCommand(home, "launchctl", "exit 0")
    installFakeCommand(home, "systemctl", "exit 0")
    const result = await runKiko(home, ["status"], fakeEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(statusField(result.stdout, "Service"), "not installed as a service")
    assert.equal(statusField(result.stdout, "Version"), "unknown")
    assert.equal(statusField(result.stdout, "Relay"), "not linked")
    assert.equal(statusField(result.stdout, "Port"), "1")
    assert.deepEqual(commandLog(home), [])
  })

  it("stop boots out this install's LaunchAgent and keeps the plist", async () => {
    const { home } = setupHome()
    const plist = writePlist(home)
    installFakeCommand(home, "launchctl", "exit 0")
    const result = await runKiko(home, ["stop"], fakeEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /next login/i)
    assert.equal(existsSync(plist), true)
    const log = commandLog(home)
    assert.ok(
      log.includes(`launchctl bootout gui/${currentUid()}/works.kiko.server`),
      log.join("\n"),
    )
  })

  it("stop stops this install's systemd user unit", async () => {
    const { home } = setupHome()
    writeUserUnit(home)
    installFakeCommand(home, "systemctl", "exit 0")
    const result = await runKiko(home, ["stop"], fakeEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const log = commandLog(home)
    assert.ok(log.includes("systemctl --user stop kiko.service"), log.join("\n"))
  })

  it("stop leaves a stranger process named by a stale kiko.pid alone and removes the pid file", async () => {
    const { home } = setupHome()
    const child = spawn("sleep", ["60"], { stdio: "ignore" })
    try {
      assert.ok(child.pid !== undefined && child.pid > 0)
      writeFileSync(join(home, "kiko.pid"), `${child.pid}\n`)
      const result = await runKiko(home, ["stop"], fakeEnv(home))
      assert.equal(result.timedOut, false)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(existsSync(join(home, "kiko.pid")), false)
      assert.match(result.stdout, /not running/i)
      process.kill(child.pid, 0)
      assert.equal(child.exitCode, null)
    } finally {
      try {
        child.kill("SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })

  it("stop removes a kiko.pid that is not a number without signalling anything", async () => {
    const { home } = setupHome()
    writeFileSync(join(home, "kiko.pid"), "not-a-pid\n")
    const result = await runKiko(home, ["stop"], fakeEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(existsSync(join(home, "kiko.pid")), false)
    assert.match(result.stdout, /not running/i)
  })

  it("status reports not running for a stale kiko.pid of a stranger and removes it", async () => {
    const { home } = setupHome()
    const child = spawn("sleep", ["60"], { stdio: "ignore" })
    try {
      assert.ok(child.pid !== undefined && child.pid > 0)
      writeFileSync(join(home, "kiko.pid"), `${child.pid}\n`)
      const result = await runKiko(home, ["status"], fakeEnv(home))
      assert.equal(result.timedOut, false)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(statusField(result.stdout, "Service"), "not running")
      assert.equal(existsSync(join(home, "kiko.pid")), false)
      process.kill(child.pid, 0)
    } finally {
      try {
        child.kill("SIGKILL")
      } catch {
        // Already gone.
      }
    }
  })

  it("stop stops a wrapper-started runner named by kiko.pid and removes the pid file", async () => {
    const { home } = setupHome()
    const realHome = realpathSync(home)
    writeApp(
      join(home, "app"),
      "1.0.0",
      `echo $$ > "$KIKO_HOME/child.pid"
exec sleep 60`,
    )
    const proc = startWrapper(realHome)
    try {
      await waitFor(() => existsSync(join(home, "child.pid")) && readRuns(home).length > 0)
      writeFileSync(join(home, "kiko.pid"), `${proc.pid}\n`)
      const result = await runKiko(home, ["stop"], fakeEnv(home))
      assert.equal(result.timedOut, false)
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /stopped/i)
      assert.equal(existsSync(join(home, "kiko.pid")), false)
      const ended = await proc.done
      assert.equal(ended.timedOut, false)
      assert.equal(ended.code, 143)
    } finally {
      proc.kill()
      try {
        const childPid = Number(readFileSync(join(home, "child.pid"), "utf8").trim())
        process.kill(childPid, "SIGKILL")
      } catch {
        // Already gone or never started.
      }
    }
  })

  it("update passes KIKO_HOME through and adds --no-service when this install has no service or process", async () => {
    const { home } = setupHome()
    writeFakeCurl(home)
    const result = await runKiko(home, ["update"], updateEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const record = readUpdateRecord(home)
    assert.equal(realpathSync(record.kikoHome), realpathSync(home))
    assert.equal(record.args, "--no-service")
    assert.ok(
      commandLog(home).some((line) => line.startsWith("curl -fsSL http://127.0.0.1:9/install.sh")),
      commandLog(home).join("\n"),
    )
  })

  it("update omits --no-service when this install owns its service file", async () => {
    const { home } = setupHome()
    writePlist(home)
    writeFakeCurl(home)
    const result = await runKiko(home, ["update"], updateEnv(home))
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    assert.equal(readUpdateRecord(home).args, "")
  })

  it("update omits --no-service when kiko.pid names a live process of this install", async () => {
    const { home } = setupHome()
    writeApp(
      join(home, "app"),
      "1.0.0",
      `echo $$ > "$KIKO_HOME/child.pid"
exec sleep 30`,
    )
    writeFakeCurl(home)
    const proc = startWrapper(realpathSync(home))
    try {
      await waitFor(() => existsSync(join(home, "child.pid")) && readRuns(home).length > 0)
      writeFileSync(join(home, "kiko.pid"), `${proc.pid}\n`)
      const result = await runKiko(home, ["update"], updateEnv(home))
      assert.equal(result.timedOut, false)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(readUpdateRecord(home).args, "")
    } finally {
      proc.kill()
      try {
        const childPid = Number(readFileSync(join(home, "child.pid"), "utf8").trim())
        process.kill(childPid, "SIGKILL")
      } catch {
        // Already gone or never started.
      }
    }
  })

  it("update exits 1 when the download fails and removes the temp file", async () => {
    const { home } = setupHome()
    writeFakeCurl(home)
    const tmp = join(home, "tmp")
    mkdirSync(tmp, { recursive: true })
    const result = await runKiko(home, ["update"], {
      ...updateEnv(home),
      KIKO_TEST_CURL_FAIL: "1",
      TMPDIR: tmp,
    })
    assert.equal(result.timedOut, false)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /could not download the update/)
    assert.equal(existsSync(join(home, "update-record")), false)
    assert.deepEqual(readdirSync(tmp), [])
  })

  it("update exits 1 when the download is empty and removes the temp file", async () => {
    const { home } = setupHome()
    writeFakeCurl(home)
    const tmp = join(home, "tmp")
    mkdirSync(tmp, { recursive: true })
    const result = await runKiko(home, ["update"], {
      ...updateEnv(home),
      KIKO_TEST_CURL_EMPTY: "1",
      TMPDIR: tmp,
    })
    assert.equal(result.timedOut, false)
    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /download was empty/)
    assert.equal(existsSync(join(home, "update-record")), false)
    assert.deepEqual(readdirSync(tmp), [])
  })

  it("update exits with the update script's code", async () => {
    const { home } = setupHome()
    writeFakeCurl(home)
    const result = await runKiko(home, ["update"], {
      ...updateEnv(home),
      KIKO_TEST_UPDATE_EXIT: "7",
    })
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 7)
    assert.equal(existsSync(join(home, "update-record")), true)
  })

  it("restart bootstraps a booted-out LaunchAgent when kickstart fails", async () => {
    const { home } = setupHome()
    const plist = writePlist(home)
    installFakeCommand(
      home,
      "launchctl",
      `if [ "$1" = "kickstart" ] && [ ! -f "$KIKO_TEST_KICKSTART_MARK" ]; then
  : > "$KIKO_TEST_KICKSTART_MARK"
  exit 113
fi
exit 0`,
    )
    const result = await runKiko(home, ["restart"], {
      ...fakeEnv(home),
      KIKO_TEST_KICKSTART_MARK: join(home, "kickstart-tried"),
    })
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0, result.stderr)
    const log = commandLog(home)
    assert.ok(
      log.includes(`launchctl kickstart -k gui/${currentUid()}/works.kiko.server`),
      log.join("\n"),
    )
    assert.ok(log.includes(`launchctl bootstrap gui/${currentUid()} ${plist}`), log.join("\n"))
    assert.ok(
      !log.some((line) => line.startsWith("launchctl kickstart -k user/")),
      log.join("\n"),
    )
  })
})
