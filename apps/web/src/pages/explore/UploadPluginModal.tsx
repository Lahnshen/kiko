import { Alert02Icon, Cancel01Icon, File02Icon, FileZipIcon, Upload01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  type ChangeEvent,
  type DragEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from "react"
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import { toast } from "~/components/ui/toast"
import { cn } from "~/lib/utils"
import { usePluginUploadMutation } from "~/state/queries"
import {
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
} from "./explore-shared"

const ACCEPTED_EXTENSIONS = [".zip", ".skill", ".md"] as const
const MAX_FILE_BYTES = 5 * 1024 * 1024

interface QueuedFile {
  readonly id: string
  readonly file: File
}

function isAcceptedFile(file: File): boolean {
  const lower = file.name.toLowerCase()
  return ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`))
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== "string") {
        reject(new Error(`Could not encode ${file.name}.`))
        return
      }
      const comma = result.indexOf(",")
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(file)
  })
}

export interface UploadPluginModalProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

export function UploadPluginModal({ open, ...form }: UploadPluginModalProps): ReactElement {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-w-[480px]">
        <UploadPluginModalForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** The dialog's contents mount each time it opens, so every field starts fresh. */
function UploadPluginModalForm({
  onOpenChange,
}: Omit<UploadPluginModalProps, "open">): ReactElement {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const abortRef = useRef(false)
  const uploadPlugin = usePluginUploadMutation()

  const [queued, setQueued] = useState<readonly QueuedFile[]>([])
  const [dragging, setDragging] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- stops the upload loop when the dialog closes and unmounts this form
  useEffect(
    () => () => {
      abortRef.current = true
    },
    [],
  )

  const handleOpenChange = (next: boolean) => {
    if (!next) abortRef.current = true
    onOpenChange(next)
  }

  const appendFiles = (incoming: readonly File[]) => {
    setErrorMessage(null)
    const rejected: string[] = []
    const oversized: string[] = []
    const accepted: File[] = []
    for (const file of incoming) {
      if (!isAcceptedFile(file)) rejected.push(file.name)
      else if (file.size > MAX_FILE_BYTES)
        oversized.push(`${file.name} (${formatByteSize(file.size)} exceeds the 5 MiB limit)`)
      else accepted.push(file)
    }
    if (rejected.length > 0 || oversized.length > 0) {
      const parts: string[] = []
      if (rejected.length > 0) {
        parts.push(
          `Unsupported file${rejected.length === 1 ? "" : "s"}: ${rejected.join(", ")}. Use .zip, .skill, or .md files.`,
        )
      }
      if (oversized.length > 0) {
        parts.push(`File${oversized.length === 1 ? "" : "s"} too large: ${oversized.join(", ")}.`)
      }
      setErrorMessage(parts.join(" "))
    }
    if (accepted.length === 0) return
    setQueued((prev) => {
      const seen = new Set(prev.map((entry) => entry.id))
      const next = [...prev]
      for (const file of accepted) {
        const id = `${file.name}:${file.size}:${file.lastModified}`
        if (!seen.has(id)) {
          seen.add(id)
          next.push({ id, file })
        }
      }
      return next
    })
  }

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : []
    if (files.length > 0) appendFiles(files)
    e.target.value = ""
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragging(false)
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : []
    if (files.length > 0) appendFiles(files)
  }

  const handleRemove = (id: string) => {
    setQueued((prev) => prev.filter((entry) => entry.id !== id))
    setErrorMessage(null)
  }

  const handleUpload = async () => {
    if (queued.length === 0 || isUploading) return
    abortRef.current = false
    setIsUploading(true)
    setErrorMessage(null)

    const succeeded: { readonly kind: "plugin" | "skill"; readonly name: string }[] = []
    const failed: { readonly entry: QueuedFile; readonly reason: string }[] = []

    for (const entry of queued) {
      if (abortRef.current) break
      if (entry.file.size > MAX_FILE_BYTES) {
        failed.push({
          entry,
          reason: `${entry.file.name} exceeds the 5 MiB limit.`,
        })
        continue
      }
      try {
        const contentBase64 = await readFileAsBase64(entry.file)
        if (abortRef.current) break
        const result = await uploadPlugin.mutateAsync({
          filename: entry.file.name,
          contentBase64,
        })
        succeeded.push({ kind: result.kind, name: result.name })
      } catch (err) {
        failed.push({
          entry,
          reason: err instanceof Error ? err.message : `Failed to upload ${entry.file.name}`,
        })
      }
    }

    setIsUploading(false)
    if (abortRef.current) return

    if (succeeded.length === 1) {
      const first = succeeded[0]!
      toast.success(`Uploaded ${first.kind} ${first.name}`)
    } else if (succeeded.length > 1) {
      toast.success(`Uploaded ${succeeded.length} items to your workspace`)
    }

    if (failed.length > 0) {
      setQueued(failed.map((item) => item.entry))
      const summary = failed.map((item) => `${item.entry.file.name}: ${item.reason}`).join(" ")
      setErrorMessage(summary)
      toast.error(failed[0]!.reason)
      return
    }

    onOpenChange(false)
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="font-title font-normal text-title">
          Upload a plugin
        </DialogTitle>
        <DialogDescription>
          Add a plugin to your workspace from a .zip or plugin archive, or a skill from a
          .skill, .zip, or .md file.
        </DialogDescription>
      </DialogHeader>

      <DialogPanel className="space-y-4">
        <div className="flex items-start gap-2.5 rounded-[10px] bg-warning px-3 py-2.5 text-footnote text-warning">
          <AppIcon icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
          <span>
            Only upload plugins you trust. Uploaded plugins and skills can add instructions,
            tools, and slash commands to your workspace.
          </span>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept=".zip,.skill,.md"
          multiple
          onChange={handleFileChange}
          className="hidden"
        />

        <div
          role="button"
          tabIndex={0}
          aria-label="Choose plugin or skill files to upload"
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault()
              inputRef.current?.click()
            }
          }}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragging(false)
            }
          }}
          onDrop={handleDrop}
          className={cn(
            "flex cursor-pointer flex-col items-center justify-center rounded-[12px] border border-dashed px-5 py-8 text-center transition-colors duration-fast ease-out focus-visible:shadow-focus focus-visible:outline-none",
            dragging
              ? "border-stronger bg-fill-ghost-selected"
              : "border-line bg-fill-ghost-hover hover:bg-fill-ghost-selected",
          )}
        >
          <div className="grid size-10 place-items-center rounded-[10px] bg-fill-ghost-selected text-primary">
            <AppIcon icon={Upload01Icon} className="size-4" />
          </div>
          <div className="mt-3 text-body font-medium text-primary">
            Drop files here or click to browse
          </div>
          <div className="mt-1 text-footnote text-secondary">
            Accepts .zip, .skill, or .md files
          </div>
        </div>

        {queued.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {queued.map(({ id, file }) => {
              const isMarkdown = file.name.toLowerCase().endsWith(".md")
              return (
                <div
                  key={id}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-[8px] bg-fill-ghost-selected py-1 pr-1.5 pl-2.5 text-footnote text-primary"
                >
                  {isMarkdown ? (
                    <AppIcon icon={File02Icon} className="size-3.5 shrink-0 text-secondary" />
                  ) : (
                    <AppIcon icon={FileZipIcon} className="size-3.5 shrink-0 text-secondary" />
                  )}
                  <span className="truncate">{file.name}</span>
                  <span className="shrink-0 text-caption text-muted">
                    {formatByteSize(file.size)}
                  </span>
                  <button
                    type="button"
                    disabled={isUploading}
                    onClick={() => handleRemove(id)}
                    aria-label={`Remove ${file.name}`}
                    className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-[5px] text-secondary transition-colors duration-fast ease-out hover:bg-fill-secondary-hover hover:text-primary disabled:pointer-events-none disabled:opacity-disabled"
                  >
                    <AppIcon icon={Cancel01Icon} className="size-3" />
                  </button>
                </div>
              )
            })}
          </div>
        ) : null}

        {errorMessage ? (
          <div className="rounded-[8px] bg-danger px-3 py-2 text-footnote text-danger">
            {errorMessage}
          </div>
        ) : null}
      </DialogPanel>

      <DialogFooter>
        <button
          type="button"
          onClick={() => handleOpenChange(false)}
          className={SECONDARY_PILL_BUTTON_CLASS}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={queued.length === 0 || isUploading}
          onClick={() => void handleUpload()}
          className={PRIMARY_PILL_BUTTON_CLASS}
        >
          {isUploading
            ? "Uploading…"
            : queued.length > 1
              ? `Upload (${queued.length})`
              : "Upload"}
        </button>
      </DialogFooter>
    </>
  )
}
