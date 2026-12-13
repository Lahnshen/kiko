import {
  Cancel01Icon,
  Download01Icon,
  LayoutTwoRowIcon,
  RefreshIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons"
import {
  resolveNodePrompt,
  type FlowDirection,
  type FlowDocument,
  type FlowGroup,
  type FlowTone,
} from "@kiko/protocol/flowchart"
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { useCallback, useId, useMemo, useState } from "react"
import { Button, buttonClass } from "~/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "~/components/ui/dialog"
import { AppIcon } from "~/components/ui/huge-icon"
import { FlowNodeGraphic } from "../FlowNodeGraphic"
import { computeFlowLayout, type FlowLayoutResult, type LayoutGroup, type LayoutNode } from "../layout/dagre-layout"
import { routeOrthogonalEdges } from "../layout/orthogonal-router"
import type { PortSide } from "../layout/shapes"

interface FlowNodeData extends Record<string, unknown> {
  readonly layoutNode: LayoutNode
  readonly sheenId: string
}

interface FlowGroupData extends Record<string, unknown> {
  readonly group: FlowGroup
  readonly width: number
  readonly height: number
}

const PORT_TO_POSITION: Readonly<Record<PortSide, Position>> = {
  top: Position.Top,
  right: Position.Right,
  bottom: Position.Bottom,
  left: Position.Left,
}

const EDGE_TONE_COLOR: Readonly<Record<FlowTone, string>> = {
  neutral: "var(--yk-n-8)",
  dusk: "var(--yk-a-300)",
  emerald: "var(--yk-green)",
  sky: "var(--yk-tint-blue)",
  lagoon: "var(--yk-tint-aqua)",
  amber: "var(--yk-tint-yellow)",
  clay: "var(--yk-tint-orange)",
  rose: "var(--yk-red)",
}

function WhiteboardFlowNode({ data, selected }: NodeProps<Node<FlowNodeData, "flowNode">>) {
  const { layoutNode, sheenId } = data
  const { node, width, height, measured, geometry } = layoutNode
  return (
    <div
      className="tk-flow relative"
      style={{
        width,
        height,
        filter: selected ? "drop-shadow(0 0 10px var(--yk-accent-soft))" : undefined,
      }}
    >
      <Handle id="top" type="target" position={Position.Top} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="top-src" type="source" position={Position.Top} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="bottom" type="target" position={Position.Bottom} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="bottom-src" type="source" position={Position.Bottom} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="left" type="target" position={Position.Left} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="left-src" type="source" position={Position.Left} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="right" type="target" position={Position.Right} className="!size-1.5 !border-0 !bg-transparent" />
      <Handle id="right-src" type="source" position={Position.Right} className="!size-1.5 !border-0 !bg-transparent" />

      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="block overflow-visible">
        <defs>
          <linearGradient id={sheenId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.09" />
            <stop offset="30%" stopColor="#ffffff" stopOpacity="0" />
          </linearGradient>
        </defs>
        <FlowNodeGraphic
          node={node}
          width={width}
          height={height}
          measured={measured}
          geometry={geometry}
          sheenId={sheenId}
        />
      </svg>
    </div>
  )
}

function WhiteboardGroupNode({ data }: NodeProps<Node<FlowGroupData, "flowGroup">>) {
  const { group, width, height } = data
  return (
    <div className="tk-flow pointer-events-none" style={{ width, height }}>
      <div
        data-fc-group-tone={group.tone}
        className="size-full rounded-panel px-3 py-2"
        style={{
          background: "var(--fc-group-bg)",
          border: `1px ${group.kind === "lane" ? "solid" : "dashed"} var(--fc-group-border)`,
        }}
      >
        <span className="text-2xs font-medium tracking-wide" style={{ color: "var(--fc-group-ink)" }}>
          {group.title}
        </span>
      </div>
    </div>
  )
}

const NODE_TYPES: NodeTypes = {
  flowNode: WhiteboardFlowNode,
  flowGroup: WhiteboardGroupNode,
}

function buildWhiteboardGraph(
  layout: FlowLayoutResult,
  sheenId: string,
): { readonly nodes: Node[]; readonly edges: Edge[] } {
  const groupNodes: Node[] = layout.groups.map((grp) => ({
    id: `__group__:${grp.group.id}`,
    type: "flowGroup",
    position: { x: grp.x, y: grp.y },
    data: { group: grp.group, width: grp.width, height: grp.height } satisfies FlowGroupData,
    selectable: false,
    draggable: false,
    zIndex: -1,
    style: { width: grp.width, height: grp.height },
  }))

  const flowNodes: Node[] = layout.nodes.map((ln) => ({
    id: ln.node.id,
    type: "flowNode",
    position: { x: ln.x, y: ln.y },
    data: { layoutNode: ln, sheenId } satisfies FlowNodeData,
    width: ln.width,
    height: ln.height,
  }))

  const edges: Edge[] = layout.edges.map((routed) => {
    const e = routed.edge
    const tone: FlowTone = e.tone ?? "neutral"
    const color = EDGE_TONE_COLOR[tone]
    const dash =
      e.style === "dashed" ? "5 3.5" : e.style === "dotted" ? "1.5 3.5" : undefined
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: `${routed.sourceSide}-src`,
      targetHandle: routed.targetSide,
      type: "smoothstep",
      animated: Boolean(e.animated),
      label: e.label,
      style: {
        stroke: color,
        strokeWidth: e.style === "thick" ? 2.2 : 1.5,
        ...(dash ? { strokeDasharray: dash } : {}),
      },
      labelStyle: {
        fill: color,
      },
      labelBgStyle: {
        fill: "var(--yk-bg-sunken)",
        stroke: "var(--yk-line)",
        strokeWidth: 1,
      },
      labelBgPadding: [6, 3] as [number, number],
      labelBgBorderRadius: 5,
      markerEnd:
        e.arrows !== "none"
          ? { type: MarkerType.ArrowClosed, color, width: 15, height: 15 }
          : undefined,
      markerStart:
        e.arrows === "both"
          ? { type: MarkerType.ArrowClosed, color, width: 15, height: 15 }
          : undefined,
    }
  })

  return { nodes: [...groupNodes, ...flowNodes], edges }
}

function buildLayoutFromWhiteboard(
  doc: FlowDocument,
  direction: FlowDirection,
  nodes: readonly Node[],
): FlowLayoutResult {
  const PAD = 24
  const rawNodes: LayoutNode[] = []
  const rawGroups: LayoutGroup[] = []

  for (const node of nodes) {
    if (node.type === "flowNode") {
      const data = node.data as FlowNodeData
      const base = data.layoutNode
      const x = node.position.x
      const y = node.position.y
      rawNodes.push({
        ...base,
        x,
        y,
        cx: x + base.width / 2,
        cy: y + base.height / 2,
      })
    } else if (node.type === "flowGroup") {
      const data = node.data as FlowGroupData
      rawGroups.push({
        group: data.group,
        x: node.position.x,
        y: node.position.y,
        width: data.width,
        height: data.height,
      })
    }
  }

  if (rawNodes.length === 0) {
    return computeFlowLayout(doc, direction)
  }

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const n of rawNodes) {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + n.width)
    maxY = Math.max(maxY, n.y + n.height)
  }
  for (const g of rawGroups) {
    minX = Math.min(minX, g.x)
    minY = Math.min(minY, g.y)
    maxX = Math.max(maxX, g.x + g.width)
    maxY = Math.max(maxY, g.y + g.height)
  }

  const shiftX = PAD - minX
  const shiftY = PAD - minY
  const shiftedNodes: LayoutNode[] = rawNodes.map((n) => ({
    ...n,
    x: n.x + shiftX,
    y: n.y + shiftY,
    cx: n.cx + shiftX,
    cy: n.cy + shiftY,
  }))
  const shiftedGroups: LayoutGroup[] = rawGroups.map((g) => ({
    ...g,
    x: g.x + shiftX,
    y: g.y + shiftY,
  }))
  const routedEdges = routeOrthogonalEdges(doc.edges, shiftedNodes, direction)

  let finalMaxX = maxX + shiftX + PAD
  let finalMaxY = maxY + shiftY + PAD
  for (const edge of routedEdges) {
    for (const pt of edge.points) {
      finalMaxX = Math.max(finalMaxX, pt.x + PAD)
      finalMaxY = Math.max(finalMaxY, pt.y + PAD)
    }
  }

  return {
    direction,
    width: Math.max(320, Math.ceil(finalMaxX)),
    height: Math.max(96, Math.ceil(finalMaxY)),
    nodes: shiftedNodes,
    edges: routedEdges,
    groups: shiftedGroups,
  }
}

