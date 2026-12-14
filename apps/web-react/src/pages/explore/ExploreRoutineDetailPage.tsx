import { ArrowRight01Icon } from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES } from "@kiko/protocol"
import { type ReactElement, useMemo } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { useRoutinesQuery } from "~/state/queries"
import {
  formatScheduleSummary,
  type RoutineViewWithMeta,
} from "~/pages/scheduled/ScheduledTaskModal"
import {
  EXPLORE_DETAIL_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ItemIcon,
  SECONDARY_PILL_BUTTON_CLASS,
} from "./explore-shared"

export function ExploreRoutineDetailPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as { readonly id?: string }
  const routineId = params.id ?? ""

  const routinesQuery = useRoutinesQuery()

  const routine = useMemo(
    () => (routinesQuery.data ?? []).find((r) => r.id === routineId),
    [routinesQuery.data, routineId],
  )

  if (routinesQuery.isLoading && !routine) {
    return <ExploreDetailSkeleton kind="routine" sectionLabel="Routines" />
  }

  if (!routine) {
    return (
      <div className={EXPLORE_PAGE_SHELL_CLASS}>
        <ExploreBreadcrumb
          segments={[
            { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
            { label: "Routines", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
            { label: routineId || "Routine" },
          ]}
        />
        <div className={EXPLORE_SCROLL_AREA_CLASS}>
          <div className={EXPLORE_DETAIL_INNER_CLASS}>
            <p className="py-10 text-body text-muted">
              This routine was not found. Manage or create routines from the Routines page, or tell
              Yuki in a chat what you want to run on a schedule.
            </p>
            <button
              type="button"
              onClick={() => void navigate({ to: KIKO_ROUTES.routines() as never })}
              className={SECONDARY_PILL_BUTTON_CLASS}
            >
              <span>Open Routines</span>
              <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
            </button>
          </div>
        </div>
      </div>
    )
  }

  const meta = routine as RoutineViewWithMeta
  const description = meta.description || ""
  const repeatsLabel = formatScheduleSummary(routine.scheduleType, routine.schedule)

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: "Routines", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: routine.name },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_DETAIL_INNER_CLASS}>
          <header className="flex flex-wrap items-center gap-5">
            <ItemIcon name={routine.name} slug={routine.id} kind="routine" size="lg" />
            <div className="min-w-0 flex-1">
              <h1 className="m-0 font-title text-display font-normal text-primary">
                {routine.name}
              </h1>
              {description ? (
                <p className="mt-1 mb-0 text-base text-secondary">{description}</p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <button
                type="button"
                onClick={() => void navigate({ to: KIKO_ROUTES.routine(routine.id) as never })}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                <span>Open in Routines</span>
                <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
              </button>
            </div>
          </header>

          <div className="mt-10 grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_280px]">
            <div className="min-w-0">
              <section>
                <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">Instructions</h2>
                <div className="pl-3.5 shadow-[inset_2px_0_0_var(--yk-n-6)]">
                  <p className="m-0 whitespace-pre-wrap text-body leading-5 text-primary">
                    {routine.prompt}
                  </p>
                </div>
              </section>
            </div>

            <aside className="min-w-0">
              <div className="border-b border-hairline pb-4 mb-4">
                <h2 className="m-0 mb-1.5 text-body font-medium text-primary">Status</h2>
                <p className="m-0 text-body text-secondary">
                  {routine.enabled ? "On" : "Paused"}
                </p>
              </div>

              <div className="border-b border-hairline pb-4 mb-4">
                <h2 className="m-0 mb-1.5 text-body font-medium text-primary">Repeats</h2>
                <p className="m-0 text-body text-primary">{repeatsLabel}</p>
              </div>

              <div>
                <h2 className="m-0 mb-1.5 text-body font-medium text-primary">Permissions</h2>
                <p className="m-0 text-body text-primary">Auto</p>
                <p className="mt-1 mb-0 text-footnote text-muted">Runs without asking.</p>
                <p className="mt-3 mb-0 text-footnote text-muted">
                  Change it on its page in Routines.
                </p>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </div>
  )
}
