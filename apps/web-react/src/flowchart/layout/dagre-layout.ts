import dagre from "@dagrejs/dagre"
import type { FlowDirection, FlowDocument, FlowGroup, FlowNode } from "@kiko/protocol/flowchart"
import { measureNode, type MeasuredNode } from "./measure"
import { routeOrthogonalEdges, type PositionedNodeBox, type RoutedEdge } from "./orthogonal-router"
import { buildShapeGeometry, type ShapeGeometry } from "./shapes"

export interface LayoutNode {
  readonly node: FlowNode
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly cx: number
  readonly cy: number
  readonly measured: MeasuredNode
  readonly geometry: ShapeGeometry
}

export interface LayoutGroup {
  readonly group: FlowGroup
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface FlowLayoutResult {
  readonly direction: FlowDirection
  readonly width: number
  readonly height: number
  readonly nodes: readonly LayoutNode[]
  readonly edges: readonly RoutedEdge[]
  readonly groups: readonly LayoutGroup[]
}

const CANVAS_PAD = 24
const GROUP_PAD_X = 20
const GROUP_PAD_TOP = 36
const GROUP_PAD_BOTTOM = 18

export function computeFlowLayout(doc: FlowDocument, directionOverride?: FlowDirection): FlowLayoutResult {
  const direction = directionOverride ?? doc.direction
  if (doc.nodes.length === 0) {
    return { direction, width: 320, height: 96, nodes: [], edges: [], groups: [] }
  }

  const measuredById = new Map<string, MeasuredNode>()
  for (const node of doc.nodes) {
    measuredById.set(node.id, measureNode(node))
  }

  // Only include groups in Dagre compound layout when they actually contain at least one node
  // (important while streaming when a group header arrives before its first child).
  const activeGroupIds = new Set<string>()
  const groupById = new Map(doc.groups.map((g) => [g.id, g]))
  for (const node of doc.nodes) {
    let cur = node.groupId
    while (cur && groupById.has(cur)) {
      activeGroupIds.add(cur)
      cur = groupById.get(cur)!.parentId
    }
  }

  const hasGroups = activeGroupIds.size > 0
  const g = new dagre.graphlib.Graph({ compound: hasGroups, multigraph: true })
  const horizontal = direction === "LR" || direction === "RL"

  g.setGraph({
    rankdir: direction,
    ranksep: horizontal ? 66 : 52,
    nodesep: horizontal ? 38 : 48,
    edgesep: 24,
    marginx: CANVAS_PAD,
    marginy: CANVAS_PAD,
    ranker: "network-simplex",
  })
  g.setDefaultEdgeLabel(() => ({}))

  if (hasGroups) {
    for (const group of doc.groups) {
      if (!activeGroupIds.has(group.id)) continue
      g.setNode(`__group__:${group.id}`, {
        label: group.title,
        clusterLabelPos: "top",
        paddingLeft: GROUP_PAD_X,
        paddingRight: GROUP_PAD_X,
        paddingTop: GROUP_PAD_TOP,
        paddingBottom: GROUP_PAD_BOTTOM,
      })
    }
    for (const group of doc.groups) {
      if (!activeGroupIds.has(group.id)) continue
      if (group.parentId && activeGroupIds.has(group.parentId)) {
        g.setParent(`__group__:${group.id}`, `__group__:${group.parentId}`)
      }
    }
  }

  for (const node of doc.nodes) {
    const m = measuredById.get(node.id)!
    g.setNode(node.id, { width: m.width, height: m.height })
    if (hasGroups && node.groupId && activeGroupIds.has(node.groupId)) {
      g.setParent(node.id, `__group__:${node.groupId}`)
    }
  }

  // Register forward edges with higher weight so the primary spine stays clean and centered;
  // explicit loop edges get lower weight so they don't distort rank order.
  for (const edge of doc.edges) {
    if (edge.from === edge.to) continue
    g.setEdge(
      edge.from,
      edge.to,
      {
        weight: edge.loop ? 1 : 2,
        minlen: 1,
      },
      edge.id,
    )
  }

  dagre.layout(g)

  // Extract positioned nodes
  const rawBoxes: PositionedNodeBox[] = []
  const rawLayoutNodes: LayoutNode[] = []

  for (const node of doc.nodes) {
    const pos = g.node(node.id)
    const m = measuredById.get(node.id)!
    const cx = Number.isFinite(pos?.x) ? pos.x : m.width / 2
    const cy = Number.isFinite(pos?.y) ? pos.y : m.height / 2
    const x = Math.round(cx - m.width / 2)
    const y = Math.round(cy - m.height / 2)
    const geometry = buildShapeGeometry(node.shape, m.width, m.height)

    const layoutNode: LayoutNode = {
      node,
      x,
      y,
      width: m.width,
      height: m.height,
      cx: x + m.width / 2,
      cy: y + m.height / 2,
      measured: m,
      geometry,
    }
    rawLayoutNodes.push(layoutNode)
    rawBoxes.push({
      node,
      x,
      y,
      width: m.width,
      height: m.height,
      cx: layoutNode.cx,
      cy: layoutNode.cy,
      geometry,
    })
  }

  // Compute tight, clean group bounds around their descendant nodes
  const rawGroups: LayoutGroup[] = []
  if (hasGroups) {
    const membersByGroup = new Map<string, LayoutNode[]>()
    for (const ln of rawLayoutNodes) {
      let cur = ln.node.groupId
      while (cur && activeGroupIds.has(cur)) {
        const list = membersByGroup.get(cur) ?? []
        list.push(ln)
        membersByGroup.set(cur, list)
        cur = groupById.get(cur)!.parentId
      }
    }
    // Depth-based extra padding so nested groups never collide with outer group borders
    const depthOf = (id: string): number => {
      let d = 0
      let cur = groupById.get(id)?.parentId
      while (cur && activeGroupIds.has(cur)) {
        d++
        cur = groupById.get(cur)?.parentId
      }
      return d
    }
    const maxDepth = Math.max(0, ...[...activeGroupIds].map(depthOf))
    for (const group of doc.groups) {
      if (!activeGroupIds.has(group.id)) continue
      const members = membersByGroup.get(group.id)
      if (!members || members.length === 0) continue
      const outerBoost = (maxDepth - depthOf(group.id)) * 10
      const minX = Math.min(...members.map((m) => m.x)) - GROUP_PAD_X - outerBoost
      const minY = Math.min(...members.map((m) => m.y)) - GROUP_PAD_TOP - outerBoost
      const maxX = Math.max(...members.map((m) => m.x + m.width)) + GROUP_PAD_X + outerBoost
      const maxY = Math.max(...members.map((m) => m.y + m.height)) + GROUP_PAD_BOTTOM + outerBoost
      rawGroups.push({
        group,
        x: Math.round(minX),
        y: Math.round(minY),
        width: Math.round(maxX - minX),
        height: Math.round(maxY - minY),
      })
    }
  }

  // Route all edges orthogonally
  const rawEdges = routeOrthogonalEdges(doc.edges, rawBoxes, direction)

  // Compute exact overall bounds including back-edge channels, labels, and groups
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const n of rawLayoutNodes) {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + n.width)
    maxY = Math.max(maxY, n.y + n.height)
  }
  for (const grp of rawGroups) {
    minX = Math.min(minX, grp.x)
    minY = Math.min(minY, grp.y)
    maxX = Math.max(maxX, grp.x + grp.width)
    maxY = Math.max(maxY, grp.y + grp.height)
  }
  for (const e of rawEdges) {
    for (const p of e.points) {
      minX = Math.min(minX, p.x - 6)
      minY = Math.min(minY, p.y - 6)
      maxX = Math.max(maxX, p.x + 6)
      maxY = Math.max(maxY, p.y + 6)
    }
    if (e.labelPosition && e.labelSize) {
      minX = Math.min(minX, e.labelPosition.x - e.labelSize.width / 2 - 4)
      minY = Math.min(minY, e.labelPosition.y - e.labelSize.height / 2 - 4)
      maxX = Math.max(maxX, e.labelPosition.x + e.labelSize.width / 2 + 4)
      maxY = Math.max(maxY, e.labelPosition.y + e.labelSize.height / 2 + 4)
    }
  }

  const dx = Math.round(CANVAS_PAD - minX)
  const dy = Math.round(CANVAS_PAD - minY)

  const shiftedNodes: LayoutNode[] = rawLayoutNodes.map((n) => ({
    ...n,
    x: n.x + dx,
    y: n.y + dy,
    cx: n.cx + dx,
    cy: n.cy + dy,
  }))

  const shiftedGroups: LayoutGroup[] = rawGroups.map((grp) => ({
    ...grp,
    x: grp.x + dx,
    y: grp.y + dy,
  }))

  const shiftedBoxes: PositionedNodeBox[] = shiftedNodes.map((n) => ({
    node: n.node,
    x: n.x,
    y: n.y,
    width: n.width,
    height: n.height,
    cx: n.cx,
    cy: n.cy,
    geometry: n.geometry,
  }))

  // Re-route with shifted coordinates so SVG path strings are exact in [0..width, 0..height]
  const finalEdges = routeOrthogonalEdges(doc.edges, shiftedBoxes, direction)

  const totalWidth = Math.max(240, Math.ceil(maxX - minX + CANVAS_PAD * 2))
  const totalHeight = Math.max(110, Math.ceil(maxY - minY + CANVAS_PAD * 2))

  return {
    direction,
    width: totalWidth,
    height: totalHeight,
    nodes: shiftedNodes,
    edges: finalEdges,
    groups: shiftedGroups,
  }
}
