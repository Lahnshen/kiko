import { afterEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { LIST_LIMIT, READ_LIMIT_BYTES, WRITE_LIMIT_BYTES, type HostFailureCode } from "@kiko/protocol/host"
import { HostRequestError } from "../src/host/errors.ts"
import {
  canonicalizePath,
  expandHome,
  isInsideProtected,
  isSamePath,
  isWindowsRemoteOrDevicePath,
  list,
  read,
  resolvePath,
  resolveTarget,
  write,
} from "../src/host/files.ts"

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiko-host-files-"))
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

describe("resolvePath", () => {
  const workspace = join(tmpdir(), "kiko-host-resolve-ws")

  it("resolves relative paths against the workspace", () => {
    expect(resolvePath(workspace, "notes/today.txt")).toBe(join(workspace, "notes", "today.txt"))
    expect(resolvePath(workspace, ".")).toBe(workspace)
  })

  it("allows absolute paths anywhere on the computer", () => {
    const absolute = join(tmpdir(), "elsewhere", "file.txt")
    expect(resolvePath(workspace, absolute)).toBe(absolute)
    expect(resolvePath(workspace, join("..", "sibling"))).toBe(join(resolve(workspace), "..", "sibling"))
  })

  it("expands ~ and ~/... to the home folder", () => {
    expect(resolvePath(workspace, "~")).toBe(homedir())
    expect(resolvePath(workspace, "~/Documents/a.txt")).toBe(join(homedir(), "Documents", "a.txt"))
    expect(expandHome("~")).toBe(homedir())
    if (process.platform === "win32") expect(expandHome("~\\sub")).toBe(join(homedir(), "sub"))
    expect(expandHome("~other")).toBe("~other")
  })

  it("rejects non-strings, empty paths and paths with NUL", () => {
    expectHostError(() => resolvePath(workspace, 42), "invalid_request")
    expectHostError(() => resolvePath(workspace, null), "invalid_request")
    expectHostError(() => resolvePath(workspace, ""), "invalid_request")
    expectHostError(() => resolvePath(workspace, "a\0b"), "invalid_request")
  })
})

describe("isInsideProtected", () => {
  it("matches the root itself and paths inside it, not sibling prefixes", () => {
    expect(isInsideProtected("/data", ["/data"], "linux")).toBe(true)
    expect(isInsideProtected("/data/sub/file.txt", ["/data"], "linux")).toBe(true)
    expect(isInsideProtected("/data2", ["/data"], "linux")).toBe(false)
    expect(isInsideProtected("/data-other/file", ["/data"], "linux")).toBe(false)
    expect(isInsideProtected("/workspace", ["/data"], "linux")).toBe(false)
  })

  it("normalises .. segments", () => {
    expect(isInsideProtected("/data/../elsewhere/file", ["/data"], "linux")).toBe(false)
    expect(isInsideProtected("/data/sub/../file", ["/data"], "linux")).toBe(true)
    expect(isInsideProtected("/data/../../data/file", ["/data"], "linux")).toBe(true)
  })

  it("catches symlinks into a root and missing files inside it", () => {
    const root = tempDir()
    const outside = tempDir()
    const realRoot = realpathSync.native(root)
    const link = join(outside, "link")
    try {
      symlinkSync(root, link, "dir")
    } catch {
      return
    }
    expect(isInsideProtected(canonicalizePath(join(link, "file.txt")), [realRoot])).toBe(true)
    expect(isInsideProtected(canonicalizePath(join(root, "missing", "deep", "file.txt")), [realRoot])).toBe(true)
    expect(isInsideProtected(canonicalizePath(join(outside, "missing.txt")), [realRoot])).toBe(false)
  })

  it("compares case-insensitively on darwin and win32 only", () => {
    expect(isInsideProtected("/Data/File", ["/data"], "darwin")).toBe(true)
    expect(isInsideProtected("/Data/File", ["/data"], "linux")).toBe(false)
  })

  it("handles Windows drive paths", () => {
    expect(isInsideProtected("C:\\Data\\Sub\\File.txt", ["c:\\data"], "win32")).toBe(true)
    expect(isInsideProtected("C:\\Data", ["c:\\data"], "win32")).toBe(true)
    expect(isInsideProtected("C:\\Data\\..\\Elsewhere", ["c:\\data"], "win32")).toBe(false)
    expect(isInsideProtected("C:\\Data2\\File.txt", ["c:\\data"], "win32")).toBe(false)
    expect(isInsideProtected("D:\\Data\\File.txt", ["c:\\data"], "win32")).toBe(false)
    expect(isInsideProtected("C:/Data/Sub", ["C:\\data"], "win32")).toBe(true)
  })
})

describe("read", () => {
  it("reads a small UTF-8 file", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "greeting.txt"), "hello world")
    expect(read(workspace, { path: "greeting.txt" })).toEqual({
      path: join(workspace, "greeting.txt"),
      size: 11,
      encoding: "utf8",
      content: "hello world",
      truncated: false,
    })
  })

  it("reads a byte range and marks truncation", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "digits.txt"), "0123456789")
    expect(read(workspace, { path: "digits.txt", offset: 2, length: 3 })).toMatchObject({ content: "234", truncated: true, size: 10 })
    expect(read(workspace, { path: "digits.txt", offset: 5, length: 5 })).toMatchObject({ content: "56789", truncated: false })
    expect(read(workspace, { path: "digits.txt", offset: 20 })).toMatchObject({ content: "", truncated: false })
    expect(read(workspace, { path: "digits.txt", length: 0 })).toMatchObject({ content: "", truncated: true })
    expect(read(workspace, { path: "digits.txt", offset: 8 })).toMatchObject({ content: "89", truncated: false })
  })

  it("falls back to base64 for binary bytes, NUL bytes and a cut multi-byte character", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "binary.bin"), Buffer.from([0xff, 0x00, 0x01]))
    expect(read(workspace, { path: "binary.bin" })).toMatchObject({
      encoding: "base64",
      content: Buffer.from([0xff, 0x00, 0x01]).toString("base64"),
    })

    writeFileSync(join(workspace, "nul.txt"), Buffer.from("a\0b"))
    expect(read(workspace, { path: "nul.txt" })).toMatchObject({
      encoding: "base64",
      content: Buffer.from("a\0b").toString("base64"),
    })

    const letters = Buffer.from("é", "utf8")
    writeFileSync(join(workspace, "accent.txt"), letters)
    expect(read(workspace, { path: "accent.txt" })).toMatchObject({ encoding: "utf8", content: "é" })
    expect(read(workspace, { path: "accent.txt", length: 1 })).toMatchObject({
      encoding: "base64",
      content: letters.subarray(0, 1).toString("base64"),
      truncated: true,
    })
  })

  it("returns not_found for a missing file and invalid_request for a directory", () => {
    const workspace = tempDir()
    mkdirSync(join(workspace, "folder"))
    expectHostError(() => read(workspace, { path: "missing.txt" }), "not_found")
    expectHostError(() => read(workspace, { path: "folder" }), "invalid_request")
  })

  it("refuses a FIFO as not a regular file without blocking", () => {
    if (process.platform === "win32") return
    const workspace = tempDir()
    const fifo = join(workspace, "pipe")
    const made = spawnSync("mkfifo", [fifo])
    expect(made.status).toBe(0)
    expectHostError(() => read(workspace, { path: "pipe" }), "invalid_request")
  })

  it("refuses paths inside protected roots", () => {
    const workspace = tempDir()
    const protectedDir = tempDir()
    writeFileSync(join(protectedDir, "secret.txt"), "keys")
    const root = realpathSync.native(protectedDir)
    expectHostError(() => read(workspace, { path: join(protectedDir, "secret.txt") }, [root]), "protected_path")
    expectHostError(() => read(workspace, { path: join(protectedDir, "missing.txt") }, [root]), "protected_path")
  })

  it("rejects invalid ranges", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "a.txt"), "abc")
    expectHostError(() => read(workspace, { path: "a.txt", offset: -1 }), "invalid_request")
    expectHostError(() => read(workspace, { path: "a.txt", offset: 1.5 }), "invalid_request")
    expectHostError(() => read(workspace, { path: "a.txt", length: -1 }), "invalid_request")
    expectHostError(() => read(workspace, { path: "a.txt", length: READ_LIMIT_BYTES + 1 }), "invalid_request")
    expectHostError(() => read(workspace, { path: 42 as unknown as string }), "invalid_request")
  })

  it("creates a missing workspace folder", () => {
    const root = tempDir()
    const workspace = join(root, "not", "yet", "there")
    expectHostError(() => read(workspace, { path: "missing.txt" }), "not_found")
    expect(existsSync(workspace)).toBe(true)
  })
})

