import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, posix, resolve, win32 } from "node:path"
import {
  LIST_LIMIT,
  READ_LIMIT_BYTES,
  WRITE_LIMIT_BYTES,
  type ListEntry,
  type ListRequest,
  type ListResult,
  type ReadRequest,
  type ReadResult,
  type ResolveRequest,
  type ResolveResult,
  type WriteRequest,
  type WriteResult,
} from "@kiko/protocol/host"
import { HostRequestError } from "./errors.ts"

/** Expands `~` and `~/…` (also `~\…` on Windows) to the home folder. */
export function expandHome(raw: string): string {
  if (process.platform === "win32" && isWindowsRemoteOrDevicePath(raw)) {
    throw new HostRequestError("invalid_request", "Network and device paths are not supported.")
  }
  if (raw === "~") return homedir()
  if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) {
    return join(homedir(), raw.slice(2))
  }
  return raw
}

/** True for Windows network and device paths: UNC (`\\server`, `//server`), extended (`\\?\`) and device (`\\.\`). */
export function isWindowsRemoteOrDevicePath(path: string): boolean {
  return path.startsWith("\\\\") || path.startsWith("//")
}

/** Turns a request path into an absolute one: `~` is home, relative paths resolve against the workspace. */
export function resolvePath(workspace: string, raw: unknown): string {
  if (typeof raw !== "string") throw new HostRequestError("invalid_request", "path must be a string")
  if (raw === "") throw new HostRequestError("invalid_request", "path must not be empty")
  if (raw.includes("\0")) throw new HostRequestError("invalid_request", "path must not contain NUL")
  return resolve(workspace, expandHome(raw))
}

/** Makes sure the workspace folder exists before anything runs or reads in it. */
export function ensureWorkspace(workspace: string): void {
  mkdirSync(workspace, { recursive: true })
}

/** True when `path` is one of `roots` or inside one, comparing platform paths without partial-name matches. */
export function isInsideProtected(
  path: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathModule = platform === "win32" ? win32 : posix
  const insensitive = platform === "win32" || platform === "darwin"
  const normalize = (value: string): string => {
    const normalized = pathModule.normalize(value)
    return insensitive ? normalized.toLowerCase() : normalized
  }
  const candidate = normalize(path)
  for (const root of roots) {
    const relative = pathModule.relative(normalize(root), candidate)
    if (relative === "") return true
    if (relative !== ".." && !relative.startsWith(`..${pathModule.sep}`) && !pathModule.isAbsolute(relative)) return true
  }
  return false
}

/** True when two paths name the same place, ignoring case on macOS and Windows. */
export function isSamePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathModule = platform === "win32" ? win32 : posix
  const insensitive = platform === "win32" || platform === "darwin"
  const normalize = (value: string): string => {
    const normalized = pathModule.normalize(value)
    return insensitive ? normalized.toLowerCase() : normalized
  }
  return normalize(left) === normalize(right)
}

const MAX_SYMLINK_HOPS = 40

type ExistingPrefix =
  | { readonly kind: "resolved"; readonly path: string }
  | { readonly kind: "link"; readonly link: string; readonly target: string; readonly tail: readonly string[] }

function canonicalizeExistingPrefix(path: string): ExistingPrefix {
  let current = path
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return { kind: "resolved", path: tail.length === 0 ? real : join(real, ...tail.reverse()) }
    } catch {
      // The path does not exist through this ancestor; a dangling symbolic link still points somewhere.
      let linkTarget: string | null = null
      try {
        if (lstatSync(current).isSymbolicLink()) linkTarget = readlinkSync(current)
      } catch {
        // Missing or unreadable component: keep walking up.
      }
      if (linkTarget !== null) {
        return { kind: "link", link: current, target: linkTarget, tail: tail.reverse() }
      }
      const parent = dirname(current)
      if (parent === current) return { kind: "resolved", path }
      tail.push(basename(current))
      current = parent
    }
  }
}

