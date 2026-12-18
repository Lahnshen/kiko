import { afterEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { HOST_API, type DeviceInfo, type UpdateStatus } from "@kiko/protocol/host"
import type { StoredDevice } from "../src/identity.ts"
import { UpdateRefused, type Updater } from "../src/update.ts"
import { createHostHandler, type HostHandlerOptions } from "../src/host/handler.ts"

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiko-host-handler-"))
  roots.push(dir)
  return dir
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

type Handler = (request: Request) => Promise<Response>

interface Setup {
  root: string
  dataDir: string
  workspace: string
  removed: string[]
  updater: Updater
  handler: Handler
}

const IDLE: UpdateStatus = { state: "idle", at: 1 }

function setup(options: { updater?: Updater; selfUpdate?: boolean } = {}): Setup {
  const root = tempDir()
  const dataDir = join(root, "data")
  const workspace = join(root, "workspace")
  mkdirSync(dataDir, { recursive: true })
  const removed: string[] = []
  const updater: Updater = options.updater ?? {
    status: () => IDLE,
    start: () => ({ state: "downloading", targetVersion: "2.0.0", at: 2000 }),
  }
  const config: HostHandlerOptions = {
    dataDir,
    protectedRoots: [dataDir],
    version: "1.2.3",
    updater,
    defaultWorkspace: workspace,
    selfUpdate: options.selfUpdate ?? true,
    onDeviceRemoved: (id) => removed.push(id),
  }
  return { root, dataDir, workspace, removed, updater, handler: createHostHandler(config) }
}

const request = (handler: Handler, path: string, init?: RequestInit): Promise<Response> =>
  handler(new Request(`http://kiko-host${path}`, init))

const send = (
  handler: Handler,
  path: string,
  method: string,
  body?: unknown,
  origin = "http://kiko-host",
): Promise<Response> =>
  handler(
    new Request(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
  )

async function bodyOf<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T
}

async function expectJson(response: Response, expected: Record<string, unknown>): Promise<void> {
  expect(await bodyOf<Record<string, unknown>>(response)).toEqual(expected)
}

function makeStoredDevice(
  name: string,
  publicKeyBytes: Uint8Array,
  addedAt: number,
  lastSeenAt: number | null,
): StoredDevice {
  const hash = createHash("sha256").update(publicKeyBytes).digest()
  const id = hash.subarray(0, 8).toString("hex")
  const fingerprint = (id.match(/.{4}/g) ?? []).join(" ")
  return {
    id,
    name,
    fingerprint,
    addedAt,
    lastSeenAt,
    publicKey: Buffer.from(publicKeyBytes).toString("base64url"),
  }
}

const storedDevices: StoredDevice[] = [
  makeStoredDevice("Laptop", Uint8Array.from({ length: 65 }, (_, index) => (index % 251) + 1), 1000, 2000),
  makeStoredDevice("Phone", Uint8Array.from({ length: 65 }, (_, index) => ((index * 7) % 253) + 2), 3000, null),
]

const expectedDevices: DeviceInfo[] = storedDevices.map(({ id, name, fingerprint, addedAt, lastSeenAt }) => ({
  id,
  name,
  fingerprint,
  addedAt,
  lastSeenAt,
}))

function writeDevices(dataDir: string, devices: readonly StoredDevice[] = storedDevices): void {
  writeFileSync(join(dataDir, "devices.json"), JSON.stringify({ v: 1, devices }, null, 2))
}

describe("host handler routing and info", () => {
  it("answers GET /info whatever the origin, as JSON", async () => {
    const { handler, workspace } = setup()
    const response = await request(handler, HOST_API.info, undefined)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8")
    const body = await bodyOf<{
      ok: boolean
      version: string
      platform: string
      arch: string
      hostname: string
      user: string
      shell: string
      selfUpdate: boolean
      computer: { enabled: boolean; mode: string; background: boolean; workspace: string }
      update: UpdateStatus
    }>(response)
    expect(body.ok).toBe(true)
    expect(body.version).toBe("1.2.3")
    expect(body.platform).toBe(process.platform)
    expect(body.arch).toBe(process.arch)
    expect(body.hostname).toBe(hostname())
    expect(typeof body.user).toBe("string")
    expect(body.shell.length).toBeGreaterThan(0)
    expect(body.selfUpdate).toBe(true)
    expect(body.computer).toEqual({ enabled: true, mode: "ask", background: false, workspace })
    expect(body.update).toEqual(IDLE)

    const otherOrigin = await send(handler, HOST_API.info, "GET", undefined, "http://elsewhere.example")
    expect(otherOrigin.status).toBe(200)
    expect((await bodyOf(otherOrigin)).ok).toBe(true)
  })

  it("reports selfUpdate false when not installed as a service", async () => {
    const { handler } = setup({ selfUpdate: false })
    const response = await request(handler, HOST_API.info)
    expect((await bodyOf<{ selfUpdate: boolean }>(response)).selfUpdate).toBe(false)
  })

  it("returns 404 not_found for unknown paths", async () => {
    const { handler } = setup()
    for (const path of ["/nope", "/devices/", "/devices/a/b", "/info/"]) {
      const response = await request(handler, path)
      expect(response.status).toBe(404)
      const body = await bodyOf<{ ok: boolean; error: string }>(response)
      expect(body.ok).toBe(false)
      expect(body.error).toBe("not_found")
    }
  })

  it("returns 405 invalid_request for the wrong method", async () => {
    const { handler } = setup()
    const cases: Array<[string, string]> = [
      [HOST_API.info, "POST"],
      [HOST_API.exec, "GET"],
      [HOST_API.cancel, "GET"],
      [HOST_API.resolve, "GET"],
      [HOST_API.read, "PUT"],
      [HOST_API.write, "DELETE"],
      [HOST_API.list, "GET"],
      [HOST_API.settings, "DELETE"],
      [HOST_API.devices, "PUT"],
      [HOST_API.device("0123456789abcdef"), "POST"],
      [HOST_API.update, "DELETE"],
    ]
    for (const [path, method] of cases) {
      const response = await send(handler, path, method, method === "POST" || method === "PUT" ? {} : undefined)
      expect(response.status).toBe(405)
      const body = await bodyOf<{ ok: boolean; error: string; message: string }>(response)
      expect(body).toEqual({ ok: false, error: "invalid_request", message: "method not allowed" })
    }
  })

  it("rejects invalid JSON bodies and wrong field types with 400", async () => {
    const { handler } = setup()
    const badJson = await send(handler, HOST_API.exec, "POST", "{not json")
    expect(badJson.status).toBe(400)
    expect((await bodyOf<{ error: string }>(badJson)).error).toBe("invalid_request")

    for (const path of [HOST_API.exec, HOST_API.cancel, HOST_API.read, HOST_API.write, HOST_API.list]) {
      const arrayBody = await send(handler, path, "POST", [1, 2, 3])
      expect(arrayBody.status).toBe(400)
      expect((await bodyOf<{ error: string }>(arrayBody)).error).toBe("invalid_request")
    }

    const badFields: Array<[string, Record<string, unknown>]> = [
      [HOST_API.exec, { command: 5 }],
      [HOST_API.exec, { command: "echo hi", cwd: 5 }],
      [HOST_API.exec, { command: "echo hi", timeoutMs: "soon" }],
      [HOST_API.exec, { command: "echo hi", id: 7 }],
      [HOST_API.exec, { command: "echo hi", id: "" }],
      [HOST_API.exec, { command: "echo hi", id: "has space" }],
      [HOST_API.exec, { command: "echo hi", id: "a".repeat(65) }],
      [HOST_API.cancel, {}],
      [HOST_API.cancel, { id: 7 }],
      [HOST_API.cancel, { id: "bad/id" }],
      [HOST_API.read, { path: 5 }],
      [HOST_API.read, { path: "a.txt", offset: "1" }],
      [HOST_API.read, { path: "a.txt", exact: "yes" }],
      [HOST_API.resolve, { path: 5 }],
      [HOST_API.write, { path: "a.txt" }],
      [HOST_API.write, { path: "a.txt", content: "x", encoding: "hex" }],
      [HOST_API.write, { path: "a.txt", content: "x", append: "yes" }],
      [HOST_API.write, { path: "a.txt", content: "x", exact: 1 }],
      [HOST_API.list, { path: 5 }],
      [HOST_API.list, { exact: "yes" }],
    ]
    for (const [path, body] of badFields) {
      const response = await send(handler, path, "POST", body)
      expect(response.status).toBe(400)
      expect((await bodyOf<{ error: string }>(response)).error).toBe("invalid_request")
    }
  })

  it("rejects bodies larger than 40 MiB with 413 too_large", async () => {
    const { handler } = setup()
    const huge = `{"path":"huge.txt","content":"${"a".repeat(41 * 1024 * 1024)}"}`
    const response = await send(handler, HOST_API.write, "POST", huge)
    expect(response.status).toBe(413)
    const body = await bodyOf<Record<string, unknown>>(response)
    expect(body).toEqual({
      ok: false,
      error: "too_large",
      message: "request body is too large",
    })
  })
})

describe("computer endpoints", () => {
  it("writes, reads, lists and runs commands", async () => {
    const { handler, workspace } = setup()

    const writeResponse = await send(handler, HOST_API.write, "POST", {
      path: "notes/hello.txt",
      content: "hello computer",
    })
    expect(writeResponse.status).toBe(200)
    await expectJson(writeResponse, {
      ok: true,
      path: join(workspace, "notes", "hello.txt"),
      size: 14,
    })
    expect(readFileSync(join(workspace, "notes", "hello.txt"), "utf8")).toBe("hello computer")

    const readResponse = await send(handler, HOST_API.read, "POST", { path: "notes/hello.txt" })
    expect(readResponse.status).toBe(200)
    await expectJson(readResponse, {
      ok: true,
      path: join(workspace, "notes", "hello.txt"),
      size: 14,
      encoding: "utf8",
      content: "hello computer",
      truncated: false,
    })

    const rangeResponse = await send(handler, HOST_API.read, "POST", { path: "notes/hello.txt", offset: 6, length: 5 })
    expect(await bodyOf(rangeResponse)).toMatchObject({ ok: true, content: "compu", truncated: true })

    const listResponse = await send(handler, HOST_API.list, "POST", {})
    const rootList = await bodyOf<{ ok: boolean; path: string; entries: Array<{ name: string; type: string }> }>(
      listResponse,
    )
    expect(rootList.ok).toBe(true)
    expect(rootList.path).toBe(workspace)
    expect(rootList.entries.find((entry) => entry.name === "notes")?.type).toBe("directory")

    const nestedList = await bodyOf<{ entries: Array<{ name: string; type: string; size: number }> }>(
      await send(handler, HOST_API.list, "POST", { path: "notes" }),
    )
    expect(nestedList.entries).toEqual([
      expect.objectContaining({ name: "hello.txt", type: "file", size: 14 }),
    ])

    const command = process.platform === "win32" ? "Write-Output hi" : "echo hi"
    const execResponse = await send(handler, HOST_API.exec, "POST", { command })
    expect(execResponse.status).toBe(200)
    const exec = await bodyOf<{ ok: boolean; exitCode: number | null; stdout: string; cwd: string }>(execResponse)
    expect(exec.ok).toBe(true)
    expect(exec.exitCode).toBe(0)
    expect(exec.stdout).toContain("hi")
    expect(exec.cwd).toBe(resolve(workspace))
  })

  it("validates exec ids, rejects a duplicate running id, and cancels by id", async () => {
    const { handler } = setup()
    const invalid = { ok: false, error: "invalid_request", message: "id must be 1–64 letters, digits, - or _" }
    for (const id of ["", "has space", "bad/id", "a".repeat(65), 7, null]) {
      const response = await send(handler, HOST_API.exec, "POST", { command: "echo hi", id })
      expect(response.status).toBe(400)
      await expectJson(response, invalid)
    }
    for (const body of [{}, { id: "" }, { id: "bad/id" }, { id: 7 }]) {
      const response = await send(handler, HOST_API.cancel, "POST", body)
      expect(response.status).toBe(400)
      await expectJson(response, invalid)
    }

    const unknown = await send(handler, HOST_API.cancel, "POST", { id: "never-started" })
    expect(unknown.status).toBe(200)
    await expectJson(unknown, { ok: true, cancelled: false })

    const command = process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30"
    const first = send(handler, HOST_API.exec, "POST", { command, id: "dup-1" })
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 250))
    const duplicate = await send(handler, HOST_API.exec, "POST", { command, id: "dup-1" })
    expect(duplicate.status).toBe(400)
    await expectJson(duplicate, {
      ok: false,
      error: "invalid_request",
      message: "a command with this id is running",
    })

    const cancel = await send(handler, HOST_API.cancel, "POST", { id: "dup-1" })
    expect(cancel.status).toBe(200)
    await expectJson(cancel, { ok: true, cancelled: true })
    const firstResponse = await first
    expect(firstResponse.status).toBe(200)
    const firstBody = await bodyOf<{ ok: boolean; exitCode: number | null; signal: string | null }>(firstResponse)
    expect(firstBody.ok).toBe(true)
    expect(firstBody.exitCode).toBeNull()
    expect(firstBody.signal).not.toBeNull()

    const again = await send(handler, HOST_API.cancel, "POST", { id: "dup-1" })
    expect(again.status).toBe(200)
    await expectJson(again, { ok: true, cancelled: false })
  })

  it("returns not_found and invalid_request from file and command operations", async () => {
    const { handler } = setup()
    const missing = await send(handler, HOST_API.read, "POST", { path: "missing.txt" })
    expect(missing.status).toBe(404)
    expect((await bodyOf<{ error: string }>(missing)).error).toBe("not_found")

    const directory = await send(handler, HOST_API.read, "POST", { path: "." })
    expect(directory.status).toBe(400)
    expect((await bodyOf<{ error: string }>(directory)).error).toBe("invalid_request")

    const badBase64 = await send(handler, HOST_API.write, "POST", {
      path: "a.bin",
      content: "not base64!!",
      encoding: "base64",
    })
    expect(badBase64.status).toBe(400)

    const badCwd = await send(handler, HOST_API.exec, "POST", { command: "echo hi", cwd: "nope" })
    expect(badCwd.status).toBe(400)
    const body = await bodyOf<{ error: string; message: string }>(badCwd)
    expect(body.error).toBe("invalid_request")
    expect(body.message).toMatch(/no such folder: /)
  })

  it("refuses computer routes with 403 when disabled in settings", async () => {
    const { handler, workspace } = setup()

    const offResponse = await send(handler, HOST_API.settings, "PUT", { enabled: false })
    expect(offResponse.status).toBe(200)
    await expectJson(offResponse, {
      ok: true,
      enabled: false,
      mode: "ask",
      background: false,
      workspace,
    })

    const attempts: Array<[string, Record<string, unknown>]> = [
      [HOST_API.exec, { command: "echo hi" }],
      [HOST_API.read, { path: "a.txt" }],
      [HOST_API.write, { path: "a.txt", content: "x" }],
      [HOST_API.list, {}],
    ]
    for (const [path, body] of attempts) {
      const response = await send(handler, path, "POST", body)
      expect(response.status).toBe(403)
      await expectJson(response, {
        ok: false,
        error: "computer_disabled",
        message: "Computer access is off in Settings.",
      })
    }

    // Stopping a command still works with access off.
    const cancelOff = await send(handler, HOST_API.cancel, "POST", { id: "t1" })
    expect(cancelOff.status).toBe(200)
    await expectJson(cancelOff, { ok: true, cancelled: false })

    const info = await bodyOf<{ computer: { enabled: boolean } }>(await request(handler, HOST_API.info))
    expect(info.computer.enabled).toBe(false)
    const settings = await bodyOf<{ ok: boolean; enabled: boolean }>(await request(handler, HOST_API.settings))
    expect(settings).toMatchObject({ ok: true, enabled: false })

    const onResponse = await send(handler, HOST_API.settings, "PUT", { enabled: true })
    expect(onResponse.status).toBe(200)
    const execResponse = await send(handler, HOST_API.exec, "POST", {
      command: process.platform === "win32" ? "Write-Output hi" : "echo hi",
    })
    expect(execResponse.status).toBe(200)
  })

  it("refuses read, write, list and exec cwd inside the data dir with 403 protected_path", async () => {
    const { handler, dataDir, workspace } = setup()
    writeFileSync(join(dataDir, "secret.txt"), "keys")
    const protectedMessage = `Kiko's own folder is off limits: ${realpathSync.native(dataDir)}`
    const attempts: Array<[string, Record<string, unknown>]> = [
      [HOST_API.read, { path: join(dataDir, "secret.txt") }],
      [HOST_API.read, { path: join(dataDir, "missing.txt") }],
      [HOST_API.read, { path: join(workspace, "..", "data", "secret.txt") }],
      [HOST_API.write, { path: join(dataDir, "new.txt"), content: "x" }],
      [HOST_API.write, { path: join(dataDir, "nested", "new.txt"), content: "x" }],
      [HOST_API.list, { path: dataDir }],
      [HOST_API.exec, { command: "echo hi", cwd: dataDir }],
    ]
    for (const [path, body] of attempts) {
      const response = await send(handler, path, "POST", body)
      expect(response.status).toBe(403)
      await expectJson(response, { ok: false, error: "protected_path", message: protectedMessage })
    }
    expect(existsSync(join(dataDir, "new.txt"))).toBe(false)

    const write = await send(handler, HOST_API.write, "POST", { path: "inside.txt", content: "ok" })
    expect(write.status).toBe(200)
    const readResponse = await send(handler, HOST_API.read, "POST", { path: "inside.txt" })
    expect(await bodyOf(readResponse)).toMatchObject({ ok: true, content: "ok" })
    const listResponse = await send(handler, HOST_API.list, "POST", {})
    expect((await bodyOf<{ entries: Array<{ name: string }> }>(listResponse)).entries.map((e) => e.name)).toContain(
      "inside.txt",
    )
    const execResponse = await send(handler, HOST_API.exec, "POST", {
      command: process.platform === "win32" ? "Write-Output hi" : "echo hi",
    })
    expect(execResponse.status).toBe(200)
  })

  it("refuses a workspace symlink that points into the data dir", async () => {
    const { handler, dataDir, workspace } = setup()
    writeFileSync(join(dataDir, "secret.txt"), "keys")
    mkdirSync(workspace, { recursive: true })
    let linked = false
    try {
      symlinkSync(dataDir, join(workspace, "link"), "dir")
      linked = true
    } catch {
      linked = false
    }
    if (!linked) return
    const response = await send(handler, HOST_API.read, "POST", { path: "link/secret.txt" })
    expect(response.status).toBe(403)
    expect((await bodyOf<{ error: string }>(response)).error).toBe("protected_path")
  })

  it("gets and updates settings through the handler", async () => {
    const { handler, dataDir, root, workspace } = setup()
    const initial = await request(handler, HOST_API.settings)
    expect(initial.status).toBe(200)
    await expectJson(initial, { ok: true, enabled: true, mode: "ask", background: false, workspace })

    const other = resolve(root, "other-workspace")
    const update = await send(handler, HOST_API.settings, "PUT", { mode: "auto", workspace: other, extra: true })
    expect(update.status).toBe(200)
    await expectJson(update, { ok: true, enabled: true, mode: "auto", background: false, workspace: other })
    await expectJson(await request(handler, HOST_API.settings), {
      ok: true,
      enabled: true,
      mode: "auto",
      background: false,
      workspace: other,
    })
    const stored = JSON.parse(readFileSync(join(dataDir, "host.json"), "utf8"))
    expect(stored).toEqual({ v: 1, enabled: true, mode: "auto", background: false, workspace: other })

    const reset = await send(handler, HOST_API.settings, "PUT", { workspace: "" })
    expect((await bodyOf<{ workspace: string }>(reset)).workspace).toBe(workspace)

    for (const patch of [
      { mode: "sometimes" },
      { enabled: "yes" },
      { background: "yes" },
      { workspace: "relative/dir" },
      [1],
      "text",
    ]) {
      const response = await send(handler, HOST_API.settings, "PUT", patch)
      expect(response.status).toBe(400)
      expect((await bodyOf<{ error: string }>(response)).error).toBe("invalid_request")
    }
  })

  it("round-trips background and refuses a workspace inside a protected root", async () => {
    const { handler, dataDir, workspace } = setup()
    const enabled = await send(handler, HOST_API.settings, "PUT", { mode: "auto", background: true })
    expect(enabled.status).toBe(200)
    await expectJson(enabled, { ok: true, enabled: true, mode: "auto", background: true, workspace })
    expect((await bodyOf<{ background: boolean }>(await request(handler, HOST_API.settings))).background).toBe(true)
    expect(JSON.parse(readFileSync(join(dataDir, "host.json"), "utf8")).background).toBe(true)
    const info = await bodyOf<{ computer: { background: boolean } }>(await request(handler, HOST_API.info))
    expect(info.computer.background).toBe(true)

    const refused = await send(handler, HOST_API.settings, "PUT", { workspace: dataDir })
    expect(refused.status).toBe(403)
    expect((await bodyOf<{ error: string }>(refused)).error).toBe("protected_path")
    expect(
      (await bodyOf<{ workspace: string }>(await request(handler, HOST_API.settings))).workspace,
    ).toBe(workspace)
  })

  it("resolves paths behind computer access and refuses protected targets", async () => {
    const { handler, dataDir, root, workspace } = setup()
    mkdirSync(workspace, { recursive: true })
    const realWorkspace = realpathSync.native(workspace)
    writeFileSync(join(workspace, "exists.txt"), "x")
    const outside = join(root, "outside.txt")
    writeFileSync(outside, "x")

    const workspaceDefault = await send(handler, HOST_API.resolve, "POST", {})
    expect(workspaceDefault.status).toBe(200)
    await expectJson(workspaceDefault, {
      ok: true,
      path: realWorkspace,
      insideWorkspace: true,
      exists: true,
    })
    const empty = await send(handler, HOST_API.resolve, "POST", { path: "" })
    await expectJson(empty, { ok: true, path: realWorkspace, insideWorkspace: true, exists: true })

    const missingInside = await send(handler, HOST_API.resolve, "POST", { path: "notes/new.txt" })
    await expectJson(missingInside, {
      ok: true,
      path: join(realWorkspace, "notes", "new.txt"),
      insideWorkspace: true,
      exists: false,
    })
    const existing = await send(handler, HOST_API.resolve, "POST", { path: "exists.txt" })
    await expectJson(existing, { ok: true, path: join(realWorkspace, "exists.txt"), insideWorkspace: true, exists: true })
    const outsideResult = await send(handler, HOST_API.resolve, "POST", { path: outside })
    await expectJson(outsideResult, {
      ok: true,
      path: join(realpathSync.native(root), "outside.txt"),
      insideWorkspace: false,
      exists: true,
    })

    writeFileSync(join(dataDir, "secret.txt"), "keys")
    const protectedResult = await send(handler, HOST_API.resolve, "POST", { path: join(dataDir, "secret.txt") })
    expect(protectedResult.status).toBe(403)
    expect((await bodyOf<{ error: string }>(protectedResult)).error).toBe("protected_path")

    let linked = false
    try {
      symlinkSync(join(dataDir, "host.json"), join(workspace, "dangling-protected"))
      linked = true
    } catch {
      linked = false
    }
    if (linked) {
      const danglingResolve = await send(handler, HOST_API.resolve, "POST", { path: "dangling-protected" })
      expect(danglingResolve.status).toBe(403)
      expect((await bodyOf<{ error: string }>(danglingResolve)).error).toBe("protected_path")
      const danglingWrite = await send(handler, HOST_API.write, "POST", {
        path: "dangling-protected",
        content: "{}",
      })
      expect(danglingWrite.status).toBe(403)
      expect((await bodyOf<{ error: string }>(danglingWrite)).error).toBe("protected_path")
      expect(existsSync(join(dataDir, "host.json"))).toBe(false)
    }
  })

  it("refuses exact read, write and list through symbolic links with path_changed", async () => {
    const { handler, workspace } = setup()
    mkdirSync(join(workspace, "realdir"), { recursive: true })
    const realWorkspace = realpathSync.native(workspace)
    writeFileSync(join(workspace, "real.txt"), "original")
    let linked = false
    try {
      symlinkSync(join(workspace, "real.txt"), join(workspace, "link.txt"))
      symlinkSync(join(workspace, "realdir"), join(workspace, "linkdir"), "dir")
      linked = true
    } catch {
      linked = false
    }
    if (!linked) return
    const changed = { ok: false, error: "path_changed", message: "The path now leads somewhere else; ask again." }
    const exactRead = await send(handler, HOST_API.read, "POST", { path: "link.txt", exact: true })
    expect(exactRead.status).toBe(409)
    await expectJson(exactRead, changed)
    const exactWrite = await send(handler, HOST_API.write, "POST", {
      path: "link.txt",
      content: "changed",
      exact: true,
    })
    expect(exactWrite.status).toBe(409)
    await expectJson(exactWrite, changed)
    expect(readFileSync(join(workspace, "real.txt"), "utf8")).toBe("original")
    const exactList = await send(handler, HOST_API.list, "POST", { path: "linkdir", exact: true })
    expect(exactList.status).toBe(409)
    await expectJson(exactList, changed)

    const plainRead = await send(handler, HOST_API.read, "POST", { path: "link.txt" })
    expect(plainRead.status).toBe(200)
    expect((await bodyOf<{ content: string }>(plainRead)).content).toBe("original")
    // A path the backend got from /resolve is already canonical, so exact requests use that absolute path.
    const exactReal = await send(handler, HOST_API.read, "POST", {
      path: join(realWorkspace, "real.txt"),
      exact: true,
    })
    expect(exactReal.status).toBe(200)
    const exactRealWrite = await send(handler, HOST_API.write, "POST", {
      path: join(realWorkspace, "real.txt"),
      content: "exact",
      exact: true,
    })
    expect(exactRealWrite.status).toBe(200)
    const exactRealList = await send(handler, HOST_API.list, "POST", {
      path: join(realWorkspace, "realdir"),
      exact: true,
    })
    expect(exactRealList.status).toBe(200)
  })

  it("does not leave an exec id registered after a request validation error", async () => {
    const { handler } = setup()
    const bad = await send(handler, HOST_API.exec, "POST", { id: "reuse-me", command: "echo hi", cwd: 5 })
    expect(bad.status).toBe(400)
    expect((await bodyOf<{ error: string }>(bad)).error).toBe("invalid_request")
    const command = process.platform === "win32" ? "Write-Output hi" : "echo hi"
    const good = await send(handler, HOST_API.exec, "POST", { id: "reuse-me", command })
    expect(good.status).toBe(200)
    const result = await bodyOf<{ ok: boolean; exitCode: number | null; stdout: string }>(good)
    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain("hi")
  })
})

