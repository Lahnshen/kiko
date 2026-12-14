import { ArrowRight01Icon } from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES } from "@kiko/protocol"
import { type ReactElement, useMemo, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { useFlash } from "~/hooks/useFlash"
import { useCatalogExploreQuery, useMcpServersQuery, useRoutinesQuery } from "~/state/queries"
import {
  ScheduledTaskModal,
  type ScheduledTaskDraft,
  formatScheduleSummary,
  type RoutineViewWithMeta,
} from "~/pages/scheduled/ScheduledTaskModal"
import { ROUTINE_TEMPLATES } from "./routine-templates"
import {
  EXPLORE_DETAIL_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ExploreRow,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  isMcpServerConnected,
  resolveItemBadge,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

export function ExploreRoutineDetailPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as { readonly id?: string }
  const routineId = params.id ?? ""

  const [modalOpen, setModalOpen] = useState(false)
  const [justAdded, flashJustAdded] = useFlash(2600)

  const routinesQuery = useRoutinesQuery()
  const mcpQuery = useMcpServersQuery()
  const exploreQuery = useCatalogExploreQuery({})
  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS

  const template = useMemo(
    () => ROUTINE_TEMPLATES.find((t) => t.id === routineId),
    [routineId],
  )

  const existingUserRoutine = useMemo(() => {
    const list = routinesQuery.data ?? []
    const byId = list.find((r) => r.id === routineId)
    if (byId) return byId
    if (template) {
      return list.find(
        (r) =>
          (!r.id.startsWith("builtin:") || r.enabled) &&
          r.name.trim().toLowerCase() === template.name.trim().toLowerCase(),
      )
    }
    return undefined
  }, [routinesQuery.data, routineId, template])

  const isYours = Boolean(existingUserRoutine)
  const name = existingUserRoutine?.name ?? template?.name ?? routineId
  const userMeta = existingUserRoutine as RoutineViewWithMeta | undefined
  const description =
    userMeta?.description ||
    template?.description ||
    "Automated routine run by Yuki in the background."
  const instructions = existingUserRoutine?.prompt ?? template?.draft.prompt ?? ""
  const repeatsLabel = existingUserRoutine
    ? formatScheduleSummary(existingUserRoutine.scheduleType, existingUserRoutine.schedule)
    : (template?.scheduleSummary ?? "Daily at 8:00 AM")

  const appsUsed = template?.apps ?? NO_ITEMS
  const sampleLines = template?.sampleLines ?? [
    name,
    description,
  ]

  const isAppConnected = (appSlug: string, appName: string): boolean => {
    const lowerSlug = appSlug.toLowerCase()
    const lowerName = appName.toLowerCase()
    const inMcp = (mcpQuery.data ?? []).some(
      (s) =>
        isMcpServerConnected(s) &&
        (s.name.toLowerCase() === lowerSlug || s.name.toLowerCase() === lowerName),
    )
    if (inMcp) return true
    return (exploreQuery.data?.items ?? []).some(
      (i) =>
        i.kind === "connector" &&
        Boolean(i.connected) &&
        (i.slug.toLowerCase() === lowerSlug || i.name.toLowerCase() === lowerName),
    )
  }

  const initialDraft: ScheduledTaskDraft | null = template ? template.draft : null
  const [prevRoutineCount, setPrevRoutineCount] = useState<number | null>(null)
  const currentRoutineCount = routinesQuery.data?.length ?? 0

  const handleModalOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && prevRoutineCount !== null && currentRoutineCount > prevRoutineCount) {
      flashJustAdded(true)
    }
    setModalOpen(nextOpen)
  }

  if (routinesQuery.isLoading && !template && !existingUserRoutine) {
    return <ExploreDetailSkeleton kind="routine" sectionLabel="Routines" />
  }

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: "Routines", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: name },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_DETAIL_INNER_CLASS}>
          {/* Header */}
          <header className="flex flex-wrap items-center gap-5">
            <ItemIcon name={name} slug={routineId} kind="routine" size="lg" />
            <div className="min-w-0 flex-1">
              <h1 className="m-0 font-title text-display font-normal text-primary">{name}</h1>
              <p className="mt-1 mb-0 truncate text-base text-secondary">{description}</p>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {justAdded ? (
                <span className="text-footnote text-muted">Added to Routines</span>
              ) : null}
              {isYours && existingUserRoutine ? (
                <button
                  type="button"
                  onClick={() =>
                    void navigate({ to: KIKO_ROUTES.routine(existingUserRoutine.id) as never })
                  }
                  className={SECONDARY_PILL_BUTTON_CLASS}
                >
                  <span>Open in Routines</span>
                  <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setPrevRoutineCount(currentRoutineCount)
                    setModalOpen(true)
                  }}
                  className={PRIMARY_PILL_BUTTON_CLASS}
                >
                  Use this routine
                </button>
              )}
            </div>
          </header>

          {/* Two-column read-only view */}
          <div className="mt-10 grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_280px]">
            {/* Main column */}
            <div className="min-w-0">
              <section>
                <h2 className="m-0 mb-3 text-footnote font-normal text-muted">What you’ll get</h2>
                <div className="pl-3.5 shadow-[inset_2px_0_0_var(--yk-n-6)]">
                  {sampleLines.map((line, idx) => (
                    <p
                      key={idx}
                      className={
                        idx === 0
                          ? "m-0 py-[3px] text-body text-primary"
                          : "m-0 py-[3px] text-body text-secondary"
                      }
                    >
                      {line}
                    </p>
                  ))}
                </div>
              </section>

              {appsUsed.length > 0 ? (
                <section className="mt-9">
                  <h2 className="m-0 mb-2 text-footnote font-normal text-muted">Uses</h2>
                  <div className="space-y-0.5">
                    {appsUsed.map((app) => {
                      const connected = isAppConnected(app.slug, app.name)
                      return (
                        <ExploreRow
                          key={app.slug}
                          compact
                          tile={
                            <ItemIcon
                              name={app.name}
                              slug={app.slug}
                              kind="connector"
                              size="sm"
                              badge={resolveItemBadge(
                                { kind: "connector", name: app.name },
                                managedHubs,
                              )}
                            />
                          }
                          name={app.name}
                          subtitle={
                            connected
                              ? "Connected"
                              : "Yuki asks you to sign in on the first run"
                          }
                          onClick={() =>
                            void navigate({ to: KIKO_ROUTES.exploreConnector(app.slug) as never })
                          }
                        />
                      )
                    })}
                  </div>
                </section>
              ) : null}
            </div>

            {/* Side column (read-only mirror of RoutineDetailPage aside) */}
            <aside className="min-w-0">
              <div className="mb-4 border-b border-hairline pb-4">
                <h3 className="m-0 mb-2 text-heading font-medium text-primary">Instructions</h3>
                <p className="m-0 line-clamp-3 text-body text-secondary">{instructions}</p>
              </div>

              <div className="mb-4 border-b border-hairline pb-4">
                <h3 className="m-0 mb-2 text-heading font-medium text-primary">Repeats</h3>
                <p className="m-0 text-body text-primary">{repeatsLabel}</p>
              </div>

              <div className="mb-2 pb-2">
                <h3 className="m-0 mb-2 text-heading font-medium text-primary">Permissions</h3>
                <p className="m-0 text-body text-primary">Auto</p>
                <p className="mt-0.5 mb-0 text-footnote text-secondary">Runs without asking.</p>
              </div>

              <p className="mt-2 mb-0 text-footnote text-muted">
                {isYours
                  ? "Change it on its page in Routines."
                  : "You can change any of this before it’s created."}
              </p>
            </aside>
          </div>
        </div>
      </div>

      {/* Existing single routine editor dialog, pre-filled from template */}
      <ScheduledTaskModal
        open={modalOpen}
        onOpenChange={handleModalOpenChange}
        initialDraft={initialDraft}
      />
    </div>
  )
}
