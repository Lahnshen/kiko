import { invalidateQueries, useBackendMutation, useBackendQuery } from "~/state/query-atoms"
import { callBackend } from "~/backend/calls"
import { queryKeys } from "~/state/queries"
import type { WorkspacePathEntry } from "~/state/workspace-source"
import {
  evictWorkspaceFileCache,
  moveWorkspaceFileCache,
  readWorkspaceFileWithCache,
  syncWorkspaceTreeMetadata,
  writeWorkspaceFileCache,
} from "./fileContentCache"

export interface WorkspaceFolderEntry {
  readonly path: string
  readonly createdAt: number
}

export interface WorkspaceTreeData {
  readonly files: readonly WorkspacePathEntry[]
  readonly folders: readonly WorkspaceFolderEntry[]
}

export interface WorkspaceReadData {
  readonly path: string
  readonly content: string
  readonly size: number
  readonly updatedAt: number
}

export interface WorkspaceMoveItem {
  readonly from: string
  readonly to: string
  readonly size: number
  readonly updatedAt: number
}

export interface WorkspaceMoveResult {
  readonly from: string
  readonly to: string
  readonly moved: readonly WorkspaceMoveItem[]
}

export interface WorkspaceDeleteResult {
  readonly deleted: boolean
  readonly deletedCount?: number
}

async function workspaceListTreeData(): Promise<WorkspaceTreeData> {
  const res = await callBackend("workspace.list", {})
  const rawFiles = Array.isArray(res.files) ? res.files : []
  const rawFolders = Array.isArray(res.folders) ? res.folders : []
  const files: WorkspacePathEntry[] = rawFiles.map((entry) => ({
    path: entry.path,
    size: entry.size,
    updatedAt: entry.updatedAt,
  }))
  const folders: WorkspaceFolderEntry[] = rawFolders.map((entry) => ({
    path: entry.path,
    createdAt: entry.createdAt,
  }))
  syncWorkspaceTreeMetadata(files)
  return { files, folders }
}

async function workspaceReadFile(path: string): Promise<WorkspaceReadData> {
  return await readWorkspaceFileWithCache(path)
}

async function workspaceWriteFile(path: string, content: string): Promise<WorkspacePathEntry> {
  const res = await callBackend("workspace.write", { path, content })
  const savedPath = typeof res.path === "string" && res.path ? res.path : path
  const savedSize = typeof res.size === "number" ? res.size : content.length
  const savedUpdatedAt = typeof res.updatedAt === "number" ? res.updatedAt : Date.now()
  writeWorkspaceFileCache({
    path: savedPath,
    content,
    size: savedSize,
    updatedAt: savedUpdatedAt,
  })
  return {
    path: savedPath,
    size: savedSize,
    updatedAt: savedUpdatedAt,
  }
}

async function workspaceMovePath(
  fromPath: string,
  toPath: string,
): Promise<WorkspaceMoveResult> {
  const res = await callBackend("workspace.move", { fromPath, toPath })
  if (Array.isArray(res.moved)) moveWorkspaceFileCache(res.moved)
  return res
}

async function workspaceMkdirPath(path: string): Promise<WorkspaceFolderEntry> {
  return await callBackend("workspace.mkdir", { path })
}

async function workspaceDeletePath(
  path: string,
  recursive?: boolean,
): Promise<WorkspaceDeleteResult> {
  const res = await callBackend(
    "workspace.delete",
    recursive ? { path, recursive: true } : { path },
  )
  evictWorkspaceFileCache(path, Boolean(recursive))
  return res
}

async function storedFileDelete(fileId: string): Promise<void> {
  await callBackend("file.delete", { fileId })
}

// Share the canonical workspace list query key with ~/state/queries so Composer and the Files
// panel hit the same cached workspace.list answer instead of firing duplicate RPCs.
const workspaceTreeQueryKey = queryKeys.workspaceFiles

function workspaceFileQueryKey(path: string) {
  return ["workspace", "read", path] as const
}

export function useWorkspaceTreeDataQuery() {
  return useBackendQuery({
    queryKey: workspaceTreeQueryKey,
    queryFn: workspaceListTreeData,
    persist: true,
  })
}

export function useWorkspaceFileReadQuery(path: string | null) {
  return useBackendQuery({
    queryKey: path ? workspaceFileQueryKey(path) : ["workspace", "read", null],
    enabled: path !== null && path.length > 0,
    queryFn: () => workspaceReadFile(path!),
  })
}

export function useWorkspaceWriteMutation() {
  return useBackendMutation({
    mutationFn: ({ path, content }: { readonly path: string; readonly content: string }) =>
      workspaceWriteFile(path, content),
    onSuccess: (_result, variables) => {
      // Refresh the read query synchronously from the write-through L1 cache (0 network RPCs).
      invalidateQueries(workspaceFileQueryKey(variables.path))
    },
  })
}

export function useWorkspaceMoveMutation() {
  return useBackendMutation({
    mutationFn: ({ fromPath, toPath }: { readonly fromPath: string; readonly toPath: string }) =>
      workspaceMovePath(fromPath, toPath),
    onSettled: () => {
      invalidateQueries(workspaceTreeQueryKey)
    },
  })
}

export function useWorkspaceMkdirMutation() {
  return useBackendMutation({
    mutationFn: ({ path }: { readonly path: string }) => workspaceMkdirPath(path),
    onSettled: () => {
      invalidateQueries(workspaceTreeQueryKey)
    },
  })
}

export function useWorkspaceDeleteMutation() {
  return useBackendMutation({
    mutationFn: ({ path, recursive }: { readonly path: string; readonly recursive?: boolean }) =>
      workspaceDeletePath(path, recursive),
    onSettled: () => {
      invalidateQueries(workspaceTreeQueryKey)
    },
  })
}

export function useDeleteStoredFileMutation() {
  return useBackendMutation({
    mutationFn: ({ fileId }: { readonly fileId: string }) => storedFileDelete(fileId),
    onSettled: () => {
      invalidateQueries(queryKeys.files)
    },
  })
}
