export type ContextMenuSource = "pointer" | "keyboard"

export interface ContextMenuItem<T extends string = string> {
  readonly id: T
  readonly label: string
  readonly detail?: string
  readonly icon?: string
  readonly iconImage?: string
  readonly disabled?: boolean
  readonly destructive?: boolean
  readonly separatorBefore?: boolean
  readonly header?: boolean
  readonly checked?: boolean
  readonly children?: readonly ContextMenuItem<T>[]
}

type SafePolygonSide = "top" | "bottom" | "left" | "right"

interface SafePolygonRect {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

interface SafePolygonPoint {
  readonly x: number
  readonly y: number
}

interface SafePolygonLeaveEvent {
  readonly type: string
  readonly clientX: number
  readonly clientY: number
  readonly target: EventTarget | null
  readonly relatedTarget: EventTarget | null
}

type SafePolygonRegion = "trough" | "polygon" | "outside"

const CURSOR_SPEED_THRESHOLD = 0.1
const CURSOR_SPEED_THRESHOLD_SQUARED = CURSOR_SPEED_THRESHOLD * CURSOR_SPEED_THRESHOLD
const POLYGON_BUFFER = 0.5
const IDLE_CLOSE_MS = 40

function hasIntersectingEdge(
  pointX: number,
  pointY: number,
  xi: number,
  yi: number,
  xj: number,
  yj: number,
) {
  return yi >= pointY !== yj >= pointY && pointX <= ((xj - xi) * (pointY - yi)) / (yj - yi) + xi
}

function isPointInQuadrilateral(
  pointX: number,
  pointY: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  x4: number,
  y4: number,
) {
  let inside = false
  if (hasIntersectingEdge(pointX, pointY, x1, y1, x2, y2)) inside = !inside
  if (hasIntersectingEdge(pointX, pointY, x2, y2, x3, y3)) inside = !inside
  if (hasIntersectingEdge(pointX, pointY, x3, y3, x4, y4)) inside = !inside
  if (hasIntersectingEdge(pointX, pointY, x4, y4, x1, y1)) inside = !inside
  return inside
}

function isInsideAxisAlignedRect(
  pointX: number,
  pointY: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
) {
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  const minY = Math.min(y1, y2)
  const maxY = Math.max(y1, y2)
  return pointX >= minX && pointX <= maxX && pointY >= minY && pointY <= maxY
}

function containsTarget(container: HTMLElement, target: EventTarget | null) {
  return target instanceof Node && container.contains(target)
}

function isPointInSafePolygon(input: {
  readonly point: SafePolygonPoint
  readonly origin: SafePolygonPoint
  readonly refRect: SafePolygonRect
  readonly floatingRect: SafePolygonRect
  readonly side: SafePolygonSide
}): SafePolygonRegion {
  const { point, origin, refRect, floatingRect: rect, side } = input
  const { x, y } = origin
  const { x: clientX, y: clientY } = point

  if (
    (side === "top" && y >= refRect.bottom - 1) ||
    (side === "bottom" && y <= refRect.top + 1) ||
    (side === "left" && x >= refRect.right - 1) ||
    (side === "right" && x <= refRect.left + 1)
  ) {
    return "outside"
  }

  const cursorLeaveFromRight = x > rect.right - rect.width / 2
  const cursorLeaveFromBottom = y > rect.bottom - rect.height / 2
  const isFloatingWider = rect.width > refRect.width
  const isFloatingTaller = rect.height > refRect.height
  const left = (isFloatingWider ? refRect : rect).left
  const right = (isFloatingWider ? refRect : rect).right
  const top = (isFloatingTaller ? refRect : rect).top
  const bottom = (isFloatingTaller ? refRect : rect).bottom

  let insideTrough = false
  switch (side) {
    case "top":
      insideTrough = isInsideAxisAlignedRect(clientX, clientY, left, refRect.top + 1, right, rect.bottom - 1)
      break
    case "bottom":
      insideTrough = isInsideAxisAlignedRect(clientX, clientY, left, rect.top + 1, right, refRect.bottom - 1)
      break
    case "left":
      insideTrough = isInsideAxisAlignedRect(clientX, clientY, rect.right - 1, bottom, refRect.left + 1, top)
      break
    case "right":
      insideTrough = isInsideAxisAlignedRect(clientX, clientY, refRect.right - 1, bottom, rect.left + 1, top)
      break
  }
  if (insideTrough) return "trough"

  let insidePolygon = false
  switch (side) {
    case "top": {
      const cursorXOffset = isFloatingWider ? POLYGON_BUFFER / 2 : POLYGON_BUFFER * 4
      const cursorPointOneX = isFloatingWider ? x + cursorXOffset : cursorLeaveFromRight ? x + cursorXOffset : x - cursorXOffset
      const cursorPointTwoX = isFloatingWider ? x - cursorXOffset : cursorLeaveFromRight ? x + cursorXOffset : x - cursorXOffset
      const cursorPointY = y + POLYGON_BUFFER + 1
      const commonYLeft = cursorLeaveFromRight || isFloatingWider ? rect.bottom - POLYGON_BUFFER : rect.top
      const commonYRight = cursorLeaveFromRight ? (isFloatingWider ? rect.bottom - POLYGON_BUFFER : rect.top) : rect.bottom - POLYGON_BUFFER
      insidePolygon = isPointInQuadrilateral(clientX, clientY, cursorPointOneX, cursorPointY, cursorPointTwoX, cursorPointY, rect.left, commonYLeft, rect.right, commonYRight)
      break
    }
    case "bottom": {
      const cursorXOffset = isFloatingWider ? POLYGON_BUFFER / 2 : POLYGON_BUFFER * 4
      const cursorPointOneX = isFloatingWider ? x + cursorXOffset : cursorLeaveFromRight ? x + cursorXOffset : x - cursorXOffset
      const cursorPointTwoX = isFloatingWider ? x - cursorXOffset : cursorLeaveFromRight ? x + cursorXOffset : x - cursorXOffset
      const cursorPointY = y - POLYGON_BUFFER
      const commonYLeft = cursorLeaveFromRight || isFloatingWider ? rect.top + POLYGON_BUFFER : rect.bottom
      const commonYRight = cursorLeaveFromRight ? (isFloatingWider ? rect.top + POLYGON_BUFFER : rect.bottom) : rect.top + POLYGON_BUFFER
      insidePolygon = isPointInQuadrilateral(clientX, clientY, cursorPointOneX, cursorPointY, cursorPointTwoX, cursorPointY, rect.left, commonYLeft, rect.right, commonYRight)
      break
    }
    case "left": {
      const cursorYOffset = isFloatingTaller ? POLYGON_BUFFER / 2 : POLYGON_BUFFER * 4
      const cursorPointOneY = isFloatingTaller ? y + cursorYOffset : cursorLeaveFromBottom ? y + cursorYOffset : y - cursorYOffset
      const cursorPointTwoY = isFloatingTaller ? y - cursorYOffset : cursorLeaveFromBottom ? y + cursorYOffset : y - cursorYOffset
      const cursorPointX = x + POLYGON_BUFFER + 1
      const commonXTop = cursorLeaveFromBottom || isFloatingTaller ? rect.right - POLYGON_BUFFER : rect.left
      const commonXBottom = cursorLeaveFromBottom ? (isFloatingTaller ? rect.right - POLYGON_BUFFER : rect.left) : rect.right - POLYGON_BUFFER
      insidePolygon = isPointInQuadrilateral(clientX, clientY, commonXTop, rect.top, commonXBottom, rect.bottom, cursorPointX, cursorPointOneY, cursorPointX, cursorPointTwoY)
      break
    }
    case "right": {
      const cursorYOffset = isFloatingTaller ? POLYGON_BUFFER / 2 : POLYGON_BUFFER * 4
      const cursorPointOneY = isFloatingTaller ? y + cursorYOffset : cursorLeaveFromBottom ? y + cursorYOffset : y - cursorYOffset
      const cursorPointTwoY = isFloatingTaller ? y - cursorYOffset : cursorLeaveFromBottom ? y + cursorYOffset : y - cursorYOffset
      const cursorPointX = x - POLYGON_BUFFER
      const commonXTop = cursorLeaveFromBottom || isFloatingTaller ? rect.left + POLYGON_BUFFER : rect.right
      const commonXBottom = cursorLeaveFromBottom ? (isFloatingTaller ? rect.left + POLYGON_BUFFER : rect.right) : rect.left + POLYGON_BUFFER
      insidePolygon = isPointInQuadrilateral(clientX, clientY, cursorPointX, cursorPointOneY, cursorPointX, cursorPointTwoY, commonXTop, rect.top, commonXBottom, rect.bottom)
      break
    }
  }

  return insidePolygon ? "polygon" : "outside"
}

function trackSafePolygon(options: {
  readonly reference: HTMLElement
  readonly floating: HTMLElement
  readonly side: SafePolygonSide
  readonly origin: SafePolygonPoint
  readonly leaveEvent: SafePolygonLeaveEvent
  readonly hasOpenChild?: () => boolean
  readonly onLand?: () => void
  readonly onClose: () => void
}) {
  const { reference, floating, side, origin, hasOpenChild, onLand, onClose } = options
  const doc = reference.ownerDocument
  const moveEventName = options.leaveEvent.type.startsWith("pointer") ? "pointermove" : "mousemove"
  let active = true
  let listenerAttached = false
  let lastX: number | null = null
  let lastY: number | null = null
  let lastCursorTime = performance.now()
  let timeoutId: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId)
      timeoutId = null
    }
  }

  const stop = () => {
    if (!active) return
    active = false
    clearTimer()
    if (listenerAttached) {
      doc.removeEventListener(moveEventName, onMove)
      listenerAttached = false
    }
  }

  const land = () => {
    if (!active) return
    stop()
    onLand?.()
  }

  const close = () => {
    if (!active) return
    stop()
    onClose()
  }

  const closeIfNoOpenChild = () => {
    if (!hasOpenChild?.()) close()
  }

  const isCursorMovingSlowly = (nextX: number, nextY: number) => {
    const currentTime = performance.now()
    const elapsedTime = currentTime - lastCursorTime
    if (lastX === null || lastY === null || elapsedTime === 0) {
      lastX = nextX
      lastY = nextY
      lastCursorTime = currentTime
      return false
    }
    const deltaX = nextX - lastX
    const deltaY = nextY - lastY
    const distanceSquared = deltaX * deltaX + deltaY * deltaY
    const thresholdSquared = elapsedTime * elapsedTime * CURSOR_SPEED_THRESHOLD_SQUARED
    lastX = nextX
    lastY = nextY
    lastCursorTime = currentTime
    return distanceSquared < thresholdSquared
  }

  const evaluate = (event: SafePolygonLeaveEvent) => {
    clearTimer()
    if (!active) return

    const isLeave = event.type === "mouseleave" || event.type === "pointerleave"
    if (!isLeave && (containsTarget(floating, event.target) || containsTarget(reference, event.target))) {
      land()
      return
    }
    if (isLeave && containsTarget(floating, event.relatedTarget)) {
      land()
      return
    }
    if (hasOpenChild?.()) return

    const refRect = reference.getBoundingClientRect()
    const floatingRect = floating.getBoundingClientRect()
    const region = isPointInSafePolygon({
      point: { x: event.clientX, y: event.clientY },
      origin,
      refRect,
      floatingRect,
      side,
    })
    if (region === "trough") return
    if (!isLeave && isCursorMovingSlowly(event.clientX, event.clientY)) {
      closeIfNoOpenChild()
      return
    }
    if (region === "outside") {
      closeIfNoOpenChild()
      return
    }
    timeoutId = setTimeout(closeIfNoOpenChild, IDLE_CLOSE_MS)
  }

  const onMove = (event: MouseEvent) => {
    evaluate({
      type: event.type,
      clientX: event.clientX,
      clientY: event.clientY,
      target: event.target,
      relatedTarget: event.relatedTarget,
    })
  }

  evaluate(options.leaveEvent)
  if (active) {
    doc.addEventListener(moveEventName, onMove)
    listenerAttached = true
  }

  return { active, stop }
}