export interface FlowWhiteboardModalProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly doc: FlowDocument
  readonly layout: FlowLayoutResult
  readonly onExportSvg: (customLayout: FlowLayoutResult) => void
  readonly onExportPng: (customLayout: FlowLayoutResult) => void
  readonly onSend?: (text: string) => void
}

export default function FlowWhiteboardModal({
  open,
  onOpenChange,
  doc,
  layout,
  onExportSvg,
  onExportPng,
  onSend,
}: FlowWhiteboardModalProps) {
  const uid = useId().replace(/:/g, "")
  const sheenId = `fc-wb-sheen-${uid}`
  const [direction, setDirection] = useState<FlowDirection>(layout.direction)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)

  const initialGraph = useMemo(() => buildWhiteboardGraph(layout, sheenId), [layout, sheenId])
  const [nodes, setNodes, onNodesChange] = useNodesState(initialGraph.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialGraph.edges)

  const applyAutoLayout = useCallback(
    (nextDir: FlowDirection) => {
      setDirection(nextDir)
      const nextLayout = computeFlowLayout(doc, nextDir)
      const nextGraph = buildWhiteboardGraph(nextLayout, sheenId)
      setNodes(nextGraph.nodes)
      setEdges(nextGraph.edges)
    },
    [doc, sheenId, setEdges, setNodes],
  )

  const selectedNode = useMemo(
    () => (selectedNodeId ? doc.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [doc.nodes, selectedNodeId],
  )

  const handleAskSelected = () => {
    if (!selectedNode || !onSend) return
    onSend(resolveNodePrompt(doc, selectedNode))
    onOpenChange(false)
  }

  // Keep PORT_TO_POSITION referenced cleanly for potential future custom edge routing inside whiteboard
  void PORT_TO_POSITION

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="tk-flow-whiteboard flex h-[86dvh] w-[min(94vw,1120px)] max-w-[calc(100vw-2rem)] flex-col gap-3 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <DialogTitle className="truncate text-body font-medium text-primary">
              {doc.title || "Flowchart Whiteboard"}
            </DialogTitle>
            <span className="font-mono text-3xs text-muted">
              Drag boxes to rearrange · scroll to zoom
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {selectedNode && onSend ? (
              <Button type="button" size="xs" variant="primary" onClick={handleAskSelected}>
                <AppIcon icon={SparklesIcon} className="size-3.5" aria-hidden="true" />
                <span>Ask about &ldquo;{selectedNode.title}&rdquo;</span>
              </Button>
            ) : null}

            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => applyAutoLayout(direction === "TB" || direction === "BT" ? "LR" : "TB")}
            >
              <AppIcon icon={LayoutTwoRowIcon} className="size-3.5" aria-hidden="true" />
              <span>{direction === "TB" || direction === "BT" ? "Horizontal" : "Vertical"}</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => applyAutoLayout(direction)}
            >
              <AppIcon icon={RefreshIcon} className="size-3.5" aria-hidden="true" />
              <span>Reset layout</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => onExportSvg(buildLayoutFromWhiteboard(doc, direction, nodes))}
            >
              <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
              <span>SVG</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => onExportPng(buildLayoutFromWhiteboard(doc, direction, nodes))}
            >
              <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
              <span>PNG</span>
            </Button>

            <DialogClose aria-label="Close whiteboard" className={buttonClass("ghost", "icon-xs")}>
              <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
            </DialogClose>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden rounded-panel border border-hairline bg-sunken">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeClick={(_event, node) => {
              if (node.type === "flowNode") setSelectedNodeId(node.id)
            }}
            onPaneClick={() => setSelectedNodeId(null)}
            fitView
            fitViewOptions={{ padding: 0.16, maxZoom: 1.15 }}
            minZoom={0.25}
            maxZoom={2}
            proOptions={{ hideAttribution: true }}
            nodesConnectable={false}
          >
            <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--yk-line)" />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              nodeColor={() => "var(--yk-a-400)"}
              maskColor="color-mix(in oklab, var(--yk-bg-sunken) 74%, transparent)"
            />
          </ReactFlow>
        </div>
      </DialogContent>
    </Dialog>
  )
}
