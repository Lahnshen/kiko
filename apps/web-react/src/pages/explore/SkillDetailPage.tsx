import { ArrowUpRight01Icon, GithubIcon } from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type ReactElement, useMemo, useState } from "react"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  useCatalogExploreQuery,
  useSkillDeleteMutation,
  useSkillImportMutation,
  useSkillsDetailQuery,
} from "~/state/queries"
import { SkillMarkdownViewer, type SkillViewMode } from "./SkillMarkdownViewer"
import {
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  EXPLORE_SKILL_INNER_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  ShimmerStatus,
  extractRepoSlug,
  formatRelativeTime,
  resolveItemBadge,
  slugifyCategory,
} from "./explore-shared"

function isSkillMdPath(path: string): boolean {
  const clean = path.replace(/^\/+/, "").toLowerCase()
  return clean === "skill.md" || clean.endsWith("/skill.md")
}

function parseFilesJson(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function SkillDetailPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as {
    readonly id?: string
    readonly name?: string
  }
  const rawName = params.id ?? params.name ?? ""

  const [viewMode, setViewMode] = useState<SkillViewMode>("md")

  const skillsQuery = useSkillsDetailQuery()
  const exploreQuery = useCatalogExploreQuery({})
  const importSkill = useSkillImportMutation()
  const deleteSkill = useSkillDeleteMutation()

  const catalogItem = useMemo(() => {
    const lower = rawName.toLowerCase()
    const normalized = slugifyCategory(rawName)
    return (exploreQuery.data?.items ?? []).find(
      (i) =>
        i.kind === "skill" &&
        (i.slug.toLowerCase() === lower ||
          i.name.toLowerCase() === lower ||
          slugifyCategory(i.slug) === normalized ||
          slugifyCategory(i.name) === normalized ||
          i.id === rawName),
    )
  }, [exploreQuery.data?.items, rawName])

  const installedSkill = useMemo(() => {
    const lower = rawName.toLowerCase()
    const normalized = slugifyCategory(rawName)
    const catalogNameLower = catalogItem?.name.toLowerCase()
    const catalogSlugLower = catalogItem?.slug.toLowerCase()
    const catalogSlugNorm = catalogItem ? slugifyCategory(catalogItem.slug) : ""
    const catalogSkillNames = new Set(
      (catalogItem?.skills ?? []).map((cs) => cs.name.toLowerCase()),
    )
    return (skillsQuery.data ?? []).find((s) => {
      const sLower = s.name.toLowerCase()
      const sNorm = slugifyCategory(s.name)
      return (
        sLower === lower ||
        sNorm === normalized ||
        (catalogNameLower !== undefined && sLower === catalogNameLower) ||
        (catalogSlugLower !== undefined && sLower === catalogSlugLower) ||
        (catalogSlugNorm !== "" && sNorm === catalogSlugNorm) ||
        catalogSkillNames.has(sLower)
      )
    })
  }, [skillsQuery.data, rawName, catalogItem])

  const displayName = installedSkill?.name ?? catalogItem?.name ?? rawName
  const description =
    installedSkill?.description ||
    catalogItem?.description ||
    "Instruction package that teaches Yuki a reusable workflow."
  const repoUrl = catalogItem?.repoUrl ?? ""
  const repoSlug = extractRepoSlug(repoUrl)
  const isUserOwned = Boolean(
    installedSkill && (installedSkill.source === "manual" || installedSkill.source === "upload"),
  )
  const makerLabel = isUserOwned
    ? "You"
    : catalogItem?.publisher ||
      (repoUrl.toLowerCase().includes("github.com/anthropics/") ? "Anthropic" : "Community")
  const category = catalogItem?.categories[0] ?? null

  const badge = resolveItemBadge({
    kind: "skill",
    name: displayName,
    publisher: makerLabel,
    sourceId: installedSkill?.source ?? catalogItem?.sourceId,
    repoUrl,
  })

  const filesMap = useMemo<Readonly<Record<string, string>>>(() => {
    const out: Record<string, string> = {}
    if (installedSkill) {
      const companions = parseFilesJson(installedSkill.filesJson)
      for (const [path, content] of Object.entries(companions)) {
        out[path] = content
      }
      if (installedSkill.bodyMd) {
        const existingSkillMdKey = Object.keys(out).find(isSkillMdPath)
        out[existingSkillMdKey ?? "SKILL.md"] = installedSkill.bodyMd
      }
    }
    const hasInstalledSkillMd = Boolean(installedSkill && Object.keys(out).some(isSkillMdPath))
    if (catalogItem?.files) {
      for (const [path, content] of Object.entries(catalogItem.files)) {
        if (hasInstalledSkillMd && isSkillMdPath(path)) continue
        if (out[path] === undefined) out[path] = content
      }
    }
    if (catalogItem?.skills) {
      for (const s of catalogItem.skills) {
        const p = s.path || "SKILL.md"
        if (hasInstalledSkillMd && isSkillMdPath(p)) continue
        if (out[p] === undefined && s.bodyMd) out[p] = s.bodyMd
      }
    }
    if (Object.keys(out).length === 0) {
      out["SKILL.md"] = `---\nname: ${displayName}\ndescription: ${description}\n---\n\n# ${displayName}\n\n${description}\n`
    }
    return out
  }, [installedSkill, catalogItem, displayName, description])

  const tryPrompts = useMemo<readonly string[]>(() => {
    if (catalogItem?.tryPrompts && catalogItem.tryPrompts.length > 0) {
      return catalogItem.tryPrompts
    }
    return []
  }, [catalogItem?.tryPrompts])

  const handleAdd = async () => {
    if (!repoUrl) {
      toast.error("No source URL available to add this skill.")
      return
    }
    try {
      await importSkill.mutateAsync({ source: repoUrl })
      toast.success(`Added ${displayName}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to add ${displayName}`)
    }
  }

  const handleRemove = async () => {
    if (!installedSkill) return
    try {
      await deleteSkill.mutateAsync({ name: installedSkill.name })
      toast.success(`Removed ${installedSkill.name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to remove ${installedSkill.name}`)
    }
  }

  if (skillsQuery.isLoading && exploreQuery.isLoading && !installedSkill && !catalogItem) {
    return <ExploreDetailSkeleton kind="skill" sectionLabel="Skills" />
  }

  const isAdded = Boolean(installedSkill)

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: "Skills", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: displayName },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_SKILL_INNER_CLASS}>
          {/* Header */}
          <header className="flex flex-wrap items-center gap-5">
            <ItemIcon
              name={displayName}
              slug={displayName}
              kind="skill"
              logoUrl={catalogItem?.logoUrl}
              size="lg"
              badge={badge}
            />
            <div className="min-w-0 flex-1">
              <h1 className="m-0 font-title text-display font-normal text-primary">
                {displayName}
              </h1>
              <p className="mt-1 mb-0 text-base text-secondary">{description}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              {importSkill.isPending ? (
                <ShimmerStatus label="Adding" />
              ) : isAdded ? (
                <>
                  <span className="text-footnote text-muted">Added</span>
                  <button
                    type="button"
                    disabled={deleteSkill.isPending}
                    onClick={() => void handleRemove()}
                    className={SECONDARY_PILL_BUTTON_CLASS}
                  >
                    Remove
                  </button>
                </>
              ) : repoUrl ? (
                <button
                  type="button"
                  onClick={() => void handleAdd()}
                  className={PRIMARY_PILL_BUTTON_CLASS}
                >
                  Add
                </button>
              ) : null}
            </div>
          </header>

          {/* Single meta line (aligned to title at 76px = 56px tile + 20px gap) */}
          <div className="mt-4 flex flex-wrap items-center gap-x-[18px] gap-y-1.5 text-footnote text-muted sm:ml-[76px]">
            <span>
              By <span className="text-secondary">{makerLabel}</span>
            </span>
            {isUserOwned ? (
              <span>Yours, edit it in Library</span>
            ) : repoUrl && repoSlug ? (
              <a
                href={repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-secondary transition-colors duration-fast hover:text-primary"
              >
                <AppIcon icon={GithubIcon} className="size-[13px] shrink-0" />
                <span>{repoSlug}</span>
                <AppIcon icon={ArrowUpRight01Icon} className="size-[13px] shrink-0 text-muted" />
              </a>
            ) : null}
            {installedSkill?.updatedAt ? (
              <span>Updated {formatRelativeTime(installedSkill.updatedAt)}</span>
            ) : null}
            {category ? <span>{category}</span> : null}
          </div>

          {/* Try it pill buttons (only when upstream provides real prompts) */}
          {tryPrompts.length > 0 ? (
            <div className="mt-3.5 flex flex-wrap items-center gap-1.5 sm:ml-[76px]">
              {tryPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={!isAdded}
                  onClick={() => {
                    void navigate({ to: "/" })
                    void sendMessage(MAIN_THREAD_ID, prompt)
                  }}
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-pill bg-control px-2.5 text-footnote transition-colors duration-fast ease-out",
                    isAdded
                      ? "cursor-pointer text-secondary hover:bg-control-hover hover:text-primary"
                      : "pointer-events-none text-muted opacity-55",
                  )}
                >
                  <span>{prompt}</span>
                  <AppIcon icon={ArrowUpRight01Icon} className="size-3 shrink-0" />
                </button>
              ))}
            </div>
          ) : null}

          {/* Files beside: 216px sticky tree beside open file */}
          <SkillMarkdownViewer
            className="mt-9"
            files={filesMap}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
          />
        </div>
      </div>
    </div>
  )
}
