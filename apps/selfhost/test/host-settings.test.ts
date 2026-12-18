import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { ComputerSettings, HostFailureCode } from "@kiko/protocol/host"
import { HostRequestError } from "../src/host/errors.ts"
import { defaultWorkspace, readComputerSettings, updateComputerSettings } from "../src/host/settings.ts"

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiko-host-settings-"))
  roots.push(dir)
  return dir
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

function expectHostError(fn: () => unknown, code: HostFailureCode): HostRequestError {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HostRequestError)
  const hostError = caught as HostRequestError
  expect(hostError.code).toBe(code)
  return hostError
}

describe("defaultWorkspace", () => {
  it("uses a non-empty KIKO_WORKSPACE, trimmed", () => {
    expect(defaultWorkspace({ KIKO_WORKSPACE: "  /srv/work  " })).toBe("/srv/work")
  })

  it("falls back to ~/Kiko", () => {
    expect(defaultWorkspace({})).toBe(join(homedir(), "Kiko"))
    expect(defaultWorkspace({ KIKO_WORKSPACE: "   " })).toBe(join(homedir(), "Kiko"))
  })
})

describe("readComputerSettings", () => {
  const defaults: ComputerSettings = { enabled: true, mode: "ask", background: false, workspace: "/fallback" }
  const safe: ComputerSettings = { enabled: false, mode: "ask", background: false, workspace: "/fallback" }

  it("returns defaults when the file is missing", () => {
    const dataDir = join(tempDir(), "does-not-exist")
    expect(readComputerSettings(dataDir, "/fallback")).toEqual(defaults)
  })

  it("keeps access off when the file is corrupt or not an object", () => {
    const dataDir = tempDir()
    writeFileSync(join(dataDir, "host.json"), "{not json")
    expect(readComputerSettings(dataDir, "/fallback")).toEqual(safe)
    writeFileSync(join(dataDir, "host.json"), "[1, 2, 3]")
    expect(readComputerSettings(dataDir, "/fallback")).toEqual(safe)
    writeFileSync(join(dataDir, "host.json"), "\"text\"")
    expect(readComputerSettings(dataDir, "/fallback")).toEqual(safe)
  })

  it("reads stored values and defaults a missing background field to false", () => {
    const dataDir = tempDir()
    const storedWorkspace = resolve(tempDir(), "work")
    writeFileSync(join(dataDir, "host.json"), JSON.stringify({ v: 1, enabled: false, mode: "auto", workspace: storedWorkspace }))
    expect(readComputerSettings(dataDir, "/fallback")).toEqual({
      enabled: false,
      mode: "auto",
      background: false,
      workspace: storedWorkspace,
    })
    writeFileSync(
      join(dataDir, "host.json"),
      JSON.stringify({ v: 1, enabled: true, mode: "auto", background: true, workspace: storedWorkspace }),
    )
    expect(readComputerSettings(dataDir, "/fallback")).toEqual({
      enabled: true,
      mode: "auto",
      background: true,
      workspace: storedWorkspace,
    })
  })

  it("uses the fallback workspace for null or empty, but keeps access off for a wrongly shaped workspace", () => {
    const dataDir = tempDir()
    for (const workspace of [null, ""]) {
      writeFileSync(join(dataDir, "host.json"), JSON.stringify({ v: 1, enabled: true, mode: "ask", workspace }))
      expect(readComputerSettings(dataDir, "/fallback")).toEqual(defaults)
    }
    for (const workspace of ["relative/path", 42]) {
      writeFileSync(join(dataDir, "host.json"), JSON.stringify({ v: 1, enabled: true, mode: "ask", workspace }))
      expect(readComputerSettings(dataDir, "/fallback")).toEqual(safe)
    }
  })

  it("keeps access off when stored fields have the wrong shape", () => {
    const dataDir = tempDir()
    const badStored = [
      { v: 1, enabled: "yes", mode: "ask", workspace: null },
      { v: 1, enabled: true, mode: "sometimes", workspace: null },
      { v: 1, enabled: true, mode: "ask", background: "yes", workspace: null },
      { v: 1, mode: "ask", workspace: null },
    ]
    for (const stored of badStored) {
      writeFileSync(join(dataDir, "host.json"), JSON.stringify(stored))
      expect(readComputerSettings(dataDir, "/fallback")).toEqual(safe)
    }
  })
})