describe("write", () => {
  it("creates missing parent folders and replaces content", () => {
    const workspace = tempDir()
    const result = write(workspace, { path: "nested/deep/file.txt", content: "hello" })
    expect(result).toEqual({ path: join(workspace, "nested", "deep", "file.txt"), size: 5 })
    expect(readFileSync(join(workspace, "nested", "deep", "file.txt"), "utf8")).toBe("hello")
  })

  it("appends when asked and decodes base64", () => {
    const workspace = tempDir()
    write(workspace, { path: "log.txt", content: "one\n" })
    expect(write(workspace, { path: "log.txt", content: "two\n", append: true })).toMatchObject({ size: 8 })
    expect(readFileSync(join(workspace, "log.txt"), "utf8")).toBe("one\ntwo\n")

    const bytes = Buffer.from([0, 1, 2, 255])
    expect(write(workspace, { path: "bytes.bin", content: bytes.toString("base64"), encoding: "base64" })).toMatchObject({
      size: 4,
    })
    expect(readFileSync(join(workspace, "bytes.bin"))).toEqual(bytes)
  })

  it("rejects invalid base64", () => {
    const workspace = tempDir()
    expectHostError(() => write(workspace, { path: "a.bin", content: "not base64!!", encoding: "base64" }), "invalid_request")
    expectHostError(() => write(workspace, { path: "a.bin", content: "abc", encoding: "base64" }), "invalid_request")
    expectHostError(
      () => write(workspace, { path: "a.txt", content: "x", encoding: "hex" as unknown as "utf8" }),
      "invalid_request",
    )
  })

  it("refuses content above the write limit", () => {
    const workspace = tempDir()
    expectHostError(() => write(workspace, { path: "huge.txt", content: "x".repeat(WRITE_LIMIT_BYTES + 1) }), "too_large")
    expect(existsSync(join(workspace, "huge.txt"))).toBe(false)
  })

  it("refuses to write over a directory", () => {
    const workspace = tempDir()
    mkdirSync(join(workspace, "folder"))
    expectHostError(() => write(workspace, { path: "folder", content: "x" }), "invalid_request")
  })

  it("creates a missing workspace folder", () => {
    const root = tempDir()
    const workspace = join(root, "fresh")
    write(workspace, { path: "a.txt", content: "ok" })
    expect(existsSync(workspace)).toBe(true)
    expect(isAbsolute(join(workspace, "a.txt"))).toBe(true)
  })

  it("refuses writing inside protected roots", () => {
    const workspace = tempDir()
    const protectedDir = tempDir()
    const root = realpathSync.native(protectedDir)
    expectHostError(() => write(workspace, { path: join(protectedDir, "new.txt"), content: "x" }, [root]), "protected_path")
    expect(existsSync(join(protectedDir, "new.txt"))).toBe(false)
  })
})

