import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, describe, it } from "node:test"
import {
  EXEC_OUTPUT_LIMIT_BYTES,
  HOST_API,
  type ExecResult,
  type HostFailureCode,
  type UpdateStatus,
} from "@kiko/protocol/host"
import { HostRequestError } from "../src/host/errors.ts"
import {
  assertWindowsCommandFits,
  chooseShell,
  encodePowerShell,
  hostShell,
  isUsableShell,
  runCommand,
  SCRUBBED_ENV,
  windowsCommandScript,
} from "../src/host/exec.ts"
import { createHostHandler } from "../src/host/handler.ts"

const unix = process.platform !== "win32"
const windows = process.platform === "win32"
const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiko-host-exec-"))
  roots.push(dir)
  return dir
}

/** Finds a PowerShell to run the Windows command wrapper: KIKO_TEST_PWSH, powershell.exe, or pwsh on PATH. */
function findPowerShell(): string | null {
  const explicit = process.env.KIKO_TEST_PWSH
  if (explicit !== undefined && existsSync(explicit)) return explicit
  if (process.platform === "win32") return "powershell.exe"
  try {
    const probe = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8", timeout: 30_000 })
    if (probe.status === 0) return "pwsh"
  } catch {
    // pwsh is not installed on this machine.
  }
  return null
}

/** Quotes one value as a PowerShell single-quoted string. */
function powerShellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

const powershell = findPowerShell()
const powershellSkip = powershell === null ? "no PowerShell found (set KIKO_TEST_PWSH)" : false

function runPowerShell(command: string) {
  return spawnSync(
    powershell!,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      encodePowerShell(windowsCommandScript(command)),
    ],
    { encoding: "utf8", timeout: 30_000 },
  )
}

function normalizeOutput(text: string | null | undefined): string {
  return (text ?? "").replaceAll("\r\n", "\n")
}

after(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Stops a background process recorded in a pid file so test runs leave no sleepers behind. */
async function stopBackgroundProcess(pidFile: string): Promise<void> {
  let pid: number
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
  } catch {
    return
  }
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    return
  }
  const deadline = Date.now() + 1_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await sleep(10)
  }
}

async function rejectsHost(promise: Promise<unknown>, code: HostFailureCode, match?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof HostRequestError)
    assert.equal(error.code, code)
    if (match !== undefined) assert.match(error.message, match)
    return true
  })
}

describe("windows PowerShell script", () => {
  it("wraps the command with UTF-8 output and exit-code handling", () => {
    const command = 'Write-Output "héllo world"'
    const script = windowsCommandScript(command)
    assert.equal(
      script,
      "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n$global:LASTEXITCODE = 0\n" +
        command +
        "\n$kikoOk = $?\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nif (-not $kikoOk) { exit 1 }\nexit 0\n",
    )
    const encoded = encodePowerShell(script)
    assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), script)
  })

  it("refuses a command whose encoded script is too long for one Windows command line", () => {
    assertWindowsCommandFits("Write-Output hi")
    const fitsLimit = (length: number) =>
      encodePowerShell(windowsCommandScript("x".repeat(length))).length <= 30_000
    let low = 1
    let high = 30_000
    while (low < high) {
      const mid = Math.floor((low + high + 1) / 2)
      if (fitsLimit(mid)) low = mid
      else high = mid - 1
    }
    assertWindowsCommandFits("x".repeat(low))
    assert.throws(
      () => assertWindowsCommandFits("x".repeat(low + 1)),
      (error: unknown) => {
        assert.ok(error instanceof HostRequestError)
        assert.equal(error.code, "invalid_request")
        assert.equal(
          error.message,
          "This command is too long to run on Windows in one go. Save it as a script file and run that.",
        )
        return true
      },
    )
  })
})

