import { invalidateQueries, useBackendMutation, useBackendQuery } from "~/state/query-atoms"
import { callBackend } from "~/backend/calls"
import { queryKeys } from "~/state/queries"
import type { WorkspacePathEntry } from "~/state/workspace-source"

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
  return { files, folders }
}

async function workspaceReadFile(path: string): Promise<WorkspaceReadData> {
  const res = await callBackend("workspace.read", { path })
  if (res.content === null) {
    throw new Error(`File not found: ${path}`)
  }
  return {
    path: res.path,
    content: res.content,
    size: res.size ?? 0,
    updatedAt: res.updatedAt ?? 0,
  }
}

async function workspaceWriteFile(path: string, content: string): Promise<WorkspacePathEntry> {
  const res = await callBackend("workspace.write", { path, content })
  return {
    path: res.path,
    size: res.size,
    updatedAt: res.updatedAt,
  }
}

async function workspaceMovePath(
  fromPath: string,
  toPath: string,
): Promise<WorkspaceMoveResult> {
  return await callBackend("workspace.move", { fromPath, toPath })
}

async function workspaceMkdirPath(path: string): Promise<WorkspaceFolderEntry> {
  return await callBackend("workspace.mkdir", { path })
}

async function workspaceDeletePath(
  path: string,
  recursive?: boolean,
): Promise<WorkspaceDeleteResult> {
  return await callBackend(
    "workspace.delete",
    recursive ? { path, recursive: true } : { path },
  )
}

async function storedFileDelete(fileId: string): Promise<void> {
  await callBackend("file.delete", { fileId })
}

const workspaceTreeQueryKey = ["workspace", "tree"] as const

function workspaceFileQueryKey(path: string) {
  return ["workspace", "read", path] as const
}

export function useWorkspaceTreeDataQuery() {
  return useBackendQuery({
    queryKey: workspaceTreeQueryKey,
    queryFn: workspaceListTreeData,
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
    onSuccess: () => {
      invalidateQueries(queryKeys.workspaceFiles)
      invalidateQueries(workspaceTreeQueryKey)
    },
  })
}

export function useWorkspaceMoveMutation() {
  return useBackendMutation({
    mutationFn: ({ fromPath, toPath }: { readonly fromPath: string; readonly toPath: string }) =>
      workspaceMovePath(fromPath, toPath),
    onSettled: () => {
      invalidateQueries(queryKeys.workspaceFiles)
      invalidateQueries(workspaceTreeQueryKey)
    },
  })
}

export function useWorkspaceMkdirMutation() {
  return useBackendMutation({
    mutationFn: ({ path }: { readonly path: string }) => workspaceMkdirPath(path),
    onSettled: () => {
      invalidateQueries(queryKeys.workspaceFiles)
      invalidateQueries(workspaceTreeQueryKey)
    },
  })
}

export function useWorkspaceDeleteMutation() {
  return useBackendMutation({
    mutationFn: ({ path, recursive }: { readonly path: string; readonly recursive?: boolean }) =>
      workspaceDeletePath(path, recursive),
    onSettled: () => {
      invalidateQueries(queryKeys.workspaceFiles)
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