describe("updateComputerSettings", () => {
  it("applies and persists a patch, merging with previous settings", () => {
    const dataDir = join(tempDir(), "data")
    const workspace = resolve(tempDir(), "workspace")
    expect(updateComputerSettings(dataDir, {}, "/fallback")).toEqual({
      enabled: true,
      mode: "ask",
      background: false,
      workspace: "/fallback",
    })

    const updated = updateComputerSettings(
      dataDir,
      { enabled: false, mode: "auto", background: true, workspace },
      "/fallback",
    )
    expect(updated).toEqual({ enabled: false, mode: "auto", background: true, workspace })
    expect(readComputerSettings(dataDir, "/fallback")).toEqual(updated)

    const merged = updateComputerSettings(dataDir, { mode: "ask" }, "/fallback")
    // Going back to asking turns background use off, so a later switch to "auto" starts from off.
    expect(merged).toEqual({ enabled: false, mode: "ask", background: false, workspace })
    const stored = JSON.parse(readFileSync(join(dataDir, "host.json"), "utf8"))
    expect(stored).toEqual({ v: 1, enabled: false, mode: "ask", background: false, workspace })
    expect(updateComputerSettings(dataDir, { mode: "auto" }, "/fallback").background).toBe(false)
  })

  it("defaults background to false and rejects a non-boolean background", () => {
    const dataDir = tempDir()
    expect(updateComputerSettings(dataDir, {}, "/fallback").background).toBe(false)
    // In "ask" mode background use stays off whatever is asked for.
    expect(updateComputerSettings(dataDir, { background: true }, "/fallback").background).toBe(false)
    expect(updateComputerSettings(dataDir, { mode: "auto", background: true }, "/fallback").background).toBe(true)
    for (const background of ["yes", 1, null]) {
      expectHostError(() => updateComputerSettings(dataDir, { background }, "/fallback"), "invalid_request")
    }
  })

  it("turns a corrupt file into safe defaults until the owner saves settings again", () => {
    const dataDir = tempDir()
    writeFileSync(join(dataDir, "host.json"), "{not json")
    expect(readComputerSettings(dataDir, "/fallback")).toEqual({
      enabled: false,
      mode: "ask",
      background: false,
      workspace: "/fallback",
    })
    const merged = updateComputerSettings(dataDir, { mode: "auto" }, "/fallback")
    expect(merged).toEqual({ enabled: false, mode: "auto", background: false, workspace: "/fallback" })
    const saved = updateComputerSettings(dataDir, { enabled: true }, "/fallback")
    expect(saved.enabled).toBe(true)
    expect(readComputerSettings(dataDir, "/fallback")).toEqual(saved)
  })

  it("refuses a workspace whose canonical path is inside a protected root", () => {
    const dataDir = tempDir()
    const protectedDir = tempDir()
    writeFileSync(join(protectedDir, "secret.txt"), "keys")
    const root = realpathSync.native(protectedDir)
    expectHostError(() => updateComputerSettings(dataDir, { workspace: protectedDir }, "/fallback", [root]), "protected_path")
    expectHostError(() => updateComputerSettings(dataDir, { workspace: join(protectedDir, "new") }, "/fallback", [root]), "protected_path")

    const outside = tempDir()
    const link = join(outside, "link-to-protected")
    try {
      symlinkSync(protectedDir, link, "dir")
    } catch {
      return
    }
    expectHostError(() => updateComputerSettings(dataDir, { workspace: link }, "/fallback", [root]), "protected_path")
    expect(updateComputerSettings(dataDir, { workspace: outside }, "/fallback", [root]).workspace).toBe(resolve(outside))
  })

  it("writes the settings file with mode 0600", () => {
    withModeCheck(() => {
      const dataDir = tempDir()
      updateComputerSettings(dataDir, { enabled: true }, "/fallback")
      expect(statSync(join(dataDir, "host.json")).mode & 0o777).toBe(0o600)
    })
  })

  it('treats "" as the default workspace', () => {
    const dataDir = tempDir()
    expect(updateComputerSettings(dataDir, { workspace: "/somewhere" }, "/fallback").workspace).toBe(resolve("/somewhere"))
    expect(updateComputerSettings(dataDir, { workspace: "" }, "/fallback").workspace).toBe("/fallback")
    const stored = JSON.parse(readFileSync(join(dataDir, "host.json"), "utf8"))
    expect(stored.workspace).toBeNull()
    expect(updateComputerSettings(dataDir, { workspace: "" }, "/other-fallback").workspace).toBe("/other-fallback")
  })

  it("expands ~ and ~/... and resolves the stored path", () => {
    const dataDir = tempDir()
    expect(updateComputerSettings(dataDir, { workspace: "~" }, "/fallback").workspace).toBe(homedir())
    expect(updateComputerSettings(dataDir, { workspace: "~/Kiko Work" }, "/fallback").workspace).toBe(
      join(homedir(), "Kiko Work"),
    )
    const messy = join(tempDir(), "a", "..", "b")
    expect(updateComputerSettings(dataDir, { workspace: messy }, "/fallback").workspace).toBe(resolve(messy))
  })

  it("ignores unknown keys", () => {
    const dataDir = tempDir()
    expect(updateComputerSettings(dataDir, { extra: 123, enabled: false }, "/fallback").enabled).toBe(false)
  })

  it("rejects bad patches", () => {
    const dataDir = tempDir()
    expectHostError(() => updateComputerSettings(dataDir, null, "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, [1], "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, "text", "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, { enabled: "yes" }, "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, { mode: "always" }, "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, { workspace: 42 }, "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, { workspace: "relative/dir" }, "/fallback"), "invalid_request")
    expectHostError(() => updateComputerSettings(dataDir, { workspace: `/${"a".repeat(1024)}` }, "/fallback"), "invalid_request")
  })

  it("accepts a workspace up to 1024 characters", () => {
    const dataDir = tempDir()
    const long = `/${"a".repeat(1023)}`
    expect(long.length).toBe(1024)
    expect(updateComputerSettings(dataDir, { workspace: long }, "/fallback").workspace).toBe(resolve(long))
  })
})

function withModeCheck(run: () => void): void {
  if (process.platform === "win32") return
  run()
}