describe("host shell selection", () => {
  it("skips missing, nologin and false shells", () => {
    assert.equal(isUsableShell("/bin/zsh"), true)
    assert.equal(isUsableShell("/usr/sbin/nologin"), false)
    assert.equal(isUsableShell("/bin/false"), false)
    assert.equal(isUsableShell(""), false)
    assert.equal(isUsableShell(null), false)
    assert.equal(isUsableShell(undefined), false)
  })

  it("falls back from the account shell to $SHELL and then /bin/sh", () => {
    assert.equal(chooseShell("/bin/zsh", "/bin/bash"), "/bin/zsh")
    assert.equal(chooseShell("/usr/sbin/nologin", "/bin/bash"), "/bin/bash")
    assert.equal(chooseShell("/bin/false", "/usr/bin/false"), "/bin/sh")
    assert.equal(chooseShell(null, "/usr/sbin/nologin"), "/bin/sh")
    assert.equal(chooseShell(undefined, undefined), "/bin/sh")
  })
})

describe("windows PowerShell script under real PowerShell", () => {
  it("prints Unicode text intact", { skip: powershellSkip }, () => {
    const result = runPowerShell('Write-Output "héllo wörld ✓ 日本"')
    assert.equal(result.status, 0)
    assert.equal(normalizeOutput(result.stdout).trim(), "héllo wörld ✓ 日本")
  })

  it("handles multiple lines with variables and both quote styles", { skip: powershellSkip }, () => {
    const result = runPowerShell(
      "$name = 'Kiko'\nWrite-Output \"hi $name\"\nWrite-Output 'single $name'",
    )
    assert.equal(result.status, 0)
    assert.deepEqual(normalizeOutput(result.stdout).trim().split("\n"), ["hi Kiko", "single $name"])
  })

  it("reports a native command's non-zero exit code", { skip: powershellSkip }, () => {
    const result = runPowerShell(`& ${powerShellQuote(process.execPath)} -e 'process.exit(7)'`)
    assert.equal(result.status, 7)
  })

  it("ignores an earlier native failure when the last native command succeeds", { skip: powershellSkip }, () => {
    const result = runPowerShell(
      `& ${powerShellQuote(process.execPath)} -e 'process.exit(3)'\n` +
        `& ${powerShellQuote(process.execPath)} -e 'process.exit(0)'`,
    )
    assert.equal(result.status, 0)
  })

  it("exits non-zero when the last cmdlet failed without throwing", { skip: powershellSkip }, () => {
    const missing = join(tempDir(), "does-not-exist.txt")
    const result = runPowerShell(`Get-Item -LiteralPath ${powerShellQuote(missing)}`)
    assert.equal(result.status, 1)
    assert.notEqual(normalizeOutput(result.stderr), "")
  })

  it("ignores an earlier cmdlet failure when the last statement succeeds", { skip: powershellSkip }, () => {
    const missing = join(tempDir(), "does-not-exist.txt")
    const result = runPowerShell(
      `Get-Item -LiteralPath ${powerShellQuote(missing)} -ErrorAction SilentlyContinue\nWrite-Output ok`,
    )
    assert.equal(result.status, 0)
    assert.equal(normalizeOutput(result.stdout).trim(), "ok")
  })

  it("keeps an explicit exit code and output printed before it", { skip: powershellSkip }, () => {
    const result = runPowerShell("Write-Output before\nexit 3")
    assert.equal(result.status, 3)
    assert.equal(normalizeOutput(result.stdout).trim(), "before")
  })

  it("reports a terminating error as a failure with its message on stderr", { skip: powershellSkip }, () => {
    const result = runPowerShell('throw "boom"')
    assert.notEqual(result.status, 0)
    assert.match(normalizeOutput(result.stderr), /boom/)
  })

  it("keeps stdout and stderr separate", { skip: powershellSkip }, () => {
    const result = runPowerShell('[Console]::Error.WriteLine("to-stderr")\nWrite-Output fine')
    assert.equal(result.status, 0)
    assert.match(normalizeOutput(result.stderr), /to-stderr/)
    assert.equal(normalizeOutput(result.stdout).trim(), "fine")
  })

  it("lets a command use a variable with the wrapper's own name", { skip: powershellSkip }, () => {
    const result = runPowerShell("$kikoOk = $false\nWrite-Output x")
    assert.equal(result.status, 0)
    assert.equal(normalizeOutput(result.stdout).trim(), "x")
  })
})

