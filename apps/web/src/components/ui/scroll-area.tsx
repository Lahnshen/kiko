import type { ComponentProps, ReactNode, Ref } from "react"
import { ScrollArea as BaseScrollArea } from "@base-ui/react/scroll-area"
import { cn } from "~/lib/utils"

const scrollFadeClass =
  "[--scroll-area-overflow-y-start:inherit] [--scroll-area-overflow-y-end:inherit] [--scroll-area-overflow-x-start:inherit] [--scroll-area-overflow-x-end:inherit] mask-t-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-start)))] mask-b-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-y-end)))] mask-l-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-start)))] mask-r-from-[calc(100%-min(var(--fade-size),var(--scroll-area-overflow-x-end)))] focus-visible:mask-none [--fade-size:1.5rem]"

const hideNativeScrollbarClass =
  "[-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"

export function getVirtualizedScrollFadeClassName({
  top,
  bottom,
}: {
  top: boolean
  bottom: boolean
}): string | undefined {
  if (!top && !bottom) return undefined

  return cn(
    "virtualized-scroll-fade [--fade-size:1.5rem]",
    top &&
      bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,transparent,black_var(--fade-size),black_calc(100%-var(--fade-size)),transparent)]",
    top &&
      !bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,transparent,black_var(--fade-size))]",
    !top &&
      bottom &&
      "[--virtualized-scroll-fade-mask:linear-gradient(to_bottom,black_calc(100%-var(--fade-size)),transparent)]",
  )
}

export interface ScrollAreaProps
  extends Omit<ComponentProps<typeof BaseScrollArea.Root>, "className" | "children"> {
  className?: string
  viewportClassName?: string
  contentClassName?: string
  viewportRef?: Ref<HTMLDivElement>
  scrollFade?: boolean
  scrollFadePadding?: boolean
  hideScrollbars?: boolean
  orientation?: "vertical" | "horizontal" | "both"
  verticalScrollbarClassName?: string
  horizontalScrollbarClassName?: string
  chainVerticalScroll?: boolean
  children?: ReactNode
}

export function ScrollArea({
  className,
  viewportClassName,
  contentClassName,
  viewportRef,
  scrollFade = false,
  scrollFadePadding = true,
  hideScrollbars = false,
  orientation = "both",
  verticalScrollbarClassName,
  horizontalScrollbarClassName,
  chainVerticalScroll = false,
  children,
  ...props
}: ScrollAreaProps) {
  const showVertical = !hideScrollbars && (orientation === "vertical" || orientation === "both")
  const showHorizontal = !hideScrollbars && (orientation === "horizontal" || orientation === "both")

  return (
    <BaseScrollArea.Root
      data-slot="scroll-area"
      className={cn("relative size-full min-h-0 overflow-hidden rounded-[inherit]", className)}
      {...props}
    >
      <BaseScrollArea.Viewport
        ref={viewportRef}
        data-slot="scroll-area-viewport"
        className={cn(
          "h-full max-h-[inherit] overflow-auto overscroll-contain rounded-[inherit] outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent",
          hideNativeScrollbarClass,
          chainVerticalScroll && "overscroll-y-auto",
          scrollFade &&
            cn(
              scrollFadeClass,
              scrollFadePadding === false ? "has-focus-visible:mask-none" : "scroll-p-(--fade-size)",
            ),
          viewportClassName,
        )}
      >
        <BaseScrollArea.Content
          data-slot="scroll-area-content"
          className={cn("grid min-h-full grid-cols-[minmax(0,1fr)]", contentClassName)}
        >
          {children}
        </BaseScrollArea.Content>
      </BaseScrollArea.Viewport>
      {showVertical && <ScrollBar orientation="vertical" className={verticalScrollbarClassName} />}
      {showHorizontal && <ScrollBar orientation="horizontal" className={horizontalScrollbarClassName} />}
      {showVertical && showHorizontal && <BaseScrollArea.Corner data-slot="scroll-area-corner" />}
    </BaseScrollArea.Root>
  )
}

function ScrollBar({
  orientation,
  className,
}: {
  orientation: "vertical" | "horizontal"
  className?: string
}) {
  return (
    <BaseScrollArea.Scrollbar
      orientation={orientation}
      data-slot="scroll-area-scrollbar"
      className={cn(
        "z-10 flex select-none touch-none opacity-0 transition-opacity duration-snap ease-out data-hovering:opacity-100 data-scrolling:opacity-100",
        orientation === "vertical"
          ? "my-1 w-(--scrollbar-size) px-0.5"
          : "mx-1 h-(--scrollbar-size) py-0.5",
        className,
      )}
    >
      <BaseScrollArea.Thumb
        data-slot="scroll-area-thumb"
        className={cn(
          "rounded-full bg-[var(--cds-scrollbar-thumb)] transition-colors duration-fast hover:bg-[var(--cds-scrollbar-thumb-hover)] active:bg-[var(--cds-scrollbar-thumb-active)]",
          orientation === "vertical" ? "w-full" : "h-full",
        )}
      />
    </BaseScrollArea.Scrollbar>
  )
}