/** Resolves symlinks on the longest existing ancestor, follows dangling links, and re-appends a missing tail. */
export function canonicalizePath(path: string): string {
  let current = resolve(path)
  for (let hops = 0; ; ) {
    const next = canonicalizeExistingPrefix(current)
    if (next.kind === "resolved") return next.path
    if (hops >= MAX_SYMLINK_HOPS) {
      throw new HostRequestError("invalid_request", "too many symbolic links")
    }
    hops += 1
    const linkTarget = resolve(dirname(next.link), next.target)
    current = next.tail.length === 0 ? linkTarget : join(linkTarget, ...next.tail)
  }
}

/** Canonical form of a protected folder, which may not exist yet. */
export function canonicalizeProtectedRoot(root: string): string {
  try {
    return realpathSync.native(root)
  } catch {
    return resolve(root)
  }
}

function assertCanonicalNotProtected(canonical: string, protectedRoots: readonly string[]): void {
  for (const root of protectedRoots) {
    if (isInsideProtected(canonical, [root])) {
      throw new HostRequestError("protected_path", `Kiko's own folder is off limits: ${root}`)
    }
  }
}

/** Refuses any path inside Kiko's own folders before it is read, written, listed or used as a cwd. */
export function assertNotProtected(path: string, protectedRoots: readonly string[]): void {
  if (protectedRoots.length === 0) return
  assertCanonicalNotProtected(canonicalizePath(path), protectedRoots)
}

function assertExactPath(path: string): void {
  if (!isSamePath(path, canonicalizePath(path))) {
    throw new HostRequestError("path_changed", "The path now leads somewhere else; ask again.")
  }
}

function checkExact(path: string, exact: unknown): void {
  if (exact === undefined) return
  if (typeof exact !== "boolean") throw new HostRequestError("invalid_request", "exact must be true or false")
  if (exact) assertExactPath(path)
}

