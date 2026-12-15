import { File01Icon, Folder01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useEffect, useSyncExternalStore } from "react"
import { lazyModule } from "~/lib/lazy"
import { cn } from "~/lib/utils"

/**
 * Ported from t3code:apps/web/src/components/chat/PierreEntryIcon.tsx: a file's Pierre icon from the shared sprite,
 * coloured by its token. Loads the resolver and the sprite (@kiko/client/timeline/pierre-icons) as one chunk when
 * a file icon, code block title or chip first renders.
 */
type Pierre = typeof import("./pierreIcons")

let loadedPierre: Pierre | undefined
const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const getSnapshot = () => loadedPierre

export const loadPierreIcons = lazyModule(() =>
  import("./pierreIcons").then((module) => {
    if (typeof document !== "undefined") {
      module.ensurePierreIconSprite()
    }
    loadedPierre = module
    for (const listener of listeners) listener()
    return module
  }),
)

/** The loaded resolver (undefined until the chunk lands), for chip hues, mentionSpec and code-block titles. */
export const pierreIcons = (): Pierre | undefined => loadedPierre

/** Subscribe to Pierre icons readiness in React components. */
export function usePierreIcons(): Pierre | undefined {
  const mod = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the Pierre icon chunk on first render of an icon
  useEffect(() => {
    if (!mod) void loadPierreIcons()
  }, [mod])
  return mod
}

export function PierreEntryIcon({
  pathValue,
  kind = "file",
  mimeType,
  className,
}: {
  readonly pathValue: string
  readonly kind?: "file" | "directory"
  readonly mimeType?: string
  readonly className?: string
}) {
  const mod = usePierreIcons()
  if (!mod) {
    return <span aria-hidden="true" className={cn("inline-block size-4 shrink-0", className)} />
  }
  let resolved: ReturnType<Pierre["resolvePierreIconForEntry"]> | null = null
  try {
    resolved = mod.resolvePierreIconForEntry(pathValue, kind, mimeType)
  } catch {
    resolved = null
  }
  if (!resolved) {
    return kind === "directory" ? (
      <AppIcon icon={Folder01Icon} aria-hidden="true" className={cn("size-4 shrink-0 text-secondary", className)} />
    ) : (
      <AppIcon icon={File01Icon} aria-hidden="true" className={cn("size-4 shrink-0 text-secondary", className)} />
    )
  }
  const color = mod.ICON_COLORS[resolved.token ?? "default"] ?? mod.ICON_COLORS.default!
  return (
    <svg
      aria-hidden="true"
      data-pierre-icon={resolved.name}
      data-icon-token={resolved.token}
      className={cn("size-4 shrink-0", className)}
      style={{ color }}
      viewBox="0 0 16 16"
    >
      <use href={`#${resolved.name}`} />
    </svg>
  )
}