const SVG_NS = "http://www.w3.org/2000/svg"

const ICON_PATHS: Record<string, ReadonlyArray<{ tag: string; attrs: Record<string, string> }>> = {
  check: [{ tag: "path", attrs: { d: "M20 6 9 17l-5-5" } }],
  "chevron-right": [{ tag: "path", attrs: { d: "m9 19 7-7-7-7" } }],
  copy: [
    { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
    { tag: "path", attrs: { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" } },
  ],
  download: [
    { tag: "path", attrs: { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" } },
    { tag: "polyline", attrs: { points: "7 10 12 15 17 10" } },
    { tag: "line", attrs: { x1: "12", x2: "12", y1: "15", y2: "3" } },
  ],
  eye: [
    { tag: "path", attrs: { d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" } },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
  ],
  "file-plus": [
    { tag: "path", attrs: { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" } },
    { tag: "path", attrs: { d: "M14 2v4a2 2 0 0 0 2 2h4" } },
    { tag: "path", attrs: { d: "M9 15h6" } },
    { tag: "path", attrs: { d: "M12 18v-6" } },
  ],
  "file-text": [
    { tag: "path", attrs: { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" } },
    { tag: "path", attrs: { d: "M14 2v4a2 2 0 0 0 2 2h4" } },
    { tag: "path", attrs: { d: "M10 9H8" } },
    { tag: "path", attrs: { d: "M16 13H8" } },
    { tag: "path", attrs: { d: "M16 17H8" } },
  ],
  folder: [
    {
      tag: "path",
      attrs: {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    },
  ],
  "folder-plus": [
    { tag: "path", attrs: { d: "M12 10v6" } },
    { tag: "path", attrs: { d: "M9 13h6" } },
    {
      tag: "path",
      attrs: {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    },
  ],
  "folder-tree": [
    {
      tag: "path",
      attrs: {
        d: "M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
      },
    },
    { tag: "path", attrs: { d: "M3 5a2 2 0 0 0 2 2h3" } },
    { tag: "path", attrs: { d: "M3 3v13a2 2 0 0 0 2 2h3" } },
  ],
  "message-square-plus": [
    {
      tag: "path",
      attrs: {
        d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
      },
    },
    { tag: "path", attrs: { d: "M12 8v6" } },
    { tag: "path", attrs: { d: "M9 11h6" } },
  ],
  pencil: [
    {
      tag: "path",
      attrs: {
        d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
      },
    },
    { tag: "path", attrs: { d: "m15 5 4 4" } },
  ],
  pin: [
    { tag: "path", attrs: { d: "M12 17v5" } },
    {
      tag: "path",
      attrs: {
        d: "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
      },
    },
  ],
  "pin-off": [
    { tag: "path", attrs: { d: "M12 17v5" } },
    { tag: "path", attrs: { d: "M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" } },
    { tag: "path", attrs: { d: "m2 2 20 20" } },
    {
      tag: "path",
      attrs: {
        d: "M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11",
      },
    },
  ],
  "refresh-cw": [
    { tag: "path", attrs: { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" } },
    { tag: "path", attrs: { d: "M21 3v5h-5" } },
    { tag: "path", attrs: { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" } },
    { tag: "path", attrs: { d: "M8 16H3v5" } },
  ],
  trash: [
    { tag: "path", attrs: { d: "M3 6h18" } },
    { tag: "path", attrs: { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" } },
    { tag: "path", attrs: { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" } },
    { tag: "line", attrs: { x1: "10", x2: "10", y1: "11", y2: "17" } },
    { tag: "line", attrs: { x1: "14", x2: "14", y1: "11", y2: "17" } },
  ],
  x: [
    { tag: "path", attrs: { d: "M18 6 6 18" } },
    { tag: "path", attrs: { d: "m6 6 12 12" } },
  ],
}

export function contextMenuSourceOf(event: {
  readonly pointerType?: string
  readonly button?: number
  readonly clientX?: number
  readonly clientY?: number
  readonly nativeEvent?: object
}): ContextMenuSource {
  const nativePointerType =
    event.nativeEvent &&
    "pointerType" in event.nativeEvent &&
    typeof (event.nativeEvent as { pointerType?: unknown }).pointerType === "string"
      ? (event.nativeEvent as { pointerType: string }).pointerType
      : undefined
  const pointerType = event.pointerType ?? nativePointerType
  if (pointerType === "mouse" || pointerType === "pen" || pointerType === "touch") {
    return "pointer"
  }
  if (event.button === 2 || (event.clientX ?? 0) !== 0 || (event.clientY ?? 0) !== 0) {
    return "pointer"
  }
  return "keyboard"
}

function createIconElement(name: string, tone: "neutral" | "destructive"): SVGSVGElement | null {
  const paths = ICON_PATHS[name]
  if (!paths || typeof document.createElementNS !== "function") {
    return null
  }
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("xmlns", SVG_NS)
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "2")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute(
    "class",
    tone === "destructive" ? "size-4 shrink-0 text-danger" : "size-4 shrink-0 text-secondary",
  )
  for (const node of paths) {
    const child = document.createElementNS(SVG_NS, node.tag)
    for (const [key, value] of Object.entries(node.attrs)) {
      child.setAttribute(key, value)
    }
    svg.appendChild(child)
  }
  return svg
}

function clampMenuPosition(menu: HTMLDivElement, preferredLeft: number, preferredTop: number) {
  const rect = menu.getBoundingClientRect()
  const left = Math.min(Math.max(4, preferredLeft), Math.max(4, window.innerWidth - rect.width - 4))
  const top = Math.min(Math.max(4, preferredTop), Math.max(4, window.innerHeight - rect.height - 4))
  menu.style.left = `${left}px`
  menu.style.top = `${top}px`
}

function isNodeWithinMenuStack(target: EventTarget | null, menuStack: readonly HTMLDivElement[]) {
  if (typeof Node !== "undefined" && target instanceof Node) {
    return menuStack.some((menu) => menu.contains(target))
  }
  if (!target || typeof target !== "object") {
    return false
  }
  let current: unknown = target
  while (current && typeof current === "object") {
    if (menuStack.includes(current as HTMLDivElement)) {
      return true
    }
    current = (current as { parent?: unknown }).parent
  }
  return false
}

function resolveSubmenuSide(trigger: HTMLElement, submenu: HTMLElement): SafePolygonSide {
  const triggerRect = trigger.getBoundingClientRect()
  const submenuRect = submenu.getBoundingClientRect()
  return submenuRect.left + submenuRect.width / 2 < triggerRect.left + triggerRect.width / 2
    ? "left"
    : "right"
}

interface SubmenuSafePolygon {
  readonly trigger: HTMLButtonElement
  pendingAction: (() => void) | null
  stop: () => void
}

let activeContextMenuDismiss: ((restoreFocus?: boolean) => void) | null = null

function dismissContextMenu(restoreFocus = true): void {
  activeContextMenuDismiss?.(restoreFocus)
  activeContextMenuDismiss = null
}

export function showContextMenu<T extends string>(
  items: readonly ContextMenuItem<T>[],
  position?: { readonly x: number; readonly y: number },
  source?: ContextMenuSource,
): Promise<T | null> {
  dismissContextMenu()
  if (typeof document === "undefined") {
    return Promise.resolve(null)
  }
  return new Promise<T | null>((resolve) => {
    let focusedElement = document.activeElement
    while (focusedElement?.shadowRoot?.activeElement) {
      focusedElement = focusedElement.shadowRoot.activeElement
    }
    const previouslyFocusedElement = focusedElement instanceof HTMLElement ? focusedElement : null
    const menuStack: HTMLDivElement[] = []
    const submenuTriggerStack: Array<HTMLButtonElement | undefined> = []
    const safePolygonByLevel: Array<SubmenuSafePolygon | undefined> = []
    let isDisposed = false
    let canDismissFromPointer = false

    const stopSafePolygonFromLevel = (minLevel: number) => {
      for (let index = minLevel; index < safePolygonByLevel.length; index += 1) {
        const guard = safePolygonByLevel[index]
        if (!guard) continue
        safePolygonByLevel[index] = undefined
        guard.stop()
      }
      safePolygonByLevel.length = Math.min(safePolygonByLevel.length, minLevel)
    }

    const dismiss = (restoreFocus = true) => cleanup(null, restoreFocus)

    const cleanup = (result: T | null, restoreFocus = true) => {
      if (isDisposed) return
      isDisposed = true
      stopSafePolygonFromLevel(0)
      if (activeContextMenuDismiss === dismiss) {
        activeContextMenuDismiss = null
      }
      document.removeEventListener("keydown", onKeyDown, true)
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("contextmenu", onContextMenu, true)
      document.removeEventListener("focusin", onFocusIn)
      window.removeEventListener("blur", onWindowBlur)
      const shouldRestoreFocus =
        restoreFocus && isNodeWithinMenuStack(document.activeElement, menuStack)
      for (const menu of menuStack) {
        menu.remove()
      }
      if (shouldRestoreFocus && previouslyFocusedElement?.isConnected) {
        previouslyFocusedElement.focus({ preventScroll: true })
      }
      resolve(result)
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return
      }
      const level = menuStack.findIndex((menu) =>
        isNodeWithinMenuStack(document.activeElement, [menu]),
      )
      if (level < 0) return
      const menu = menuStack[level]!
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button")].filter(
        (button) => !button.disabled,
      )
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      let target: HTMLButtonElement | undefined
      switch (event.key) {
        case "ArrowDown":
          target = buttons[(index + 1) % buttons.length]
          break
        case "ArrowUp":
          target =
            buttons[(index < 0 ? buttons.length - 1 : index - 1 + buttons.length) % buttons.length]
          break
        case "Home":
          target = buttons[0]
          break
        case "End":
          target = buttons.at(-1)
          break
        case "ArrowRight":
          if (buttons[index]?.getAttribute("aria-haspopup") !== "menu") return
          buttons[index]?.click()
          break
        case " ":
        case "Enter":
          canDismissFromPointer = true
          buttons[index]?.click()
          break
        case "ArrowLeft":
          if (level === 0) return
        // Fall through to cancel this submenu only.
        case "Escape": {
          const parent = submenuTriggerStack[level]
          if (parent) {
            parent.focus({ preventScroll: true })
            closeMenusFromLevel(level)
          } else {
            cleanup(null)
          }
          break
        }
        case "Tab":
          cleanup(null)
          return
        default:
          return
      }
      stopSafePolygonFromLevel(0)
      event.preventDefault()
      event.stopPropagation()
      if (target && target !== submenuTriggerStack[level + 1]) closeMenusFromLevel(level + 1)
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: "nearest" })
    }

    const onFocusIn = (event: FocusEvent) => {
      if (!isNodeWithinMenuStack(event.target, menuStack)) cleanup(null, false)
    }
    const onWindowBlur = () => cleanup(null, false)

    const onPointerDown = (event: PointerEvent) => {
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) return
      cleanup(null)
    }

    const onContextMenu = (event: MouseEvent) => {
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) return
      event.preventDefault()
      cleanup(null)
    }

    const closeMenusFromLevel = (level: number) => {
      stopSafePolygonFromLevel(Math.max(0, level - 1))
      if (
        level > 0 &&
        menuStack.length > level &&
        isNodeWithinMenuStack(document.activeElement, menuStack.slice(level))
      ) {
        menuStack[level - 1]?.focus({ preventScroll: true })
      }
      while (menuStack.length > level) {
        submenuTriggerStack.pop()?.setAttribute("aria-expanded", "false")
        menuStack.pop()?.remove()
      }
    }

    const openMenu = (
      entries: readonly ContextMenuItem<T>[],
      preferredLeft: number,
      preferredTop: number,
      level: number,
      parentTrigger?: HTMLButtonElement,
    ) => {
      closeMenusFromLevel(level)

      const menu = document.createElement("div")
      menu.className =
        "glass-menu fixed z-[10000] min-w-36 max-w-sm overflow-hidden rounded-lg bg-clip-padding text-primary outline-none"
      menu.style.cssText =
        "position:fixed;z-index:10000;min-width:9rem;max-width:24rem;overflow:hidden;border-radius:var(--cds-radius-lg,0.5rem);background-clip:padding-box;color:var(--cds-text-primary);outline:none;pointer-events:auto;"
      menu.style.left = `${preferredLeft}px`
      menu.style.top = `${preferredTop}px`
      menu.dataset.level = String(level)
      menu.dataset.contextMenu = "true"
      menu.setAttribute("role", "menu")
      menu.setAttribute("aria-label", parentTrigger?.textContent ?? "Context menu")
      menu.tabIndex = -1

      const inner = document.createElement("div")
      inner.className =
        "max-h-[calc(100vh-0.5rem)] min-w-0 max-w-sm overflow-y-auto overflow-x-hidden p-1"
      inner.style.cssText =
        "max-height:calc(100vh - 0.5rem);min-width:0;max-width:24rem;overflow-x:hidden;overflow-y:auto;padding:0.25rem;"

      for (const item of entries) {
        if (item.separatorBefore === true && inner.children.length > 0) {
          const separator = document.createElement("div")
          separator.className = "mx-2 my-1 h-px bg-[var(--cds-border-hairline)]"
          separator.style.cssText =
            "height:1px;margin:0.25rem 0.5rem;background:var(--cds-border-hairline);"
          separator.dataset.contextMenuSeparator = "true"
          separator.setAttribute("role", "separator")
          inner.appendChild(separator)
        }

        if (item.header === true) {
          const header = document.createElement("div")
          header.className = "px-2 py-1.5 font-medium text-secondary text-caption"
          header.textContent = item.label
          inner.appendChild(header)
          continue
        }

        const hasChildren = Array.isArray(item.children) && item.children.length > 0
        const isLeafDestructive =
          !hasChildren && (item.destructive === true || item.id === ("delete" as T))

        const button = document.createElement("button")
        button.type = "button"
        const isDisabled = item.disabled === true
        button.disabled = isDisabled
        button.tabIndex = -1
        button.setAttribute("role", "menuitem")
        button.setAttribute("aria-disabled", String(isDisabled))
        const rowBase =
          "flex w-full cursor-default select-none items-center gap-2 rounded px-2 py-1 text-left outline-none transition-colors min-h-7 text-body"
        button.className = isDisabled
          ? `${rowBase} pointer-events-none cursor-not-allowed text-secondary opacity-disabled`
          : isLeafDestructive
            ? `${rowBase} text-danger hover:bg-fill-danger/10`
            : `${rowBase} text-primary hover:bg-fill-ghost-hover`
        button.style.cssText =
          "display:flex;width:100%;min-height:1.75rem;align-items:center;gap:0.5rem;border:0;border-radius:var(--cds-radius-sm,0.25rem);background:transparent;padding:0.25rem 0.5rem;color:var(--cds-text-primary);font-family:var(--font-sans,system-ui,sans-serif);font-size:var(--text-footnote);line-height:var(--text-footnote--line-height);text-align:left;cursor:default;"
        if (isLeafDestructive) {
          button.style.color = "var(--cds-text-danger)"
        }
        if (isDisabled) {
          button.style.color = "var(--cds-text-secondary)"
          button.style.opacity = "0.5"
          button.style.pointerEvents = "none"
        }

        if (typeof item.checked === "boolean") {
          button.setAttribute("role", "menuitemradio")
          button.setAttribute("aria-checked", item.checked ? "true" : "false")
          const check = item.checked ? createIconElement("check", "neutral") : null
          if (check) {
            button.appendChild(check)
          } else {
            const spacer = document.createElement("span")
            spacer.className = "size-4 shrink-0"
            spacer.style.cssText = "display:inline-block;width:1rem;height:1rem;flex-shrink:0;"
            spacer.setAttribute("aria-hidden", "true")
            button.appendChild(spacer)
          }
        } else if (typeof item.iconImage === "string") {
          const image = document.createElement("img")
          image.src = item.iconImage
          image.alt = ""
          image.className = "size-4 shrink-0"
          button.appendChild(image)
        } else if (typeof item.icon === "string") {
          const icon = createIconElement(item.icon, isLeafDestructive ? "destructive" : "neutral")
          if (icon) {
            button.appendChild(icon)
          }
        }

        const label = document.createElement("span")
        label.className = "min-w-0 flex-1 truncate"
        label.textContent = item.label
        button.appendChild(label)

        if (item.detail) {
          button.setAttribute("aria-label", `${item.label}, ${item.detail}`)
          const detail = document.createElement("span")
          detail.className = "ms-auto shrink-0 ps-4 text-secondary text-caption"
          detail.style.cssText =
            "margin-inline-start:auto;flex-shrink:0;padding-inline-start:1rem;color:var(--cds-text-secondary);font-size:var(--text-caption);"
          detail.textContent = item.detail
          button.appendChild(detail)
        }

        if (hasChildren) {
          button.setAttribute("aria-haspopup", "menu")
          button.setAttribute("aria-expanded", "false")
          const chevron = createIconElement("chevron-right", "neutral")
          if (chevron) {
            chevron.setAttribute(
              "class",
              "-me-0.5 ms-auto size-4 shrink-0 text-secondary opacity-80",
            )
            chevron.setAttribute("aria-hidden", "true")
            chevron.dataset.contextMenuChevron = "true"
            button.appendChild(chevron)
          }
        }

        if (!isDisabled) {
          let isHovered = false
          let isFocused = false
          const updateHighlight = () => {
            const isHighlighted = isHovered || isFocused
            button.style.background = isHighlighted
              ? isLeafDestructive
                ? "color-mix(in srgb, var(--cds-text-danger) 12%, transparent)"
                : "var(--cds-fill-ghost-hover)"
              : "transparent"
            button.style.color = isLeafDestructive
              ? "var(--cds-text-danger)"
              : "var(--cds-text-primary)"
          }
          const openSubmenu = (focusFirstItem = false) => {
            if (submenuTriggerStack[level + 1] !== button || !menuStack[level + 1]) {
              const rect = button.getBoundingClientRect()
              openMenu(item.children!, rect.right + 4, rect.top, level + 1, button)
              button.setAttribute("aria-expanded", "true")
            }
            const childMenu = menuStack[level + 1]
            if (!childMenu) return
            if (focusFirstItem) {
              ;[...childMenu.querySelectorAll<HTMLButtonElement>("button")]
                .find((childButton) => !childButton.disabled)
                ?.focus()
            }
          }
          const activateHover = () => {
            button.focus({ preventScroll: true })
            isHovered = true
            updateHighlight()
            if (hasChildren) {
              openSubmenu()
            } else {
              closeMenusFromLevel(level + 1)
            }
          }
          button.addEventListener("mouseenter", () => {
            const guard = safePolygonByLevel[level]
            if (guard) {
              if (guard.trigger === button) {
                stopSafePolygonFromLevel(level)
                button.focus({ preventScroll: true })
                isHovered = true
                updateHighlight()
              } else {
                guard.pendingAction = activateHover
              }
              return
            }
            activateHover()
          })
          button.addEventListener("mouseleave", (event) => {
            isHovered = false
            updateHighlight()
            const activeGuard = safePolygonByLevel[level]
            if (activeGuard) {
              if (activeGuard.pendingAction === activateHover) {
                activeGuard.pendingAction = isNodeWithinMenuStack(event.relatedTarget, [menu])
                  ? () => closeMenusFromLevel(level + 1)
                  : null
              }
              return
            }
            if (hasChildren && submenuTriggerStack[level + 1] === button) {
              const submenu = menuStack[level + 1]
              if (!submenu || isNodeWithinMenuStack(event.relatedTarget, [submenu])) {
                return
              }
              const guard: SubmenuSafePolygon = {
                trigger: button,
                pendingAction: isNodeWithinMenuStack(event.relatedTarget, [menu])
                  ? () => closeMenusFromLevel(level + 1)
                  : null,
                stop: () => {},
              }
              safePolygonByLevel[level] = guard
              const tracker = trackSafePolygon({
                reference: button,
                floating: submenu,
                side: resolveSubmenuSide(button, submenu),
                origin: { x: event.clientX, y: event.clientY },
                leaveEvent: {
                  type: event.type,
                  clientX: event.clientX,
                  clientY: event.clientY,
                  target: event.target,
                  relatedTarget: event.relatedTarget,
                },
                hasOpenChild: () => menuStack.length > level + 2,
                onLand() {
                  if (safePolygonByLevel[level] === guard) {
                    safePolygonByLevel[level] = undefined
                  }
                },
                onClose() {
                  if (safePolygonByLevel[level] !== guard) return
                  safePolygonByLevel[level] = undefined
                  const nextAction = guard.pendingAction
                  if (nextAction) {
                    nextAction()
                  } else {
                    closeMenusFromLevel(level + 1)
                  }
                },
              })
              if (tracker.active) {
                guard.stop = tracker.stop
              } else if (safePolygonByLevel[level] === guard) {
                safePolygonByLevel[level] = undefined
              }
            }
          })
          button.addEventListener("focus", () => {
            isFocused = true
            updateHighlight()
          })
          button.addEventListener("blur", () => {
            isFocused = false
            updateHighlight()
          })

          if (hasChildren) {
            button.addEventListener("click", (event) => {
              event.preventDefault()
              stopSafePolygonFromLevel(level)
              openSubmenu(true)
            })
          } else {
            button.addEventListener("click", () => {
              stopSafePolygonFromLevel(level)
              if (canDismissFromPointer) cleanup(item.id)
            })
          }
        }

        inner.appendChild(button)
      }

      menu.appendChild(inner)

      menu.addEventListener("mouseenter", () => {
        if (level > 0) {
          stopSafePolygonFromLevel(level - 1)
        }
        const guard = safePolygonByLevel[level]
        if (guard) {
          guard.pendingAction = () => closeMenusFromLevel(level + 1)
          return
        }
        closeMenusFromLevel(level + 1)
      })
      const swallowThumbButton = (event: MouseEvent) => {
        if (event.button === 3 || event.button === 4) event.preventDefault()
      }
      menu.addEventListener("mousedown", swallowThumbButton)
      menu.addEventListener("mouseup", swallowThumbButton)

      document.body.appendChild(menu)
      menuStack[level] = menu
      submenuTriggerStack[level] = parentTrigger

      requestAnimationFrame(() => {
        if (!parentTrigger) {
          clampMenuPosition(menu, preferredLeft, preferredTop)
          return
        }
        menu.style.width = "max-content"
        menu.style.maxWidth = "min(24rem, calc(100vw - 0.5rem))"
        const { width } = menu.getBoundingClientRect()
        const roomLeft = parentTrigger.getBoundingClientRect().left - 4
        const roomRight = window.innerWidth - preferredLeft
        const flipLeft = width > roomRight && roomLeft > roomRight
        clampMenuPosition(menu, flipLeft ? roomLeft - width : preferredLeft, preferredTop)
      })
    }

    document.addEventListener("keydown", onKeyDown, true)
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("contextmenu", onContextMenu, true)
    openMenu(items, position?.x ?? 0, position?.y ?? 0, 0)
    activeContextMenuDismiss = dismiss
    const openedFromKeyboard =
      source === "keyboard" ||
      (previouslyFocusedElement?.matches(":focus-visible") &&
        !previouslyFocusedElement.matches('input, textarea, select, [contenteditable="true"]'))
    const firstAction = openedFromKeyboard
      ? menuStack[0]?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      : null
    ;(firstAction ?? menuStack[0])?.focus({ preventScroll: true })
    document.addEventListener("focusin", onFocusIn)
    window.addEventListener("blur", onWindowBlur)

    requestAnimationFrame(() => {
      canDismissFromPointer = true
    })
  })
}