describe("runCommand (unix)", () => {
  it("runs a command in the workspace and returns its output", { skip: !unix }, async () => {
    const workspace = tempDir()
    const result = await runCommand({ command: "echo hello" }, { workspace })
    assert.equal(result.exitCode, 0)
    assert.equal(result.signal, null)
    assert.equal(result.timedOut, false)
    assert.equal(result.stdout, "hello\n")
    assert.equal(result.stderr, "")
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, false)
    assert.equal(result.cwd, resolve(workspace))
    assert.ok(result.durationMs >= 0)
    assert.ok(hostShell().length > 0)
  })

  it("reports a non-zero exit code", { skip: !unix }, async () => {
    const workspace = tempDir()
    const result = await runCommand({ command: "exit 3" }, { workspace })
    assert.equal(result.exitCode, 3)
    assert.equal(result.signal, null)
  })

  it("captures stderr separately", { skip: !unix }, async () => {
    const workspace = tempDir()
    const result = await runCommand({ command: "echo oops >&2" }, { workspace })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, "")
    assert.equal(result.stderr, "oops\n")
  })

  it("runs in a relative or absolute cwd inside the workspace", { skip: !unix }, async () => {
    const workspace = tempDir()
    const sub = join(workspace, "sub")
    mkdirSync(sub)
    const relative = await runCommand({ command: "pwd", cwd: "sub" }, { workspace })
    assert.equal(relative.exitCode, 0)
    assert.equal(realpathSync(relative.stdout.trim()), realpathSync(sub))
    assert.equal(relative.cwd, sub)

    const absolute = await runCommand({ command: "pwd", cwd: sub }, { workspace })
    assert.equal(realpathSync(absolute.stdout.trim()), realpathSync(sub))
  })

  it("creates a missing workspace folder and uses it as cwd", { skip: !unix }, async () => {
    const workspace = join(tempDir(), "made", "on", "demand")
    const result = await runCommand({ command: "pwd" }, { workspace })
    assert.equal(result.exitCode, 0)
    assert.equal(realpathSync(result.stdout.trim()), realpathSync(workspace))
    assert.equal(result.cwd, resolve(workspace))
  })

  it("scrubs secrets and sets non-interactive defaults in the environment", { skip: !unix }, async () => {
    const workspace = tempDir()
    const keys = ["KIKO_ACCESS_KEY", "GITHUB_TOKEN", "KIKO_RELAY_KEY", "VAULT_MASTER_KEY", "KIKO_PAIR"] as const
    const saved = keys.map((key) => process.env[key])
    process.env.KIKO_ACCESS_KEY = "secret-access-value"
    process.env.GITHUB_TOKEN = "secret-github-value"
    process.env.KIKO_RELAY_KEY = "secret-relay-value"
    process.env.VAULT_MASTER_KEY = "secret-vault-value"
    process.env.KIKO_PAIR = "secret-pair-value"
    try {
      const result = await runCommand(
        {
          command:
            "printf '%s|%s|%s|%s|%s|%s\\n' \"${KIKO_ACCESS_KEY-unset}\" \"${GITHUB_TOKEN-unset}\" \"${KIKO_RELAY_KEY-unset}\" \"${VAULT_MASTER_KEY-unset}\" \"${OPENCODE_API_KEY-unset}\" \"${KIKO_PAIR-unset}\"",
        },
        { workspace },
      )
      assert.equal(result.exitCode, 0)
      assert.equal(result.stdout, "unset|unset|unset|unset|unset|unset\n")

      const defaults = await runCommand(
        { command: "printf '%s|%s|%s|%s\\n' \"$NO_COLOR\" \"$PAGER\" \"$GIT_PAGER\" \"$GIT_TERMINAL_PROMPT\"" },
        { workspace },
      )
      assert.equal(defaults.stdout, "1|cat|cat|0\n")
    } finally {
      keys.forEach((key, index) => {
        const value = saved[index]
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      })
    }
    for (const name of [
      "KIKO_ACCESS_KEY",
      "VAULT_MASTER_KEY",
      "KIKO_RELAY_KEY",
      "KIKO_SUPERVISED",
      "KIKO_PAIR",
      "OPENCODE_API_KEY",
      "GITHUB_TOKEN",
      "COMPOSIO_API_KEY",
      "VAPID_PRIVATE_KEY",
      "WEBHOOK_EDGE_SECRET",
      "WEBHOOK_SECRETS_JSON",
    ]) {
      assert.ok(SCRUBBED_ENV.includes(name as (typeof SCRUBBED_ENV)[number]), `expected ${name} in SCRUBBED_ENV`)
    }
  })

  it("keeps exactly the output limit untruncated", { skip: !unix }, async () => {
    const workspace = tempDir()
    const result = await runCommand(
      { command: `yes x | head -c ${EXEC_OUTPUT_LIMIT_BYTES}` },
      { workspace },
    )
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdoutTruncated, false)
    assert.equal(Buffer.byteLength(result.stdout, "utf8"), EXEC_OUTPUT_LIMIT_BYTES)
  })

  it("keeps the head and tail when output is too large", { skip: !unix }, async () => {
    const workspace = tempDir()
    const n = EXEC_OUTPUT_LIMIT_BYTES + 24
    const result = await runCommand(
      { command: `printf 'HEAD'; yes x | head -c ${n}; printf 'TAIL'` },
      { workspace },
    )
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdoutTruncated, true)
    assert.equal(result.stderrTruncated, false)
    assert.ok(result.stdout.startsWith("HEAD"))
    assert.ok(result.stdout.endsWith("TAIL"))
    const marker = "\n… [32 bytes omitted] …\n"
    assert.ok(result.stdout.includes(marker))
    assert.equal(result.stdout.length, Math.floor(EXEC_OUTPUT_LIMIT_BYTES / 2) * 2 + marker.length)
  })

  it("truncates stderr as well", { skip: !unix }, async () => {
    const workspace = tempDir()
    const n = EXEC_OUTPUT_LIMIT_BYTES + 24
    const result = await runCommand(
      { command: `( printf 'HEAD'; yes x | head -c ${n}; printf 'TAIL' ) >&2` },
      { workspace },
    )
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, true)
    assert.ok(result.stderr.startsWith("HEAD"))
    assert.ok(result.stderr.endsWith("TAIL"))
    assert.ok(result.stderr.includes("\n… [32 bytes omitted] …\n"))
  })

  it("times out, clamps a tiny timeout to one second, and kills the process group", { skip: !unix }, async () => {
    const workspace = tempDir()
    const clamped = await runCommand({ command: "sleep 30", timeoutMs: 50 }, { workspace })
    assert.equal(clamped.timedOut, true)
    assert.equal(clamped.exitCode, null)
    assert.ok(clamped.durationMs >= 900)
    assert.ok(clamped.durationMs < 6_000)

    const pidFile = join(workspace, "child.pid")
    const command = `sleep 30 & echo $! > '${pidFile.replaceAll("'", "'\\''")}'; wait`
    const result = await runCommand({ command, timeoutMs: 1000 }, { workspace })
    assert.equal(result.timedOut, true)
    assert.equal(result.exitCode, null)
    assert.equal(result.signal, "SIGTERM")
    assert.ok(result.durationMs >= 900)
    assert.ok(result.durationMs < 6_000)

    const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
    assert.ok(Number.isInteger(pid) && pid > 0)
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const deadline = Date.now() + 2_000
    while (alive() && Date.now() < deadline) await sleep(20)
    assert.equal(alive(), false, "the background child should have been killed with its shell")
  })

  it("returns when a background grandchild keeps the pipes open", { skip: !unix }, async () => {
    const workspace = tempDir()
    const pidFile = join(workspace, "background.pid")
    const command = `(sleep 30 & echo $! > ${shellQuote(pidFile)}); echo started`
    const startedAt = Date.now()
    try {
      const result = await runCommand({ command }, { workspace })
      assert.equal(result.exitCode, 0)
      assert.equal(result.stdout, "started\n")
      assert.ok(Date.now() - startedAt < 3_000, `took ${Date.now() - startedAt} ms`)
    } finally {
      await stopBackgroundProcess(pidFile)
    }
  })

  const perlAvailable = spawnSync("perl", ["-e", "exit 0"], { stdio: "ignore", timeout: 10_000 }).status === 0

  it(
    "times out a command whose detached child keeps the pipes open",
    { skip: !unix || !perlAvailable ? "perl not available" : false },
    async () => {
      const workspace = tempDir()
      const command = "perl -e 'use POSIX; if (fork()==0){POSIX::setsid(); sleep 25; exit 0} sleep 25'"
      const startedAt = Date.now()
      const result = await runCommand({ command, timeoutMs: 1000 }, { workspace })
      assert.equal(result.timedOut, true)
      assert.equal(result.exitCode, null)
      assert.ok(Date.now() - startedAt < 6_000, `took ${Date.now() - startedAt} ms`)
    },
  )

  it("does not leak command slots after background grandchild runs", { skip: !unix }, async () => {
    const workspace = tempDir()
    for (let index = 0; index < 10; index += 1) {
      const pidFile = join(workspace, `background-${index}.pid`)
      const command = `(sleep 30 & echo $! > ${shellQuote(pidFile)}); echo started`
      try {
        const result = await runCommand({ command }, { workspace })
        assert.equal(result.exitCode, 0)
        assert.equal(result.stdout, "started\n")
      } finally {
        await stopBackgroundProcess(pidFile)
      }
    }
    const next = await runCommand({ command: "echo again" }, { workspace })
    assert.equal(next.exitCode, 0)
    assert.equal(next.stdout, "again\n")
  })

  it("aborts a running command and kills its process tree", { skip: !unix }, async () => {
    const workspace = tempDir()
    const controller = new AbortController()
    const pending = runCommand({ command: "sleep 30" }, { workspace, signal: controller.signal })
    const timer = setTimeout(() => controller.abort(), 300)
    let result: ExecResult
    try {
      result = await pending
    } finally {
      clearTimeout(timer)
    }
    assert.equal(result.exitCode, null)
    assert.equal(result.timedOut, false)
    assert.ok(result.signal !== null)
    assert.ok(result.durationMs < 6_000)

    const pidFile = join(workspace, "abort-child.pid")
    const controllerWithChild = new AbortController()
    const command = `sleep 30 & echo $! > '${pidFile.replaceAll("'", "'\\''")}'; wait`
    const pendingWithChild = runCommand({ command }, { workspace, signal: controllerWithChild.signal })
    const abortTimer = setTimeout(() => controllerWithChild.abort(), 300)
    let childResult: ExecResult
    try {
      childResult = await pendingWithChild
    } finally {
      clearTimeout(abortTimer)
    }
    assert.equal(childResult.exitCode, null)
    assert.equal(childResult.timedOut, false)
    assert.ok(childResult.signal !== null)
    const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
    assert.ok(Number.isInteger(pid) && pid > 0)
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const deadline = Date.now() + 5_000
    while (alive() && Date.now() < deadline) await sleep(20)
    assert.equal(alive(), false, "the aborted command's child should have been killed with its shell")
  })

  it("rejects an already-aborted command without spawning it", { skip: !unix }, async () => {
    const workspace = tempDir()
    const controller = new AbortController()
    controller.abort()
    const marker = join(workspace, "spawned.txt")
    await rejectsHost(
      runCommand({ command: `touch '${marker.replaceAll("'", "'\\''")}'` }, { workspace, signal: controller.signal }),
      "failed",
      /cancelled/,
    )
    assert.equal(existsSync(marker), false)
  })

  it("runs at most 8 commands at once", { skip: !unix }, async () => {
    const workspace = tempDir()
    const running = Array.from({ length: 8 }, () =>
      runCommand({ command: "sleep 5", timeoutMs: 1000 }, { workspace }),
    )
    await rejectsHost(
      runCommand({ command: "echo too many", timeoutMs: 1000 }, { workspace }),
      "failed",
      /too many commands/,
    )
    const results = await Promise.all(running)
    for (const result of results) assert.equal(result.timedOut, true)
    const next = await runCommand({ command: "echo again" }, { workspace })
    assert.equal(next.stdout, "again\n")
  })

  it("rejects invalid requests", { skip: !unix }, async () => {
    const workspace = tempDir()
    await rejectsHost(runCommand({ command: "" }, { workspace }), "invalid_request")
    await rejectsHost(runCommand({ command: "   \n" }, { workspace }), "invalid_request")
    await rejectsHost(runCommand({ command: "x".repeat(100_001) }, { workspace }), "invalid_request")
    await rejectsHost(runCommand({ command: "echo hi", cwd: "missing" }, { workspace }), "invalid_request", /no such folder: /)
    writeFileSync(join(workspace, "file.txt"), "x")
    await rejectsHost(runCommand({ command: "echo hi", cwd: "file.txt" }, { workspace }), "invalid_request", /no such folder: /)
    await rejectsHost(
      runCommand({ command: "echo hi", timeoutMs: "soon" as unknown as number }, { workspace }),
      "invalid_request",
    )
  })
})

