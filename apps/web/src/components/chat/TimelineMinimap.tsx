import { ArrowDown01Icon, ArrowUp01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react"
import {
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "@kiko/client/timeline/MessagesTimeline.logic"
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip"
import { cn } from "~/lib/utils"
import { resolveTimelineMinimapPreview, type TimelineMinimapItem } from "./timelineMinimapItems"

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(onRelease: () => void): () => void {
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return
    stop()
    onRelease()
  }
  const stop = () => {
    window.removeEventListener("mouseup", check)
    window.removeEventListener("mousemove", check)
  }
  window.addEventListener("mouseup", check)
  window.addEventListener("mousemove", check)
  return stop
}

/** Port of t3code:apps/web/src/components/chat/TimelineMinimap.tsx. */
export function TimelineMinimap({
  hasPersistentGutter,
  hitStrip: { left: hitStripLeft, width: hitStripWidth },
  currentIndex,
  atEnd,
  items,
  stripMap,
  onMarksLayoutChange,
  onWheel,
  onSelect,
}: {
  readonly hasPersistentGutter: boolean
  readonly hitStrip: { readonly left: number; readonly width: number }
  readonly currentIndex: number | null
  readonly atEnd: boolean
  readonly items: ReadonlyArray<TimelineMinimapItem>
  readonly stripMap: Map<string, HTMLSpanElement>
  readonly onMarksLayoutChange?: () => void
  readonly onWheel: (event: WheelEvent) => void
  readonly onSelect: (item: TimelineMinimapItem) => void
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null)
  const railNodeRef = useRef<HTMLDivElement | null>(null)
  const wheelTargetRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return
      node.addEventListener("wheel", onWheel, { passive: false })
      return () => node.removeEventListener("wheel", onWheel)
    },
    [onWheel],
  )

  const [railHeight, setRailHeight] = useState(0)
  const railRef = useCallback((node: HTMLDivElement | null) => {
    railNodeRef.current = node
    if (!node) return
    const updateHeight = (next: number) => {
      const rounded = Math.round(next)
      setRailHeight((current) => (Math.abs(current - rounded) < 1 ? current : rounded))
    }
    updateHeight(node.getBoundingClientRect().height)
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry) updateHeight(entry.contentRect.height)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const pressedOnStripRef = useRef(false)
  const [passThrough, setPassThrough] = useState(false)
  const releaseCleanupsRef = useRef(new Set<() => void>())

  const trackMouseRelease = useCallback((onRelease: () => void) => {
    let stop: (() => void) | null = null
    stop = onMouseButtonsReleased(() => {
      if (stop) releaseCleanupsRef.current.delete(stop)
      onRelease()
    })
    releaseCleanupsRef.current.add(stop)
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- releases pointer listeners on unmount
  useEffect(
    () => () => {
      for (const stop of releaseCleanupsRef.current) stop()
      releaseCleanupsRef.current.clear()
    },
    [],
  )

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null
  const activeItem = resolveTimelineMinimapPreview(
    resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null),
  )
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length)
  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null
  const previousItem =
    resolvedCurrentIndex === null ? null : (items[resolvedCurrentIndex - 1] ?? null)
  const nextItem =
    resolvedCurrentIndex === null || atEnd ? null : (items[resolvedCurrentIndex + 1] ?? null)

  // A rail too short for every item groups neighbours onto one strip; the pointer and
  // keyboard still resolve single items.
  const markCount = resolveTimelineMinimapMarkCount(items.length, railHeight)
  const marks = useMemo<TimelineMinimapItem[][]>(() => {
    const grouped: TimelineMinimapItem[][] = Array.from({ length: markCount }, () => [])
    for (const [index, item] of items.entries()) {
      grouped[resolveTimelineMinimapMarkIndex(index, items.length, markCount)]?.push(item)
    }
    return grouped
  }, [items, markCount])
  const activeMarkIndex =
    resolvedActiveIndex === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedActiveIndex, items.length, markCount)

  // Synchronize stripMap once per marks layout change (never on hover) and refresh in-view state before paint.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- populates DOM strip lookup map and syncs data-in-view before paint
  useLayoutEffect(() => {
    const railNode = railNodeRef.current
    if (!railNode || items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
      stripMap.clear()
      return
    }
    stripMap.clear()
    const strips = railNode.querySelectorAll<HTMLSpanElement>("[data-minimap-strip]")
    for (let index = 0; index < marks.length; index += 1) {
      const node = strips[index]
      if (!node) continue
      for (const item of marks[index]!) {
        stripMap.set(item.id, node)
      }
    }
    onMarksLayoutChange?.()
    return () => {
      stripMap.clear()
    }
  }, [items.length, marks, onMarksLayoutChange, stripMap])

  const resolveActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    })
  }

  const updateActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const nextIndex = resolveActiveIndexFromPointer(event)
    setActiveIndex(nextIndex)
  }

  const moveActiveIndex = (delta: number) => {
    setActiveIndex((current) => {
      const base = current ?? 0
      return Math.max(0, Math.min(items.length - 1, base + delta))
    })
  }

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
    return null
  }

  return (
    <div
      className={cn(
        "group/minimap pointer-events-none absolute inset-y-0 left-0 z-40 w-18",
        hasPersistentGutter
          ? "opacity-100"
          : "hidden opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 [@media(pointer:fine)]:block",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
      ref={wheelTargetRef}
    >
      <div className="relative h-full w-full select-none">
        <div
          className={cn(
            "absolute top-1/2 -translate-y-1/2",
            hitStripWidth > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          ref={railRef}
          onMouseDown={() => {
            if (pressedOnStripRef.current) return
            pressedOnStripRef.current = true
            trackMouseRelease(() => {
              pressedOnStripRef.current = false
            })
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return
            setPassThrough(true)
            trackMouseRelease(() => setPassThrough(false))
          }}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
            width: hitStripWidth,
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={previousItem === null}
            interactive={navigationInteractive}
            onClick={() => {
              if (previousItem) onSelect(previousItem)
            }}
          />
          <button
            aria-label={`Jump to message: ${activeItem?.userText ?? "User message"}`}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none focus-visible:shadow-focus"
            onBlur={() => setActiveIndex(null)}
            onClick={(event) => {
              const nextIndex = resolveActiveIndexFromPointer(event)
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null)
              if (selectedItem) {
                onSelect(selectedItem)
              }
              event.currentTarget.blur()
            }}
            onFocus={() => setActiveIndex((current) => current ?? resolvedCurrentIndex ?? 0)}
            onKeyDownCapture={(event) => {
              if (event.key !== "Escape" || activeItem === null || event.defaultPrevented) return
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
              event.preventDefault()
              event.stopPropagation()
              setActiveIndex(null)
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault()
                moveActiveIndex(1)
              } else if (event.key === "ArrowUp") {
                event.preventDefault()
                moveActiveIndex(-1)
              } else if (event.key === "Home") {
                event.preventDefault()
                setActiveIndex(0)
              } else if (event.key === "End") {
                event.preventDefault()
                setActiveIndex(items.length - 1)
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                if (activeItem) {
                  onSelect(activeItem)
                }
              }
            }}
            onMouseLeave={() => setActiveIndex(null)}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return
              updateActiveIndexFromPointer(event)
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
            {marks.map((markItems, index) => {
              const top = `${resolveTimelineMinimapTopPercent(index, markCount)}%`
              const activeDistance =
                activeMarkIndex === null ? null : Math.abs(index - activeMarkIndex)
              return (
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full after:absolute after:inset-0 after:rounded-full after:bg-ink/60 after:opacity-0 data-[in-view=true]:after:opacity-100",
                    activeDistance === 0 ? "bg-ink-secondary/65" : "bg-ink-secondary/30",
                    activeDistance === 0
                      ? "scale-x-100"
                      : activeDistance === 1
                        ? "scale-x-[0.667]"
                        : activeDistance === 2
                          ? "scale-x-[0.417]"
                          : "scale-x-[0.333]",
                  )}
                  data-in-view="false"
                  data-minimap-strip=""
                  key={markItems[0]?.id ?? index}
                  style={{ top }}
                />
              )
            })}
            {activeItem ? (
              <span
                className="pointer-events-none absolute left-8 w-80 -translate-y-1/2"
                style={{ top: `${activeTopPercent}%` }}
              >
                <span className="glass-menu block rounded-xl border border-line p-3 text-left text-primary shadow-popover">
                  <span className="block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-body font-medium leading-5">
                    {activeItem.userText ?? "User message"}
                  </span>
                  {activeItem.assistantText ? (
                    <span
                      className="mt-1 max-h-[3.75rem] overflow-hidden text-secondary text-body leading-5"
                      style={{
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical",
                        WebkitLineClamp: 3,
                      }}
                    >
                      {activeItem.assistantText}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </button>
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextItem === null}
            interactive={navigationInteractive}
            onClick={() => {
              if (nextItem) onSelect(nextItem)
            }}
          />
        </div>
      </div>
    </div>
  )
}

function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  onClick,
}: {
  readonly direction: "previous" | "next"
  readonly disabled: boolean
  readonly interactive: boolean
  readonly onClick: () => void
}) {
  const previous = direction === "previous"
  const label = previous ? "Previous turn" : "Next turn"
  const Icon = previous ? ArrowUp01Icon : ArrowDown01Icon

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 group-hover/minimap:opacity-100 hover:opacity-100 focus-within:opacity-100",
              interactive ? "pointer-events-auto" : "pointer-events-none",
              previous ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]",
            )}
          />
        }
      >
        <button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          type="button"
          className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-primary/90 transition-colors hover:bg-fill-ghost-hover hover:text-primary disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:shadow-focus"
        >
          <AppIcon icon={Icon} className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  )
}
