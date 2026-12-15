export type FileKind = "doc" | "pdf" | "image" | "video" | "code" | "table" | "other"

export interface WorkspaceFile {
  readonly id: string
  readonly kind: FileKind
  readonly name: string
  readonly meta: string
  readonly title?: string
  readonly sessionId?: string | null
  readonly size?: number
  readonly mime?: string
  readonly updatedAt?: number
}

export interface WorkspacePathEntry {
  readonly path: string
  readonly size: number
  readonly updatedAt: number
}