describe("list", () => {
  it("lists the workspace sorted by name with types and sizes", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "beta.txt"), "11")
    writeFileSync(join(workspace, "alpha.txt"), "1")
    mkdirSync(join(workspace, "sub"))
    let linked = false
    try {
      symlinkSync(join(workspace, "alpha.txt"), join(workspace, "link.txt"))
      linked = true
    } catch {
      linked = false
    }

    const result = list(workspace, {})
    expect(result.path).toBe(workspace)
    expect(result.truncated).toBe(false)
    const names = result.entries.map((entry) => entry.name)
    const expected = linked ? ["alpha.txt", "beta.txt", "link.txt", "sub"] : ["alpha.txt", "beta.txt", "sub"]
    expect(names).toEqual(expected)
    const alpha = result.entries.find((entry) => entry.name === "alpha.txt")!
    expect(alpha).toMatchObject({ type: "file", size: 1 })
    expect(alpha.modifiedAt).toBeGreaterThan(0)
    expect(result.entries.find((entry) => entry.name === "sub")?.type).toBe("directory")
    if (linked) expect(result.entries.find((entry) => entry.name === "link.txt")?.type).toBe("symlink")
  })

  it("lists a folder given by path, defaulting to the workspace", () => {
    const workspace = tempDir()
    mkdirSync(join(workspace, "sub"))
    writeFileSync(join(workspace, "sub", "inner.txt"), "x")
    const sub = list(workspace, { path: "sub" })
    expect(sub.path).toBe(join(workspace, "sub"))
    expect(sub.entries.map((entry) => entry.name)).toEqual(["inner.txt"])
  })

  it("returns not_found for a missing folder and invalid_request for a file", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "file.txt"), "x")
    expectHostError(() => list(workspace, { path: "missing" }), "not_found")
    expectHostError(() => list(workspace, { path: "file.txt" }), "invalid_request")
  })

  it("refuses listing inside protected roots", () => {
    const workspace = tempDir()
    const protectedDir = tempDir()
    const root = realpathSync.native(protectedDir)
    expectHostError(() => list(workspace, { path: protectedDir }, [root]), "protected_path")
  })

  it("caps the list at LIST_LIMIT and marks it truncated", () => {
    const workspace = tempDir()
    const total = LIST_LIMIT + 3
    for (let i = 0; i < total; i++) writeFileSync(join(workspace, `f-${String(i).padStart(5, "0")}.txt`), "")
    const result = list(workspace, {})
    expect(result.truncated).toBe(true)
    expect(result.entries.length).toBe(LIST_LIMIT)
    expect(result.entries[0]?.name).toBe("f-00000.txt")
    expect(result.entries[LIST_LIMIT - 1]?.name).toBe(`f-${String(LIST_LIMIT - 1).padStart(5, "0")}.txt`)
  })

  it("creates and lists a missing workspace folder", () => {
    const root = tempDir()
    const workspace = join(root, "new-workspace")
    const result = list(workspace, {})
    expect(existsSync(workspace)).toBe(true)
    expect(result.entries).toEqual([])
    expect(result.truncated).toBe(false)
  })
})

