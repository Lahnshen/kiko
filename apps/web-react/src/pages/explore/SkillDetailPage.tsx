import { ArrowUpRight01Icon, GithubIcon } from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type ReactElement, useCallback, useMemo, useState } from "react"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  readCatalogRepoFile,
  useCatalogExploreQuery,
  useCatalogInspectPluginQuery,
  useSkillDeleteMutation,
  useSkillImportMutation,
  useSkillsDetailQuery,
} from "~/state/queries"
import { SkillMarkdownViewer, type SkillViewMode } from "./SkillMarkdownViewer"
import {
  DetailHeader,
  EXPLORE_DETAIL_META_CLASS,
  EXPLORE_META_LINK_CLASS,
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
  formatExploreError,
  formatRelativeTime,
  isHiddenCategory,
  slugifyCategory,
} from "./explore-shared"

function deriveGitHubRepoUrl(source: string | undefined, commitSha?: string | null): string {
  if (!source?.startsWith("github:")) return ""
  const rest = source.slice("github:".length).replace(/^\/+|\/+$/g, "")
  const parts = rest.split("/").filter(Boolean)
  if (parts.length < 2) return ""
  const [owner, repo, ...sub] = parts
  const sha = commitSha?.trim()
  const ref = sha || "main"
  if (sub.length > 0) {
    return `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(ref)}/${sub.join("/")}`
  }
  return sha
    ? `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(sha)}`
    : `https://github.com/${owner}/${repo}`
}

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
  const description = installedSkill?.description || catalogItem?.description || ""
  const installedRepoUrl = deriveGitHubRepoUrl(installedSkill?.source, installedSkill?.commitSha)
  const repoUrl = installedSkill
    ? (installedRepoUrl || catalogItem?.repoUrl || "")
    : (catalogItem?.repoUrl ?? "")
  const inspectRepoUrl = installedSkill ? installedRepoUrl : repoUrl
  const inspectQuery = useCatalogInspectPluginQuery(
    displayName || rawName,
    inspectRepoUrl || undefined,
    Boolean(inspectRepoUrl),
  )
  const repoSlug = extractRepoSlug(repoUrl)
  const isUserOwned = Boolean(
    installedSkill && (installedSkill.source === "manual" || installedSkill.source === "upload"),
  )
  const makerLabel = isUserOwned
    ? "You"
    : catalogItem?.publisher ||
      (repoUrl.toLowerCase().includes("github.com/anthropics/") ? "Anthropic" : "")
  const rawCategory = catalogItem?.categories[0] ?? null
  const visibleCategory = !isHiddenCategory(rawCategory) ? rawCategory : null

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
    if (inspectQuery.data?.files) {
      for (const [path, content] of Object.entries(inspectQuery.data.files)) {
        if (hasInstalledSkillMd && isSkillMdPath(path)) continue
        if (out[path] === undefined && typeof content === "string") out[path] = content
      }
    }
    if (!installedSkill && catalogItem?.files) {
      for (const [path, content] of Object.entries(catalogItem.files)) {
        if (out[path] === undefined) out[path] = content
      }
    }
    if (!installedSkill && catalogItem?.skills) {
      for (const s of catalogItem.skills) {
        const p = s.path || "SKILL.md"
        if (out[p] === undefined && s.bodyMd) out[p] = s.bodyMd
      }
    }
    return out
  }, [installedSkill, inspectQuery.data?.files, catalogItem])

  const allFilePaths = useMemo<readonly string[]>(() => {
    const merged = new Set<string>(Object.keys(filesMap))
    for (const p of inspectQuery.data?.filePaths ?? []) {
      if (p) merged.add(p)
    }
    return [...merged].sort((a, b) => a.localeCompare(b))
  }, [filesMap, inspectQuery.data?.filePaths])

  const handleReadRemoteFile = useCallback(
    async (path: string): Promise<string> => {
      if (!inspectRepoUrl) return ""
      const res = await readCatalogRepoFile(inspectRepoUrl, path)
      return res.content
    },
    [inspectRepoUrl],
  )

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
      toast.error(formatExploreError(err, `Failed to add ${displayName}`))
    }
  }

  const handleRemove = async () => {
    if (!installedSkill) return
    try {
      await deleteSkill.mutateAsync({ name: installedSkill.name })
      toast.success(`Removed ${installedSkill.name}`)
    } catch (err) {
      toast.error(formatExploreError(err, `Failed to remove ${installedSkill.name}`))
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
          {
            label: "Skills",
            onClick: () =>
              void navigate({
                to: KIKO_ROUTES.explore() as never,
                search: { tab: "skills" } as never,
              }),
          },
          { label: displayName },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_SKILL_INNER_CLASS}>
          <DetailHeader
            tile={
              <ItemIcon
                name={displayName}
                slug={displayName}
                kind="skill"
                logoUrl={catalogItem?.logoUrl}
                size="lg"
                badge={null}
              />
            }
            title={displayName}
            summary={description}
            actions={
              importSkill.isPending ? (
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
              ) : null
            }
          />

          <div className={EXPLORE_DETAIL_META_CLASS}>
            {makerLabel ? (
              <span>
                By <span className="text-secondary">{makerLabel}</span>
              </span>
            ) : null}
            {!isUserOwned && repoUrl && repoSlug ? (
              <a
                href={repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={EXPLORE_META_LINK_CLASS}
              >
                <AppIcon icon={GithubIcon} className="size-[13px] shrink-0" />
                <span>{repoSlug}</span>
                <AppIcon icon={ArrowUpRight01Icon} className="size-[13px] shrink-0 text-muted" />
              </a>
            ) : null}
            {installedSkill?.updatedAt ? (
              <span>Updated {formatRelativeTime(installedSkill.updatedAt)}</span>
            ) : null}
            {visibleCategory ? <span>{visibleCategory}</span> : null}
          </div>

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

          <SkillMarkdownViewer
            className="mt-9"
            treeWidth="compact"
            files={filesMap}
            filePaths={allFilePaths}
            {...(inspectRepoUrl
              ? {
                  readFile: {
                    key: ["skill-files", displayName, inspectRepoUrl],
                    read: handleReadRemoteFile,
                  },
                }
              : {})}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
          />
        </div>
      </div>
    </div>
  )
}
