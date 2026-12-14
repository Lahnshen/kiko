import { Alert02Icon, ArrowLeft01Icon, ArrowRight01Icon, FolderCodeIcon, PlusSignIcon, SparklesIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { type FormEvent, type ReactElement, useMemo, useState } from "react"
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import { Input, Select } from "~/components/ui/controls"
import { toast } from "~/components/ui/toast"
import { cn } from "~/lib/utils"
import {
  type CatalogSourceKind,
  useCatalogSourceAddMutation,
  useCatalogSourcesQuery,
} from "~/state/queries"
import {
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
} from "./explore-shared"
import * as Predicate from "effect/Predicate"

type ModalStep = "choose" | "curated" | "repo"

interface CuratedSourcePreset {
  readonly id: string
  readonly label: string
  readonly displayUrl: string
  readonly url: string
  readonly kind: CatalogSourceKind
  readonly description: string
}

const CURATED_SOURCES: readonly CuratedSourcePreset[] = [
  {
    id: "knowledge-work",
    label: "Knowledge Work",
    displayUrl: "anthropics/knowledge-work-plugins",
    url: "https://github.com/anthropics/knowledge-work-plugins",
    kind: "github-marketplace",
    description: "Productivity, sales, marketing, and team workflow plugins",
  },
  {
    id: "anthropic-skills",
    label: "Anthropic Skills",
    displayUrl: "anthropics/skills",
    url: "https://github.com/anthropics/skills",
    kind: "github-skills",
    description: "Curated SKILL.md library maintained by Anthropic",
  },
  {
    id: "life-sciences",
    label: "Life Sciences",
    displayUrl: "anthropics/life-sciences",
    url: "https://github.com/anthropics/life-sciences",
    kind: "github-marketplace",
    description: "Biotech, bioinformatics, and scientific research plugins",
  },
  {
    id: "financial-services",
    label: "Financial Services",
    displayUrl: "anthropics/financial-services",
    url: "https://github.com/anthropics/financial-services",
    kind: "github-marketplace",
    description: "Financial modeling, equity research, and analysis plugins",
  },
  {
    id: "legal",
    label: "Legal",
    displayUrl: "anthropics/claude-for-legal",
    url: "https://github.com/anthropics/claude-for-legal",
    kind: "github-marketplace",
    description: "Contract review, compliance, and legal operations plugins",
  },
  {
    id: "healthcare",
    label: "Healthcare",
    displayUrl: "anthropics/healthcare",
    url: "https://github.com/anthropics/healthcare",
    kind: "github-marketplace",
    description: "Clinical operations and healthcare workflow plugins",
  },
  {
    id: "mcp-registry",
    label: "Official MCP Registry",
    displayUrl: "registry.modelcontextprotocol.io",
    url: "https://registry.modelcontextprotocol.io/v0/servers",
    kind: "mcp-registry",
    description: "Public Model Context Protocol remote server registry",
  },
  {
    id: "composio-toolkits",
    label: "Composio Toolkits",
    displayUrl: "backend.composio.dev/api/v3.1/toolkits",
    url: "https://backend.composio.dev/api/v3.1/toolkits",
    kind: "composio-toolkits",
    description: "250+ managed OAuth connectors for SaaS apps",
  },
]

const REPO_KIND_OPTIONS = [
  { value: "github-marketplace", label: "GitHub Marketplace" },
  { value: "github-skills", label: "GitHub Skills" },
  { value: "manifest-url", label: "Manifest URL" },
] as const

function validateRepoUrl(raw: string, kind: CatalogSourceKind): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return "Enter a GitHub repository (owner/repo) or URL."
  if (/\s/.test(trimmed)) return "Enter a valid URL or owner/repo shorthand without spaces."
  if (/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]+$/i.test(trimmed)) {
    if (kind === "manifest-url") {
      return "Enter a valid https:// manifest URL."
    }
    return null
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    const host = parsed.hostname.toLowerCase()
    const isLocal = host === "localhost" || host === "127.0.0.1"
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
      return "URL must start with https://."
    }
    if (!host || (!host.includes(".") && !isLocal)) {
      return "Enter a valid URL (for example https://github.com/owner/repo) or owner/repo."
    }
    if (kind === "github-marketplace" || kind === "github-skills") {
      if (host !== "github.com" && host !== "www.github.com") {
        return "GitHub sources must point to github.com/owner/repo."
      }
      if (parsed.pathname.split("/").filter(Boolean).length < 2) {
        return "Enter a GitHub repository URL with owner and repo (for example https://github.com/owner/repo)."
      }
    }
    return null
  } catch {
    return "Enter a valid URL (for example https://github.com/owner/repo) or owner/repo."
  }
}

function normalizeSourceUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(trimmed)) {
    return `https://github.com/${trimmed}`.toLowerCase()
  }
  return trimmed.toLowerCase()
}

function resolveRepoInput(
  rawInput: string,
  kind: CatalogSourceKind,
): { readonly url: string; readonly label: string } {
  const trimmed = rawInput.trim()
  const shorthand = trimmed.match(/^([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/i)
  if (shorthand) {
    const owner = shorthand[1]!
    const repo = shorthand[2]!.replace(/\.git$/i, "")
    return {
      url: `https://github.com/${owner}/${repo}`,
      label: formatRepoLabel(repo),
    }
  }
  const url =
    /^https?:\/\//i.test(trimmed) || kind === "manifest-url"
      ? trimmed
      : `https://${trimmed}`
  try {
    const parsed = new URL(url)
    const parts = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map((part) => part.replace(/\.git$/i, ""))
    const repoName = parts.length >= 2 ? parts[1]! : parts[0] || parsed.hostname
    return {
      url,
      label: formatRepoLabel(repoName),
    }
  } catch {
    return { url, label: trimmed.slice(0, 80) }
  }
}

function formatRepoLabel(raw: string): string {
  const cleaned = raw.replace(/\.git$/i, "").replace(/[-_]+/g, " ").trim()
  if (!cleaned) return "Custom Marketplace"
  return cleaned
    .split(/\s+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
    .slice(0, 120)
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message
  if (typeof err === "string" && err.trim()) return err
  if (Predicate.hasProperty(err, "message")) {
    const msg = err.message
    if (typeof msg === "string" && msg.trim()) return msg
  }
  return fallback
}

export interface AddMarketplaceModalProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly initialStep?: ModalStep
}

export function AddMarketplaceModal({ open, ...form }: AddMarketplaceModalProps): ReactElement {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-h-[calc(100dvh-2rem)] max-w-[520px]">
        <AddMarketplaceModalForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** The dialog's contents mount each time it opens, so every field starts fresh. */
function AddMarketplaceModalForm({
  onOpenChange,
  initialStep = "choose",
}: Omit<AddMarketplaceModalProps, "open">): ReactElement {
  const { data: sources = [] } = useCatalogSourcesQuery()
  const addSource = useCatalogSourceAddMutation()

  const [step, setStep] = useState<ModalStep>(initialStep)
  const [repoUrl, setRepoUrl] = useState("")
  const [repoKind, setRepoKind] = useState<CatalogSourceKind>("github-marketplace")
  const [addingId, setAddingId] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const existingUrls = useMemo(
    () => new Set(sources.map((src) => normalizeSourceUrl(src.url))),
    [sources],
  )

  const handleAddCurated = async (preset: CuratedSourcePreset) => {
    setAddingId(preset.id)
    setErrorMessage(null)
    try {
      await addSource.mutateAsync({
        kind: preset.kind,
        label: preset.label,
        url: preset.url,
      })
      toast.success(`Added ${preset.label}`)
    } catch (err) {
      const msg = extractErrorMessage(err, `Failed to add ${preset.label}`)
      setErrorMessage(msg)
      toast.error(msg)
    } finally {
      setAddingId(null)
    }
  }

  const handleRepoSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setErrorMessage(null)
    const validationError = validateRepoUrl(repoUrl, repoKind)
    if (validationError) {
      setErrorMessage(validationError)
      return
    }
    const resolved = resolveRepoInput(repoUrl, repoKind)
    try {
      await addSource.mutateAsync({
        kind: repoKind,
        label: resolved.label,
        url: resolved.url,
      })
      toast.success(`Synced marketplace ${resolved.label}`)
      onOpenChange(false)
    } catch (err) {
      setErrorMessage(extractErrorMessage(err, "Failed to sync marketplace."))
    }
  }

  return (
    <>
      {step === "choose" ? (
        <>
          <DialogHeader>
            <DialogTitle className="font-title font-normal text-title">
              Add marketplace
            </DialogTitle>
            <DialogDescription>
              Choose a curated plugin marketplace or sync directly from a Git repository.
            </DialogDescription>
          </DialogHeader>

          <DialogPanel className="space-y-2.5">
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null)
                setStep("curated")
              }}
              className="flex w-full cursor-pointer items-center gap-3.5 rounded-[12px] bg-fill-ghost-hover px-4 py-3.5 text-left transition-colors duration-fast ease-out hover:bg-fill-ghost-selected focus-visible:shadow-focus focus-visible:outline-none"
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-[9px] bg-fill-ghost-selected text-primary">
                <AppIcon icon={SparklesIcon} className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-primary">
                  Browse curated sources
                </span>
                <span className="mt-0.5 block text-footnote text-secondary">
                  Curated marketplaces of plugins and skills
                </span>
              </span>
              <AppIcon icon={ArrowRight01Icon} className="size-4 shrink-0 text-secondary" />
            </button>

            <button
              type="button"
              onClick={() => {
                setErrorMessage(null)
                setStep("repo")
              }}
              className="flex w-full cursor-pointer items-center gap-3.5 rounded-[12px] bg-fill-ghost-hover px-4 py-3.5 text-left transition-colors duration-fast ease-out hover:bg-fill-ghost-selected focus-visible:shadow-focus focus-visible:outline-none"
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-[9px] bg-fill-ghost-selected text-primary">
                <AppIcon icon={FolderCodeIcon} className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-primary">
                  Add from a repository
                </span>
                <span className="mt-0.5 block text-footnote text-secondary">
                  Sync a plugin marketplace from a GitHub repository or Git URL
                </span>
              </span>
              <AppIcon icon={ArrowRight01Icon} className="size-4 shrink-0 text-secondary" />
            </button>
          </DialogPanel>

          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={SECONDARY_PILL_BUTTON_CLASS}
            >
              Cancel
            </button>
          </DialogFooter>
        </>
      ) : step === "curated" ? (
        <>
          <DialogHeader>
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null)
                setStep("choose")
              }}
              className="inline-flex w-fit cursor-pointer items-center gap-1.5 text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary"
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
              <span>Back</span>
            </button>
            <DialogTitle className="font-title font-normal text-title">
              Curated sources
            </DialogTitle>
            <DialogDescription>
              Add verified marketplaces of plugins, skills, and connectors to Explore.
            </DialogDescription>
          </DialogHeader>

          <DialogPanel className="space-y-3">
            {errorMessage ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-[10px] bg-danger px-3 py-2.5 text-footnote text-danger"
              >
                <AppIcon icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
              </div>
            ) : null}

            <div className="divide-y divide-hairline rounded-[12px] bg-fill-ghost-hover">
              {CURATED_SOURCES.map((preset) => {
                const isAdded = existingUrls.has(normalizeSourceUrl(preset.url))
                const isAdding = addingId === preset.id
                return (
                  <div
                    key={preset.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-body font-medium text-primary">
                        {preset.label}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-caption text-muted">
                        {preset.displayUrl}
                      </div>
                      <div className="mt-0.5 truncate text-footnote text-secondary">
                        {preset.description}
                      </div>
                    </div>

                    {isAdded ? (
                      <span className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-[7px] bg-success px-2.5 text-footnote font-control text-success">
                        <AppIcon icon={Tick02Icon} className="size-3.5" />
                        <span>Added</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={isAdding || addingId !== null}
                        onClick={() => void handleAddCurated(preset)}
                        className={cn(SECONDARY_PILL_BUTTON_CLASS, "px-2.5")}
                      >
                        <AppIcon icon={PlusSignIcon} className="size-3.5" />
                        <span>{isAdding ? "Adding…" : "Add"}</span>
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </DialogPanel>

          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={PRIMARY_PILL_BUTTON_CLASS}
            >
              Done
            </button>
          </DialogFooter>
        </>
      ) : (
        <>
          <DialogHeader>
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null)
                setStep("choose")
              }}
              className="inline-flex w-fit cursor-pointer items-center gap-1.5 text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary"
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
              <span>Back</span>
            </button>
            <DialogTitle className="font-title font-normal text-title">
              Add from a repository
            </DialogTitle>
            <DialogDescription>
              Sync a GitHub marketplace repo, single plugin repo or subfolder (.claude-plugin or
              .cursor-plugin), SKILL.md repo, or manifest URL.
            </DialogDescription>
          </DialogHeader>

          <form
            noValidate
            onSubmit={(e) => void handleRepoSubmit(e)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <DialogPanel className="space-y-4">
              <div className="flex items-start gap-2.5 rounded-[10px] bg-warning px-3 py-2.5 text-footnote text-warning">
                <AppIcon icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
                <span>
                  Only sync marketplaces from repositories you trust. Plugins and skills in
                  synced marketplaces can introduce instructions and commands.
                </span>
              </div>

              <div>
                <label
                  htmlFor="marketplace-repo-url"
                  className="mb-1.5 block text-footnote text-secondary"
                >
                  URL
                </label>
                <Input
                  id="marketplace-repo-url"
                  type="text"
                  value={repoUrl}
                  onChange={(e) => {
                    setRepoUrl(e.target.value)
                    setErrorMessage(null)
                  }}
                  placeholder="owner/repo or https://github.com/owner/repo"
                  className="text-base pointer-fine:text-body"
                  autoFocus
                  aria-invalid={errorMessage ? true : undefined}
                  aria-describedby={errorMessage ? "marketplace-repo-url-error" : undefined}
                  onBlur={() => {
                    if (!repoUrl.trim()) return
                    const validationError = validateRepoUrl(repoUrl, repoKind)
                    if (validationError) setErrorMessage(validationError)
                  }}
                />
                <p className="mt-1.5 text-caption text-secondary">
                  GitHub marketplace repos, single plugin repos or subfolders (
                  <span className="font-mono">.claude-plugin</span> or{" "}
                  <span className="font-mono">.cursor-plugin</span>), and{" "}
                  <span className="font-mono">SKILL.md</span> repos are all supported.
                </p>
              </div>

              <div>
                <label className="mb-1.5 block text-footnote text-secondary">
                  Source type
                </label>
                <Select
                  value={repoKind}
                  onValueChange={(value) => {
                    setRepoKind(value as CatalogSourceKind)
                    setErrorMessage(null)
                  }}
                  options={[...REPO_KIND_OPTIONS]}
                  label="Marketplace source type"
                />
              </div>

              {errorMessage ? (
                <div
                  id="marketplace-repo-url-error"
                  role="alert"
                  className="flex items-start gap-2.5 rounded-[10px] bg-danger px-3 py-2.5 text-footnote text-danger"
                >
                  <AppIcon icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{errorMessage}</span>
                </div>
              ) : null}
            </DialogPanel>

            <DialogFooter>
              <button
                type="button"
                disabled={addSource.isPending}
                onClick={() => onOpenChange(false)}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={addSource.isPending || !repoUrl.trim()}
                className={PRIMARY_PILL_BUTTON_CLASS}
              >
                {addSource.isPending ? "Verifying & adding…" : "Sync"}
              </button>
            </DialogFooter>
          </form>
        </>
      )}
    </>
  )
}
