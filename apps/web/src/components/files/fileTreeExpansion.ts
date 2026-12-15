import * as Schema from "effect/Schema"
import * as Predicate from "effect/Predicate"
import { storedJson } from "../../lib/web-storage"
export interface FileTreeEntryLike {
  readonly path: string
  readonly kind: "file" | "directory"
}

export interface FileTreeExpansionModel {
  getItem(path: string): unknown
}

type DirectoryHandle = {
  isDirectory(): boolean
  isExpanded(): boolean
  expand(): void
  collapse(): void
}

function asDirectoryHandle(item: unknown): DirectoryHandle | null {
  if (
    typeof item !== "object" ||
    item === null ||
    !("isDirectory" in item) ||
    typeof item.isDirectory !== "function" ||
    !item.isDirectory() ||
    !("isExpanded" in item) ||
    typeof item.isExpanded !== "function" ||
    !("expand" in item) ||
    typeof item.expand !== "function" ||
    !("collapse" in item) ||
    typeof item.collapse !== "function"
  ) {
    return null
  }
  return item as DirectoryHandle
}

export function areAllDirectoriesExpanded(
  model: FileTreeExpansionModel,
  directoryPaths: readonly string[],
): boolean {
  return (
    directoryPaths.length > 0 &&
    directoryPaths.every((path) => {
      const item = asDirectoryHandle(model.getItem(path))
      return item !== null && item.isExpanded()
    })
  )
}

export function setAllDirectoriesExpanded(
  model: FileTreeExpansionModel,
  directoryPaths: readonly string[],
  expanded: boolean,
): void {
  for (const path of directoryPaths) {
    const item = asDirectoryHandle(model.getItem(path))
    if (item === null || item.isExpanded() === expanded) continue
    if (expanded) item.expand()
    else item.collapse()
  }
}

export function coalesceReentrantCalls(run: () => void): () => void {
  let running = false
  let calledAgain = false
  return () => {
    if (running) {
      calledAgain = true
      return
    }
    running = true
    try {
      do {
        calledAgain = false
        run()
      } while (calledAgain)
    } finally {
      running = false
    }
  }
}

const EXPANDED_DIRECTORIES_STORAGE_KEY = "kiko.fileTreeExpandedDirectories"
const MAX_STORED_ROOTS = 20
const MAX_STORED_PATHS_PER_ROOT = 100

interface StoredExpandedRoot {
  readonly root: string
  readonly paths: readonly string[]
}

const storedExpanded = storedJson(EXPANDED_DIRECTORIES_STORAGE_KEY, Schema.Array(Schema.Unknown), [])

function readStoredExpandedDirectories(): readonly StoredExpandedRoot[] {
  const valid: StoredExpandedRoot[] = []
  for (const item of storedExpanded.read()) {
    if (Predicate.hasProperty(item, "root") && typeof item.root === "string" && Predicate.hasProperty(item, "paths") && Array.isArray(item.paths)) {
      valid.push({ root: item.root, paths: item.paths.filter((p): p is string => typeof p === "string") })
    }
  }
  return valid
}

function nearestToRoot(paths: readonly string[]): readonly string[] {
  if (paths.length <= MAX_STORED_PATHS_PER_ROOT) return paths
  const depth = (path: string) => path.split("/").length
  return paths
    .toSorted((left, right) => depth(left) - depth(right))
    .slice(0, MAX_STORED_PATHS_PER_ROOT)
}

export function readExpandedDirectories(root: string): readonly string[] {
  return nearestToRoot(
    readStoredExpandedDirectories().find((entry) => entry.root === root)?.paths ?? [],
  )
}

export function writeExpandedDirectories(root: string, paths: readonly string[]): void {
  const others = readStoredExpandedDirectories().filter((entry) => entry.root !== root)
  const next = paths.length > 0 ? [{ root, paths: nearestToRoot(paths) }, ...others] : others
  storedExpanded.write(next.slice(0, MAX_STORED_ROOTS))
}