describe("host handler cancel (unix)", () => {
  it("cancels a running command by id, kills its tree, and releases its slot", { skip: !unix }, async () => {
    const root = tempDir()
    const dataDir = join(root, "data")
    const workspace = join(root, "workspace")
    mkdirSync(dataDir, { recursive: true })
    const idle: UpdateStatus = { state: "idle", at: 0 }
    const handler = createHostHandler({
      dataDir,
      protectedRoots: [dataDir],
      version: "1.2.3",
      updater: {
        status: () => idle,
        start: () => ({ state: "downloading", targetVersion: "2.0.0", at: 1 }),
      },
      defaultWorkspace: workspace,
    })
    const post = (path: string, body: unknown) =>
      handler(
        new Request(`http://kiko-host${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )

    const pending = post(HOST_API.exec, { command: "sleep 30", id: "t1" })
    const timer = setTimeout(() => {
      void post(HOST_API.cancel, { id: "t1" })
    }, 300)
    let response: Response
    try {
      response = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("exec did not stop within 5 s")), 5_000)
          timeout.unref()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    assert.equal(response.status, 200)
    const body = (await response.json()) as { ok: boolean; exitCode: number | null; signal: string | null; timedOut: boolean }
    assert.equal(body.ok, true)
    assert.equal(body.exitCode, null)
    assert.ok(body.signal !== null)
    assert.equal(body.timedOut, false)

    const deadline = Date.now() + 5_000
    let remaining = ""
    while (Date.now() < deadline) {
      const pgrep = spawnSync("pgrep", ["-f", "sleep 30"], { encoding: "utf8" })
      remaining = pgrep.status === 0 ? pgrep.stdout.trim() : ""
      if (remaining === "") break
      await sleep(50)
    }
    assert.equal(remaining, "", `sleep 30 should be gone, still running: ${remaining}`)

    const again = await post(HOST_API.cancel, { id: "t1" })
    assert.equal(again.status, 200)
    assert.deepEqual(await again.json(), { ok: true, cancelled: false })

    // The cancelled command released its concurrency slot: all eight slots can start fresh commands.
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_value, index) =>
        post(HOST_API.exec, { command: "sleep 1; echo ok", id: `burst-${index}` }),
      ),
    )
    for (const response of burst) {
      assert.equal(response.status, 200)
      const result = (await response.json()) as { ok: boolean; exitCode: number | null; stdout: string }
      assert.equal(result.ok, true)
      assert.equal(result.exitCode, 0)
      assert.equal(result.stdout, "ok\n")
    }
  })
})

describe("runCommand (windows)", () => {
  it("runs commands with PowerShell and reports its shell", { skip: !windows }, async () => {
    const workspace = tempDir()
    assert.equal(hostShell(), "powershell.exe")
    const result = await runCommand({ command: "Write-Output hello" }, { workspace })
    assert.equal(result.exitCode, 0)
    assert.equal(result.timedOut, false)
    assert.ok(result.stdout.includes("hello"))
  })

  it("times out a long-running PowerShell command", { skip: !windows }, async () => {
    const workspace = tempDir()
    const result = await runCommand({ command: "Start-Sleep -Seconds 30", timeoutMs: 1000 }, { workspace })
    assert.equal(result.timedOut, true)
    assert.equal(result.exitCode, null)
    assert.ok(result.durationMs < 10_000)
  })

  it("keeps an embedded double quote and reports a native exit code", { skip: !windows }, async () => {
    const workspace = tempDir()
    const quoted = await runCommand({ command: 'Write-Output \'say "hi"\'' }, { workspace })
    assert.equal(quoted.exitCode, 0)
    assert.ok(quoted.stdout.includes('say "hi"'))

    const failed = await runCommand({ command: "cmd /c exit 7" }, { workspace })
    assert.equal(failed.exitCode, 7)
  })
})