describe("devices", () => {
  it("lists devices without their public keys", async () => {
    const { handler, dataDir } = setup()
    writeDevices(dataDir)
    const response = await request(handler, HOST_API.devices)
    expect(response.status).toBe(200)
    const body = await bodyOf<{ ok: boolean; devices: DeviceInfo[] }>(response)
    expect(body.ok).toBe(true)
    expect(body.devices).toEqual(expectedDevices)
    for (const device of body.devices) expect("publicKey" in device).toBe(false)
  })

  it("removes a device and calls onDeviceRemoved once", async () => {
    const { handler, dataDir, removed } = setup()
    writeDevices(dataDir)
    const id = storedDevices[0]!.id
    const response = await request(handler, HOST_API.device(id), { method: "DELETE" })
    expect(response.status).toBe(200)
    await expectJson(response, { ok: true, removed: true })
    expect(removed).toEqual([id])

    const again = await request(handler, HOST_API.device(id), { method: "DELETE" })
    await expectJson(again, { ok: true, removed: false })
    expect(removed).toEqual([id])

    const unknown = await request(handler, HOST_API.device("nope"), { method: "DELETE" })
    await expectJson(unknown, { ok: true, removed: false })
    expect(removed).toEqual([id])

    const list = await bodyOf<{ devices: DeviceInfo[] }>(await request(handler, HOST_API.devices))
    expect(list.devices).toHaveLength(1)
    expect(list.devices[0]?.id).toBe(storedDevices[1]!.id)
  })

  it("rejects a malformed percent-encoded device id", async () => {
    const { handler } = setup()
    const response = await request(handler, "/devices/%E0%A4%A", { method: "DELETE" })
    expect(response.status).toBe(400)
    expect((await bodyOf<{ error: string }>(response)).error).toBe("invalid_request")
  })
})

