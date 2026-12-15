import type { FlowDirection, FlowEdge, FlowNode } from "@kiko/protocol/flowchart"
import { measureEdgeLabel } from "./measure"
import type { Point, PortSide, ShapeGeometry } from "./shapes"

export interface PositionedNodeBox {
  readonly node: FlowNode
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly cx: number
  readonly cy: number
  readonly geometry: ShapeGeometry
}

export interface RoutedEdge {
  readonly edge: FlowEdge
  readonly points: readonly Point[]
  readonly path: string
  readonly isBackEdge: boolean
  readonly sourceSide: PortSide
  readonly targetSide: PortSide
  readonly labelPosition?: Point
  readonly labelSize?: { readonly width: number; readonly height: number }
}

const CORNER_RADIUS = 8
const PORT_GAP = 2
const CHANNEL_STEP = 22
const CHANNEL_CLEARANCE = 28

/** Converts an orthogonal polyline into a crisp SVG path with quadratic rounded elbows. */
function buildRoundedOrthogonalPath(points: readonly Point[], radius = CORNER_RADIUS): string {
  if (points.length === 0) return ""
  const clean: Point[] = [points[0]!]
  for (let i = 1; i < points.length; i++) {
    const prev = clean[clean.length - 1]!
    const cur = points[i]!
    if (Math.hypot(cur.x - prev.x, cur.y - prev.y) > 0.5) {
      clean.push(cur)
    }
  }
  // Drop redundant collinear midpoints
  const simplified: Point[] = []
  for (let i = 0; i < clean.length; i++) {
    const p = clean[i]!
    if (simplified.length >= 2) {
      const a = simplified[simplified.length - 2]!
      const b = simplified[simplified.length - 1]!
      const cross = (b.x - a.x) * (p.y - b.y) - (b.y - a.y) * (p.x - b.x)
      if (Math.abs(cross) < 0.25) {
        simplified[simplified.length - 1] = p
        continue
      }
    }
    simplified.push(p)
  }

  if (simplified.length === 1) return `M ${simplified[0]!.x.toFixed(1)} ${simplified[0]!.y.toFixed(1)}`
  if (simplified.length === 2) {
    return `M ${simplified[0]!.x.toFixed(1)} ${simplified[0]!.y.toFixed(1)} L ${simplified[1]!.x.toFixed(1)} ${simplified[1]!.y.toFixed(1)}`
  }

  let d = `M ${simplified[0]!.x.toFixed(1)} ${simplified[0]!.y.toFixed(1)}`
  for (let i = 1; i < simplified.length - 1; i++) {
    const prev = simplified[i - 1]!
    const curr = simplified[i]!
    const next = simplified[i + 1]!

    const dx1 = curr.x - prev.x
    const dy1 = curr.y - prev.y
    const len1 = Math.hypot(dx1, dy1)

    const dx2 = next.x - curr.x
    const dy2 = next.y - curr.y
    const len2 = Math.hypot(dx2, dy2)

    const r = Math.min(radius, len1 / 2, len2 / 2)
    if (r < 0.75) {
      d += ` L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`
      continue
    }

    const startX = curr.x - (dx1 / len1) * r
    const startY = curr.y - (dy1 / len1) * r
    const endX = curr.x + (dx2 / len2) * r
    const endY = curr.y + (dy2 / len2) * r

    d += ` L ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`
  }
  const last = simplified[simplified.length - 1]!
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`
  return d
}

function portPoint(box: PositionedNodeBox, side: PortSide, gap = PORT_GAP): Point {
  const local = box.geometry.ports[side]
  const x = box.x + local.x
  const y = box.y + local.y
  switch (side) {
    case "top":
      return { x, y: y - gap }
    case "bottom":
      return { x, y: y + gap }
    case "left":
      return { x: x - gap, y }
    case "right":
      return { x: x + gap, y }
  }
}

function isHorizontalDir(dir: FlowDirection): boolean {
  return dir === "LR" || dir === "RL"
}

function isBackEdgeFor(src: PositionedNodeBox, dst: PositionedNodeBox, dir: FlowDirection, explicitLoop?: string): boolean {
  if (src.node.id === dst.node.id) return true
  if (explicitLoop && explicitLoop !== "auto") return true
  switch (dir) {
    case "TB":
      return dst.cy < src.cy - 8
    case "BT":
      return dst.cy > src.cy + 8
    case "LR":
      return dst.cx < src.cx - 8
    case "RL":
      return dst.cx > src.cx + 8
  }
}

function boxesInYBand(nodes: readonly PositionedNodeBox[], yMin: number, yMax: number, excludeIds: ReadonlySet<string>): PositionedNodeBox[] {
  return nodes.filter((b) => !excludeIds.has(b.node.id) && b.y + b.height >= yMin - 12 && b.y <= yMax + 12)
}

function boxesInXBand(nodes: readonly PositionedNodeBox[], xMin: number, xMax: number, excludeIds: ReadonlySet<string>): PositionedNodeBox[] {
  return nodes.filter((b) => !excludeIds.has(b.node.id) && b.x + b.width >= xMin - 12 && b.x <= xMax + 12)
}

/** Finds a clean point along the routed polyline for an edge label pill. */
function computeLabelPosition(points: readonly Point[], isBackEdge: boolean, isFromDecision: boolean): Point | undefined {
  if (points.length < 2) return undefined
  if (points.length === 2) {
    return {
      x: (points[0]!.x + points[1]!.x) / 2,
      y: (points[0]!.y + points[1]!.y) / 2,
    }
  }

  // For decision forward branches, place the label cleanly on the first clear segment near the branch exit
  if (isFromDecision && !isBackEdge) {
    const p0 = points[0]!
    const p1 = points[1]!
    const firstLen = Math.hypot(p1.x - p0.x, p1.y - p0.y)
    if (firstLen >= 34) {
      return {
        x: p0.x + (p1.x - p0.x) * 0.5,
        y: p0.y + (p1.y - p0.y) * 0.5,
      }
    }
  }

  // Pick the longest straight segment (for back-edges, prefer the main vertical/horizontal return channel)
  let bestIdx = 0
  let bestLen = -1
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!
    const b = points[i + 1]!
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    const bias = isBackEdge && i > 0 && i < points.length - 2 ? 1.25 : 1
    if (len * bias > bestLen) {
      bestLen = len * bias
      bestIdx = i
    }
  }
  const a = points[bestIdx]!
  const b = points[bestIdx + 1]!
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  }
}

function hasHorizontalObstacle(
  nodes: readonly PositionedNodeBox[],
  y: number,
  x1: number,
  x2: number,
  excludeIds: ReadonlySet<string>,
): boolean {
  const lo = Math.min(x1, x2)
  const hi = Math.max(x1, x2)
  return nodes.some(
    (b) =>
      !excludeIds.has(b.node.id) &&
      b.y - 6 <= y &&
      b.y + b.height + 6 >= y &&
      b.x + b.width > lo + 2 &&
      b.x < hi - 2,
  )
}

function hasVerticalObstacle(
  nodes: readonly PositionedNodeBox[],
  x: number,
  y1: number,
  y2: number,
  excludeIds: ReadonlySet<string>,
): boolean {
  const lo = Math.min(y1, y2)
  const hi = Math.max(y1, y2)
  return nodes.some(
    (b) =>
      !excludeIds.has(b.node.id) &&
      b.x - 6 <= x &&
      b.x + b.width + 6 >= x &&
      b.y + b.height > lo + 2 &&
      b.y < hi - 2,
  )
}

/**
 * Routes every edge in the graph with crisp Manhattan orthogonal paths, exact shape port attachment,
 * dedicated non-overlapping outer back-edge loop channels, and clean label coordinates.
 */
export function routeOrthogonalEdges(
  edges: readonly FlowEdge[],
  nodes: readonly PositionedNodeBox[],
  direction: FlowDirection,
): readonly RoutedEdge[] {
  const byId = new Map(nodes.map((n) => [n.node.id, n]))
  const horizontal = isHorizontalDir(direction)

  // Track occupied outer channels so multiple feedback loops never collide.
  let leftChannelCount = 0
  let rightChannelCount = 0
  let topChannelCount = 0
  let bottomChannelCount = 0

  // Count parallel edges sharing the same (from, to) pair so forward branches get distinct lanes and labels.
  const pairTotals = new Map<string, number>()
  for (const edge of edges) {
    const key = `${edge.from}\u0000${edge.to}`
    pairTotals.set(key, (pairTotals.get(key) ?? 0) + 1)
  }
  const pairSeen = new Map<string, number>()

  const routed: RoutedEdge[] = []

  for (const edge of edges) {
    const src = byId.get(edge.from)
    const dst = byId.get(edge.to)
    if (!src || !dst) continue

    const pairKey = `${edge.from}\u0000${edge.to}`
    const pairTotal = pairTotals.get(pairKey) ?? 1
    const pairIndex = pairSeen.get(pairKey) ?? 0
    pairSeen.set(pairKey, pairIndex + 1)
    const parallelOffset = pairTotal > 1 ? (pairIndex - (pairTotal - 1) / 2) * 32 : 0

    const isBack = isBackEdgeFor(src, dst, direction, edge.loop)
    let sourceSide: PortSide
    let targetSide: PortSide
    let points: Point[]

    // 1. Self-loop
    if (src.node.id === dst.node.id) {
      sourceSide = "right"
      targetSide = "top"
      const pStart = portPoint(src, "right", 1)
      const pEnd = portPoint(src, "top", 2)
      const loopX = src.x + src.width + 26
      const loopY = src.y - 22
      points = [
        pStart,
        { x: loopX, y: pStart.y },
        { x: loopX, y: loopY },
        { x: pEnd.x, y: loopY },
        pEnd,
      ]
    } else if (isBack) {
      // 2. Back-edge / feedback loop routed along a dedicated clear outer lane (never crossing through boxes)
      const exclude = new Set([src.node.id, dst.node.id])
      if (!horizontal) {
        const yMin = Math.min(src.y, dst.y)
        const yMax = Math.max(src.y + src.height, dst.y + dst.height)
        const spanned = boxesInYBand(nodes, yMin, yMax, exclude)
        const minX = Math.min(src.x, dst.x, ...spanned.map((b) => b.x))
        const maxX = Math.max(src.x + src.width, dst.x + dst.width, ...spanned.map((b) => b.x + b.width))

        const rightLaneX = maxX + CHANNEL_CLEARANCE + rightChannelCount * CHANNEL_STEP
        const leftLaneX = minX - CHANNEL_CLEARANCE - leftChannelCount * CHANNEL_STEP

        const rightBlocked =
          hasHorizontalObstacle(nodes, src.cy, src.x + src.width, rightLaneX, exclude) ||
          hasHorizontalObstacle(nodes, dst.cy, dst.x + dst.width, rightLaneX, exclude)
        const leftBlocked =
          hasHorizontalObstacle(nodes, src.cy, src.x, leftLaneX, exclude) ||
          hasHorizontalObstacle(nodes, dst.cy, dst.x, leftLaneX, exclude)

        // Pick obstacle-free side first; fall back to explicit loop hint or geometric natural side.
        let side: "left" | "right"
        if (rightBlocked && !leftBlocked) {
          side = "left"
        } else if (leftBlocked && !rightBlocked) {
          side = "right"
        } else if (edge.loop === "left" || edge.loop === "right") {
          side = edge.loop
        } else if (src.cx > dst.cx + 24) {
          side = "right"
        } else if (src.cx < dst.cx - 24) {
          side = "left"
        } else {
          side = leftChannelCount <= rightChannelCount ? "left" : "right"
        }

        if (side === "right") {
          const srcRightOfDst = src.x > dst.x + dst.width + 18
          const clearUp =
            srcRightOfDst &&
            !hasVerticalObstacle(nodes, src.cx, dst.cy, src.y, exclude) &&
            !hasHorizontalObstacle(nodes, dst.cy, dst.x + dst.width, src.cx, exclude)
          if (clearUp) {
            sourceSide = "top"
            targetSide = "right"
            const pStart = portPoint(src, "top", 1)
            const pEnd = portPoint(dst, "right", 3)
            points = [pStart, { x: pStart.x, y: pEnd.y }, pEnd]
          } else {
            sourceSide = "right"
            targetSide = "right"
            const laneX = rightLaneX
            rightChannelCount++
            const pStart = portPoint(src, "right", 1)
            const pEnd = portPoint(dst, "right", 3)
            points = [pStart, { x: laneX, y: pStart.y }, { x: laneX, y: pEnd.y }, pEnd]
          }
        } else {
          const srcLeftOfDst = src.x + src.width < dst.x - 18
          const clearUp =
            srcLeftOfDst &&
            !hasVerticalObstacle(nodes, src.cx, dst.cy, src.y, exclude) &&
            !hasHorizontalObstacle(nodes, dst.cy, src.cx, dst.x, exclude)
          if (clearUp) {
            sourceSide = "top"
            targetSide = "left"
            const pStart = portPoint(src, "top", 1)
            const pEnd = portPoint(dst, "left", 3)
            points = [pStart, { x: pStart.x, y: pEnd.y }, pEnd]
          } else {
            sourceSide = "left"
            targetSide = "left"
            const laneX = leftLaneX
            leftChannelCount++
            const pStart = portPoint(src, "left", 1)
            const pEnd = portPoint(dst, "left", 3)
            points = [pStart, { x: laneX, y: pStart.y }, { x: laneX, y: pEnd.y }, pEnd]
          }
        }
      } else {
        // Horizontal flow (LR / RL) back-edge routes above or below the spanned nodes
        const xMin = Math.min(src.x, dst.x)
        const xMax = Math.max(src.x + src.width, dst.x + dst.width)
        const spanned = boxesInXBand(nodes, xMin, xMax, exclude)
        const minY = Math.min(src.y, dst.y, ...spanned.map((b) => b.y))
        const maxY = Math.max(src.y + src.height, dst.y + dst.height, ...spanned.map((b) => b.y + b.height))

        const topLaneY = minY - CHANNEL_CLEARANCE - topChannelCount * CHANNEL_STEP
        const bottomLaneY = maxY + CHANNEL_CLEARANCE + bottomChannelCount * CHANNEL_STEP
        const topBlocked =
          hasVerticalObstacle(nodes, src.cx, topLaneY, src.y, exclude) ||
          hasVerticalObstacle(nodes, dst.cx, topLaneY, dst.y, exclude)
        const bottomBlocked =
          hasVerticalObstacle(nodes, src.cx, src.y + src.height, bottomLaneY, exclude) ||
          hasVerticalObstacle(nodes, dst.cx, dst.y + dst.height, bottomLaneY, exclude)

        let side: "top" | "bottom"
        if (topBlocked && !bottomBlocked) {
          side = "bottom"
        } else if (bottomBlocked && !topBlocked) {
          side = "top"
        } else if (edge.loop === "top" || edge.loop === "bottom") {
          side = edge.loop
        } else {
          side = topChannelCount <= bottomChannelCount ? "top" : "bottom"
        }

        if (side === "top") {
          sourceSide = "top"
          targetSide = "top"
          topChannelCount++
          const pStart = portPoint(src, "top", 1)
          const pEnd = portPoint(dst, "top", 3)
          points = [pStart, { x: pStart.x, y: topLaneY }, { x: pEnd.x, y: topLaneY }, pEnd]
        } else {
          sourceSide = "bottom"
          targetSide = "bottom"
          bottomChannelCount++
          const pStart = portPoint(src, "bottom", 1)
          const pEnd = portPoint(dst, "bottom", 3)
          points = [pStart, { x: pStart.x, y: bottomLaneY }, { x: pEnd.x, y: bottomLaneY }, pEnd]
        }
      }
    } else if (!horizontal) {
      // 3. Forward vertical edge (TB / BT)
      const forwardDown = direction === "TB"
      const sameRow = Math.abs(src.cy - dst.cy) < Math.max(src.height, dst.height) * 0.45

      if (sameRow) {
        const goRight = dst.cx >= src.cx
        sourceSide = goRight ? "right" : "left"
        targetSide = goRight ? "left" : "right"
        const pStart = portPoint(src, sourceSide, 1)
        const pEnd = portPoint(dst, targetSide, 3)
        if (Math.abs(pStart.y - pEnd.y) <= 2) {
          points = [pStart, pEnd]
        } else {
          const midX = (pStart.x + pEnd.x) / 2
          points = [pStart, { x: midX, y: pStart.y }, { x: midX, y: pEnd.y }, pEnd]
        }
      } else if (src.node.shape === "decision" && Math.abs(dst.cx - src.cx) > src.width * 0.55) {
        // Decision side branch exits cleanly from left/right diamond vertex into top/bottom of target
        const goRight = dst.cx > src.cx
        sourceSide = goRight ? "right" : "left"
        targetSide = forwardDown ? "top" : "bottom"
        const pStart = portPoint(src, sourceSide, 1)
        const pEnd = portPoint(dst, targetSide, 3)
        points = [pStart, { x: pEnd.x, y: pStart.y }, pEnd]
      } else {
        sourceSide = forwardDown ? "bottom" : "top"
        targetSide = forwardDown ? "top" : "bottom"
        const pStart = portPoint(src, sourceSide, 1)
        const pEnd = portPoint(dst, targetSide, 3)
        if (Math.abs(pStart.x - pEnd.x) <= 2) {
          points = [pStart, pEnd]
        } else {
          // Place elbow smoothly in the vertical gutter between source and target
          const midY = (pStart.y + pEnd.y) / 2
          points = [pStart, { x: pStart.x, y: midY }, { x: pEnd.x, y: midY }, pEnd]
        }
      }
    } else {
      // 4. Forward horizontal edge (LR / RL)
      const forwardRight = direction === "LR"
      const sameCol = Math.abs(src.cx - dst.cx) < Math.max(src.width, dst.width) * 0.45

      if (sameCol) {
        const goDown = dst.cy >= src.cy
        sourceSide = goDown ? "bottom" : "top"
        targetSide = goDown ? "top" : "bottom"
        const pStart = portPoint(src, sourceSide, 1)
        const pEnd = portPoint(dst, targetSide, 3)
        if (Math.abs(pStart.x - pEnd.x) <= 2) {
          points = [pStart, pEnd]
        } else {
          const midY = (pStart.y + pEnd.y) / 2
          points = [pStart, { x: pStart.x, y: midY }, { x: pEnd.x, y: midY }, pEnd]
        }
      } else if (src.node.shape === "decision" && Math.abs(dst.cy - src.cy) > src.height * 0.55) {
        const goDown = dst.cy > src.cy
        sourceSide = goDown ? "bottom" : "top"
        targetSide = forwardRight ? "left" : "right"
        const pStart = portPoint(src, sourceSide, 1)
        const pEnd = portPoint(dst, targetSide, 3)
        points = [pStart, { x: pStart.x, y: pEnd.y }, pEnd]
      } else {
        sourceSide = forwardRight ? "right" : "left"
        targetSide = forwardRight ? "left" : "right"
        const pStart = portPoint(src, sourceSide, 1)
        const pEnd = portPoint(dst, targetSide, 3)
        if (Math.abs(pStart.y - pEnd.y) <= 2) {
          points = [pStart, pEnd]
        } else {
          const midX = (pStart.x + pEnd.x) / 2
          points = [pStart, { x: midX, y: pStart.y }, { x: midX, y: pEnd.y }, pEnd]
        }
      }
    }

    if (!isBack && src.node.id !== dst.node.id && parallelOffset !== 0) {
      if (!horizontal) {
        const clampedSrcX = Math.max(src.x + 12, Math.min(src.x + src.width - 12, src.cx + parallelOffset * 0.5))
        const clampedDstX = Math.max(dst.x + 12, Math.min(dst.x + dst.width - 12, dst.cx + parallelOffset * 0.5))
        const start = { x: clampedSrcX, y: points[0]!.y }
        const end = { x: clampedDstX, y: points[points.length - 1]!.y }
        if (Math.abs(start.x - end.x) <= 2) {
          const laneX = start.x + parallelOffset
          const midY = (start.y + end.y) / 2
          const stepY = Math.min(18, Math.abs(end.y - start.y) * 0.25) * Math.sign(end.y - start.y || 1)
          points = [
            start,
            { x: start.x, y: start.y + stepY },
            { x: laneX, y: start.y + stepY },
            { x: laneX, y: end.y - stepY },
            { x: end.x, y: end.y - stepY },
            end,
          ]
          void midY
        } else {
          const midY = (start.y + end.y) / 2 + parallelOffset * 0.35
          points = [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end]
        }
      } else {
        const clampedSrcY = Math.max(src.y + 10, Math.min(src.y + src.height - 10, src.cy + parallelOffset * 0.5))
        const clampedDstY = Math.max(dst.y + 10, Math.min(dst.y + dst.height - 10, dst.cy + parallelOffset * 0.5))
        const start = { x: points[0]!.x, y: clampedSrcY }
        const end = { x: points[points.length - 1]!.x, y: clampedDstY }
        if (Math.abs(start.y - end.y) <= 2) {
          const laneY = start.y + parallelOffset
          const stepX = Math.min(18, Math.abs(end.x - start.x) * 0.25) * Math.sign(end.x - start.x || 1)
          points = [
            start,
            { x: start.x + stepX, y: start.y },
            { x: start.x + stepX, y: laneY },
            { x: end.x - stepX, y: laneY },
            { x: end.x - stepX, y: end.y },
            end,
          ]
        } else {
          const midX = (start.x + end.x) / 2 + parallelOffset * 0.35
          points = [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end]
        }
      }
    }

    const path = buildRoundedOrthogonalPath(points)
    const labelSize = edge.label ? measureEdgeLabel(edge.label) : undefined
    const labelPosition = edge.label
      ? computeLabelPosition(points, isBack, src.node.shape === "decision")
      : undefined

    routed.push({
      edge,
      points,
      path,
      isBackEdge: isBack,
      sourceSide,
      targetSide,
      ...(labelPosition ? { labelPosition } : {}),
      ...(labelSize ? { labelSize } : {}),
    })
  }

  return routed
}