describe("expandHome", () => {
  it("leaves ordinary paths alone", () => {
    expect(expandHome("/tmp/file")).toBe("/tmp/file")
    expect(expandHome("relative/file")).toBe("relative/file")
    if (process.platform !== "win32") expect(expandHome("~\\win")).toBe("~\\win")
  })
})

describe("canonicalizePath and dangling links", () => {
  function linkOrSkip(target: string, link: string, type?: "dir" | "file"): boolean {
    try {
      symlinkSync(target, link, type)
      return true
    } catch {
      return false
    }
  }

  it("resolves a dangling link to its missing target", () => {
    const workspace = tempDir()
    const target = join(workspace, "not-created.txt")
    if (!linkOrSkip(target, join(workspace, "dangling"))) return
    expect(canonicalizePath(join(workspace, "dangling"))).toBe(join(realpathSync.native(workspace), "not-created.txt"))
    expect(resolveTarget(workspace, { path: "dangling" })).toEqual({
      path: join(realpathSync.native(workspace), "not-created.txt"),
      insideWorkspace: true,
      exists: false,
    })
  })

  it("refuses a dangling link into a protected root for write and resolve", () => {
    const workspace = tempDir()
    const protectedDir = tempDir()
    const root = realpathSync.native(protectedDir)
    const target = join(protectedDir, "host.json")
    if (!linkOrSkip(target, join(workspace, "dangling-protected"))) return
    expectHostError(() => write(workspace, { path: "dangling-protected", content: "{}" }, [root]), "protected_path")
    expect(existsSync(target)).toBe(false)
    expectHostError(() => resolveTarget(workspace, { path: "dangling-protected" }, [root]), "protected_path")
  })

  it("stops a symbolic link loop with invalid_request", () => {
    const workspace = tempDir()
    const linkA = join(workspace, "a")
    const linkB = join(workspace, "b")
    if (!linkOrSkip("b", linkA) || !linkOrSkip("a", linkB)) return
    expectHostError(() => canonicalizePath(linkA), "invalid_request")
  })
})

