import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES } from "@kiko/protocol"
import { type ReactElement, useMemo } from "react"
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
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

export function ExploreCategoryPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as { readonly slug?: string }
  const rawSlug = params.slug ?? ""

  const exploreQuery = useCatalogExploreQuery({
    category: rawSlug,
    kind: "connector",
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
          { label: "Apps", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: displayTitle },
        ]}
      />
      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_PAGE_INNER_CLASS}>
          <h1 className="m-0 font-title text-display font-normal text-primary">{displayTitle}</h1>
          <p className="mt-1 mb-0 text-body text-secondary">
            {items.length} {items.length === 1 ? "app" : "apps"}
          </p>

          <div className="mt-8">
            {exploreQuery.isLoading ? (
              <CatalogSkeleton />
            ) : items.length === 0 ? (
              <p className="py-6 text-body text-muted">No apps in {displayTitle}.</p>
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
    </div>
  )
}