/** Where a request path really leads, refusing paths inside protected roots. */
export function resolveTarget(
  workspace: string,
  request: ResolveRequest,
  protectedRoots: readonly string[] = [],
): ResolveResult {
  const raw = request.path === undefined || request.path === "" ? workspace : request.path
  const path = resolvePath(workspace, raw)
  const canonical = canonicalizePath(path)
  if (protectedRoots.length > 0) assertCanonicalNotProtected(canonical, protectedRoots)
  const canonicalWorkspace = canonicalizePath(resolve(workspace))
  return {
    path: canonical,
    insideWorkspace: isInsideProtected(canonical, [canonicalWorkspace]),
    exists: existsSync(canonical),
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

function fsFailure(error: unknown): HostRequestError {
  const message = error instanceof Error ? error.message : String(error)
  return new HostRequestError("failed", message)
}

function statOrThrow(path: string, label: string): Stats {
  try {
    return statSync(path)
  } catch (error) {
    if (isMissing(error)) throw new HostRequestError("not_found", `no such ${label}: ${path}`)
    throw fsFailure(error)
  }
}

function decodeUtf8OrBase64(bytes: Buffer): { encoding: "utf8" | "base64"; content: string } {
  if (!bytes.includes(0)) {
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      return { encoding: "utf8", content }
    } catch {
      // Not valid UTF-8 (a cut multi-byte character counts): fall back to base64.
    }
  }
  return { encoding: "base64", content: bytes.toString("base64") }
}

/** Reads a byte range of a file. */
export function read(workspace: string, request: ReadRequest, protectedRoots: readonly string[] = []): ReadResult {
  const path = resolvePath(workspace, request.path)
  checkExact(path, request.exact)
  assertNotProtected(path, protectedRoots)
  ensureWorkspace(workspace)

  let offset = 0
  if (request.offset !== undefined) {
    if (!Number.isSafeInteger(request.offset) || request.offset < 0) {
      throw new HostRequestError("invalid_request", "offset must be a non-negative integer")
    }
    offset = request.offset
  }
  let length = READ_LIMIT_BYTES
  if (request.length !== undefined) {
    if (!Number.isSafeInteger(request.length) || request.length < 0) {
      throw new HostRequestError("invalid_request", "length must be a non-negative integer")
    }
    if (request.length > READ_LIMIT_BYTES) {
      throw new HostRequestError("invalid_request", `length must be at most ${READ_LIMIT_BYTES}`)
    }
    length = request.length
  }

  const stats = statOrThrow(path, "file")
  if (!stats.isFile()) throw new HostRequestError("invalid_request", `not a regular file: ${path}`)
  const size = stats.size

  const want = Math.min(length, Math.max(0, size - offset))
  const buffer = Buffer.allocUnsafe(want)
  let total = 0
  const fd = openSync(path, "r")
  try {
    while (total < want) {
      const bytesRead = readSync(fd, buffer, total, want - total, offset + total)
      if (bytesRead === 0) break
      total += bytesRead
    }
  } catch (error) {
    throw fsFailure(error)
  } finally {
    closeSync(fd)
  }

  const bytes = buffer.subarray(0, total)
  const { encoding, content } = decodeUtf8OrBase64(bytes)
  return {
    path,
    size,
    encoding,
    content,
    truncated: offset + total < size,
  }
}

function decodeBase64(content: string): Buffer {
  const normalized = content.replace(/\s+/g, "")
  if (normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new HostRequestError("invalid_request", "content is not valid base64")
  }
  return Buffer.from(normalized, "base64")
}

/** Replaces or appends to a file, creating missing parent folders. */
export function write(workspace: string, request: WriteRequest, protectedRoots: readonly string[] = []): WriteResult {
  const path = resolvePath(workspace, request.path)
  checkExact(path, request.exact)
  assertNotProtected(path, protectedRoots)
  ensureWorkspace(workspace)
  if (typeof request.content !== "string") throw new HostRequestError("invalid_request", "content must be a string")
  const encoding = request.encoding ?? "utf8"
  if (encoding !== "utf8" && encoding !== "base64") {
    throw new HostRequestError("invalid_request", 'encoding must be "utf8" or "base64"')
  }
  if (request.append !== undefined && typeof request.append !== "boolean") {
    throw new HostRequestError("invalid_request", "append must be true or false")
  }

  const bytes = encoding === "base64" ? decodeBase64(request.content) : Buffer.from(request.content, "utf8")
  if (bytes.length > WRITE_LIMIT_BYTES) {
    throw new HostRequestError("too_large", `content is larger than ${WRITE_LIMIT_BYTES} bytes`)
  }

  try {
    let existing: Stats | null = null
    try {
      existing = statSync(path)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    if (existing?.isDirectory()) throw new HostRequestError("invalid_request", `is a directory: ${path}`)

    mkdirSync(dirname(path), { recursive: true })
    if (request.append) appendFileSync(path, bytes)
    else writeFileSync(path, bytes)
    const stats = statSync(path)
    return { path, size: stats.size }
  } catch (error) {
    if (error instanceof HostRequestError) throw error
    throw fsFailure(error)
  }
}

function entryType(dirent: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): ListEntry["type"] {
  if (dirent.isFile()) return "file"
  if (dirent.isDirectory()) return "directory"
  if (dirent.isSymbolicLink()) return "symlink"
  return "other"
}

/** Lists one folder, sorted by name. */
export function list(workspace: string, request: ListRequest, protectedRoots: readonly string[] = []): ListResult {
  const raw = request.path === undefined ? workspace : request.path
  const path = resolvePath(workspace, raw)
  checkExact(path, request.exact)
  assertNotProtected(path, protectedRoots)
  ensureWorkspace(workspace)

  const stats = statOrThrow(path, "folder")
  if (!stats.isDirectory()) throw new HostRequestError("invalid_request", `not a directory: ${path}`)

  let dirents: Dirent[]
  try {
    dirents = readdirSync(path, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) throw new HostRequestError("not_found", `no such folder: ${path}`)
    throw fsFailure(error)
  }

  const entries: ListEntry[] = []
  for (const dirent of dirents) {
    const name = dirent.name
    let type: ListEntry["type"] = "other"
    let size = 0
    let modifiedAt = 0
    try {
      const entryStats = lstatSync(join(path, name))
      type = entryType(dirent)
      size = entryStats.size
      modifiedAt = entryStats.mtimeMs
    } catch {
      // An entry that vanished or cannot be inspected still appears, as "other".
    }
    entries.push({ name, type, size, modifiedAt })
  }

  entries.sort((a, b) => a.name.localeCompare(b.name))
  const truncated = entries.length > LIST_LIMIT
  return { path, entries: truncated ? entries.slice(0, LIST_LIMIT) : entries, truncated }
}