describe("resolveTarget", () => {
  it("resolves the workspace by default and reports insideWorkspace and exists", () => {
    const workspace = tempDir()
    writeFileSync(join(workspace, "file.txt"), "x")
    const realWorkspace = realpathSync.native(workspace)
    expect(resolveTarget(workspace, {})).toEqual({ path: realWorkspace, insideWorkspace: true, exists: true })
    expect(resolveTarget(workspace, { path: "" })).toEqual({
      path: realWorkspace,
      insideWorkspace: true,
      exists: true,
    })
    expect(resolveTarget(workspace, { path: "notes/new.txt" })).toEqual({
      path: join(realWorkspace, "notes", "new.txt"),
      insideWorkspace: true,
      exists: false,
    })
    const outside = tempDir()
    writeFileSync(join(outside, "outside.txt"), "x")
    expect(resolveTarget(workspace, { path: join(outside, "outside.txt") })).toEqual({
      path: join(realpathSync.native(outside), "outside.txt"),
      insideWorkspace: false,
      exists: true,
    })
  })

  it("refuses a protected target", () => {
    const workspace = tempDir()
    const protectedDir = tempDir()
    const root = realpathSync.native(protectedDir)
    writeFileSync(join(protectedDir, "secret.txt"), "keys")
    expectHostError(() => resolveTarget(workspace, { path: join(protectedDir, "secret.txt") }, [root]), "protected_path")
  })
})

describe("exact paths", () => {
  it("refuses read, write and list through a symlink with path_changed", () => {
    const workspace = realpathSync.native(tempDir())
    mkdirSync(join(workspace, "realdir"))
    writeFileSync(join(workspace, "real.txt"), "original")
    try {
      symlinkSync(join(workspace, "real.txt"), join(workspace, "link.txt"))
      symlinkSync(join(workspace, "realdir"), join(workspace, "linkdir"), "dir")
    } catch {
      return
    }
    expectHostError(() => read(workspace, { path: "link.txt", exact: true }), "path_changed")
    expectHostError(() => write(workspace, { path: "link.txt", content: "changed", exact: true }), "path_changed")
    expect(readFileSync(join(workspace, "real.txt"), "utf8")).toBe("original")
    expectHostError(() => list(workspace, { path: "linkdir", exact: true }), "path_changed")
    expect(read(workspace, { path: "link.txt" }).content).toBe("original")
    expect(read(workspace, { path: "real.txt", exact: true }).content).toBe("original")
    expect(write(workspace, { path: "real.txt", content: "exact", exact: true }).size).toBe(5)
    expect(list(workspace, { path: "realdir", exact: true }).path).toBe(join(workspace, "realdir"))
  })

  it("compares paths case-insensitively only on macOS and Windows", () => {
    expect(isSamePath("/Data/File", "/data/file", "darwin")).toBe(true)
    expect(isSamePath("/Data/File", "/data/file", "linux")).toBe(false)
    expect(isSamePath("C:\\Data\\File", "c:\\data\\file", "win32")).toBe(true)
  })
})

describe("isWindowsRemoteOrDevicePath", () => {
  it("recognises UNC, extended-length and device paths", () => {
    expect(isWindowsRemoteOrDevicePath("\\\\server\\share\\file")).toBe(true)
    expect(isWindowsRemoteOrDevicePath("//server/share/file")).toBe(true)
    expect(isWindowsRemoteOrDevicePath("\\\\?\\C:\\work\\file")).toBe(true)
    expect(isWindowsRemoteOrDevicePath("\\\\.\\pipe\\name")).toBe(true)
    expect(isWindowsRemoteOrDevicePath("C:\\work\\file")).toBe(false)
    expect(isWindowsRemoteOrDevicePath("/tmp/file")).toBe(false)
    expect(isWindowsRemoteOrDevicePath("relative\\file")).toBe(false)
  })
})