describe("updates", () => {
  it("returns the update status and starts an update with 202", async () => {
    let started = false
    const downloading: UpdateStatus = { state: "downloading", targetVersion: "2.0.0", at: 2000 }
    const updater: Updater = {
      status: () => (started ? downloading : IDLE),
      start: () => {
        started = true
        return downloading
      },
    }
    const { handler } = setup({ updater })
    const before = await request(handler, HOST_API.update)
    expect(before.status).toBe(200)
    await expectJson(before, { ok: true, ...IDLE })

    const startResponse = await request(handler, HOST_API.update, { method: "POST" })
    expect(startResponse.status).toBe(202)
    await expectJson(startResponse, { ok: true, ...downloading })
    await expectJson(await request(handler, HOST_API.update), { ok: true, ...downloading })
  })

  it("maps UpdateRefused to its failure code with 409", async () => {
    for (const code of ["update_unavailable", "update_in_progress"] as const) {
      const updater: Updater = {
        status: () => IDLE,
        start: () => {
          throw new UpdateRefused(code, "cannot update now")
        },
      }
      const { handler } = setup({ updater })
      const response = await request(handler, HOST_API.update, { method: "POST" })
      expect(response.status).toBe(409)
      await expectJson(response, { ok: false, error: code, message: "cannot update now" })
    }
  })

  it("turns unexpected exceptions into 500 failed without a stack", async () => {
    const broken: Updater = {
      status: () => {
        throw new Error("status exploded")
      },
      start: () => {
        throw new Error("start exploded")
      },
    }
    const { handler } = setup({ updater: broken })
    const statusResponse = await request(handler, HOST_API.update)
    expect(statusResponse.status).toBe(500)
    const statusText = await statusResponse.text()
    expect(JSON.parse(statusText)).toEqual({ ok: false, error: "failed", message: "status exploded" })
    expect(statusText).not.toContain("stack")
    expect(statusText).not.toContain("    at ")

    const startResponse = await request(handler, HOST_API.update, { method: "POST" })
    expect(startResponse.status).toBe(500)
    await expectJson(startResponse, { ok: false, error: "failed", message: "start exploded" })
  })
})
