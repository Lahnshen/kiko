import { Search01Icon } from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES } from "@kiko/protocol"
import { type ReactElement, useMemo, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { type CatalogItem, useCatalogExploreQuery } from "~/state/queries"
import {
  CatalogGrid,
  CatalogSkeleton,
  EXPLORE_PAGE_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  formatCategoryTitle,
  slugifyCategory,
  useDebouncedValue,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

export function ExploreCategoryPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as { readonly slug?: string }
  const rawSlug = params.slug ?? ""
  const [query, setQuery] = useState("")
  const [kindFilter, setKindFilter] = useState<"all" | "connector" | "skill" | "plugin">("all")
  const debouncedQuery = useDebouncedValue(query, 200)

  const exploreQuery = useCatalogExploreQuery({
    category: rawSlug,
    kind: kindFilter,
    query: debouncedQuery.trim() || undefined,
  })

  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS
  const items = exploreQuery.data?.items ?? NO_ITEMS

  const displayTitle = useMemo(() => {
    const categories = exploreQuery.data?.categories ?? []
    const matched = categories.find((c) => slugifyCategory(c) === rawSlug.toLowerCase())
    return matched ?? formatCategoryTitle(rawSlug)
  }, [exploreQuery.data?.categories, rawSlug])

  const handleSelectItem = (item: CatalogItem) => {
    if (item.kind === "connector") {
      void navigate({ to: KIKO_ROUTES.exploreConnector(item.id) as never })
    } else if (item.kind === "plugin") {
      void navigate({ to: KIKO_ROUTES.explorePlugin(item.slug) as never })
    } else {
      void navigate({ to: KIKO_ROUTES.exploreSkill(item.slug) as never })
    }
  }

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: displayTitle },
        ]}
      />
      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_PAGE_INNER_CLASS}>
          <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
            <h1 className="m-0 font-title text-display font-normal text-primary">{displayTitle}</h1>
            <label className="flex h-9 w-[260px] items-center gap-2 rounded-pill bg-field px-3 text-muted focus-within:shadow-[0_0_0_1px_var(--yk-n-8)]">
              <AppIcon icon={Search01Icon} className="size-[15px] shrink-0 text-muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Search ${displayTitle.toLowerCase()}`}
                aria-label={`Search ${displayTitle}`}
                className="w-full min-w-0 bg-transparent text-base pointer-fine:text-body text-primary outline-none placeholder:text-muted"
              />
            </label>
          </header>

          <div className="mb-6 flex items-center gap-1">
            {(
              [
                { id: "all", label: "All" },
                { id: "connector", label: "Apps" },
                { id: "skill", label: "Skills" },
                { id: "plugin", label: "Plugins" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setKindFilter(opt.id)}
                className={cn(
                  "h-8 cursor-pointer rounded-pill px-3 text-body transition-colors duration-fast",
                  kindFilter === opt.id
                    ? "bg-selected text-primary"
                    : "text-secondary hover:text-primary",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {exploreQuery.isLoading ? (
            <CatalogSkeleton />
          ) : items.length === 0 ? (
            <p className="py-10 text-body text-muted">
              Nothing here yet. Try another category or source, or ask Yuki to connect any app by
              its address.
            </p>
          ) : (
            <CatalogGrid
              items={items}
              onSelect={handleSelectItem}
              managedHubs={managedHubs}
            />
          )}
        </div>
      </div>
    </div>
  )
}
