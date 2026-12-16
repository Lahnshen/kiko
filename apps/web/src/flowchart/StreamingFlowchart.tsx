import {
  ArrowExpand01Icon,
  CodeIcon,
  Copy01Icon,
  Download01Icon,
  LayoutTwoRowIcon,
  Tick02Icon,
  WorkflowIcon,
} from "@hugeicons/core-free-icons"
import {
  FLOW_TONES,
  parseFlowchart,
  resolveNodePrompt,
  type FlowDirection,
  type FlowDocument,
  type FlowNode,
  type FlowTone,
} from "@kiko/protocol/flowchart"
import { motion, MotionConfig } from "motion/react"
import { useId, useMemo, useRef, useState } from "react"
import { isLightboxOpen, openLightbox } from "~/chat/lightbox-state"
import { MarkdownCodeBody } from "~/chat/markdown/MarkdownCodeBlock"
import { IconButton } from "~/components/ui/button"
import { AppIcon } from "~/components/ui/huge-icon"
import { useFlash } from "~/hooks/useFlash"
import { writeTextToClipboard } from "~/lib/clipboard"
import { cn } from "~/lib/utils"
import { downloadPngFile, flowchartImageUrl, serializeStandaloneSvg } from "./export"
import { FlowNodeGraphic } from "./FlowNodeGraphic"
import { computeFlowLayout } from "./layout/dagre-layout"
import "./flowchart.css"

const EDGE_TONE_STROKE: Readonly<Record<FlowTone, string>> = {
  neutral: "var(--yk-n-8)",
  dusk: "var(--yk-viz-1)",
  emerald: "var(--yk-viz-6)",
  sky: "var(--yk-viz-2)",
  lagoon: "var(--yk-viz-3)",
  amber: "var(--yk-viz-4)",
  clay: "var(--yk-viz-7)",
  rose: "var(--yk-red)",
}

const NODE_ENTER_TRANSITION = {
  duration: 0.22,
  ease: [0.2, 0.7, 0.2, 1] as const,
}

const EDGE_ENTER_TRANSITION = {
  pathLength: { duration: 0.26, ease: [0.2, 0.7, 0.2, 1] as const },
  opacity: { duration: 0.16, ease: "easeOut" as const },
}

/**
 * While streaming an interleaved flowchart (`node B` followed on the next line by `edge A -> B`),
 * holds a single trailing disconnected node until its connecting edge lands so Dagre never places it
 * as a temporary rank-0 orphan in the top-right corner. Also hides empty groups whose nodes have not
 * arrived yet. If 2+ trailing nodes have no edges (nodes-first style), nothing is held.
 */
export function stabilizeStreamingDoc(doc: FlowDocument, isStreaming: boolean): FlowDocument {
  if (!isStreaming) return doc
  let nodes = doc.nodes
  if (nodes.length >= 2) {
    const connected = new Set<string>()
    for (const edge of doc.edges) {
      connected.add(edge.from)
      connected.add(edge.to)
    }
    let trailingOrphans = 0
    for (let i = nodes.length - 1; i >= 1; i--) {
      if (connected.has(nodes[i]!.id)) break
      trailingOrphans++
    }
    if (trailingOrphans === 1) {
      nodes = nodes.slice(0, -1)
    }
  }
  const activeGroupIds = new Set<string>()
  const groupParent = new Map<string, string>()
  for (const grp of doc.groups) {
    if (grp.parentId) groupParent.set(grp.id, grp.parentId)
  }
  for (const node of nodes) {
    let gid = node.groupId
    while (gid && !activeGroupIds.has(gid)) {
      activeGroupIds.add(gid)
      gid = groupParent.get(gid)
    }
  }
  const groups = doc.groups.filter((grp) => activeGroupIds.has(grp.id))
  if (nodes === doc.nodes && groups.length === doc.groups.length) return doc
  return { ...doc, nodes, groups }
}

export interface StreamingFlowchartProps {
  readonly code: string
  readonly fenceTitle?: string | null
  readonly isStreaming: boolean
  readonly onSend?: (text: string) => void
  readonly onOpenFile?: (fileId: string, label: string) => void
}

export default function StreamingFlowchart({
  code,
  fenceTitle,
  isStreaming,
  onSend,
  onOpenFile,
}: StreamingFlowchartProps) {
  const uid = useId().replace(/:/g, "")
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [showCode, setShowCode] = useState(false)
  const [directionOverride, setDirectionOverride] = useState<FlowDirection | undefined>(undefined)
  const [copied, flashCopied] = useFlash(1500)

  // Track whether this instance ever observed streaming so settled reloads paint immediately without re-animating.
  const everStreamedRef = useRef(isStreaming)
  if (isStreaming) everStreamedRef.current = true
  const shouldAnimateEntrance = everStreamedRef.current

  const rawDoc = useMemo(() => parseFlowchart(code, { streaming: isStreaming }), [code, isStreaming])
  const doc = useMemo(() => stabilizeStreamingDoc(rawDoc, isStreaming), [rawDoc, isStreaming])
  const layout = useMemo(() => computeFlowLayout(doc, directionOverride), [doc, directionOverride])

  const connectedToHover = useMemo(() => {
    if (!hoveredId) return null
    const set = new Set<string>([hoveredId])
    for (const edge of doc.edges) {
      if (edge.from === hoveredId || edge.to === hoveredId) {
        set.add(edge.from)
        set.add(edge.to)
      }
    }
    return set
  }, [doc.edges, hoveredId])

  const hoveredNode = useMemo(
    () => (hoveredId ? doc.nodes.find((n) => n.id === hoveredId) ?? null : null),
    [doc.nodes, hoveredId],
  )
  const hoveredPrompt = useMemo(
    () => (hoveredNode ? resolveNodePrompt(doc, hoveredNode) : null),
    [doc, hoveredNode],
  )

  const displayTitle = doc.title || fenceTitle || "Flowchart"

  const handleNodeClick = (node: FlowNode) => {
    if (isStreaming) return
    if (node.file && !node.prompt && onOpenFile) {
      onOpenFile(node.file, node.title)
      return
    }
    if (onSend) {
      onSend(resolveNodePrompt(doc, node))
    }
  }

  const handleCopySvg = () => {
    if (showCode) {
      void writeTextToClipboard(code).then(() => flashCopied(true))
      return
    }
    const svg = svgRef.current
    if (!svg) return
    void writeTextToClipboard(serializeStandaloneSvg(svg)).then(() => flashCopied(true))
  }

  const handleDownloadPng = () => {
    const svg = svgRef.current
    if (!svg) return
    void downloadPngFile(svg, displayTitle, 2)
  }

  const handleExpand = () => {
    const svg = svgRef.current
    if (!svg || isLightboxOpen()) return
    const src = flowchartImageUrl(svg)
    const vb = svg.viewBox.baseVal
    const width = Math.ceil(vb.width || svg.clientWidth || 640)
    const height = Math.ceil(vb.height || svg.clientHeight || 400)
    const inlineClone = svg.cloneNode(true) as SVGSVGElement
    inlineClone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
    inlineClone.setAttribute("width", String(width))
    inlineClone.setAttribute("height", String(height))
    inlineClone.setAttribute("preserveAspectRatio", "xMidYMid meet")
    inlineClone.style.width = "100%"
    inlineClone.style.height = "100%"
    inlineClone.style.maxWidth = "none"
    openLightbox(
      [
        {
          id: `flow-${src}`,
          name: `${displayTitle}.svg`,
          src,
          mime: "image/svg+xml",
          svgMarkup: new XMLSerializer().serializeToString(inlineClone),
          svgClassName: "tk-flow",
          svgSize: { width, height },
        },
      ],
      0,
    )
  }

  const toggleDirection = () => {
    const current = directionOverride ?? layout.direction
    setDirectionOverride(current === "TB" || current === "BT" ? "LR" : "TB")
  }

  const markerIdFor = (tone: FlowTone) => `fc-arr-${tone}-${uid}`
  const neutralLitMarkerId = `fc-arr-neutral-lit-${uid}`

  const nodeCount = doc.nodes.length
  const isWideGraph = layout.width > 760
  const svgStyle = isWideGraph
    ? { maxWidth: `${layout.width}px`, minWidth: `${Math.round(layout.width * 0.72)}px` }
    : { maxWidth: `${layout.width}px` }

  return (
    <MotionConfig reducedMotion="user">
      <figure
        className="tk-flow group/flow m-0 w-full min-w-0"
        data-flowchart=""
        data-streaming={isStreaming ? "true" : undefined}
        data-markdown-copy={`\`\`\`flow\n${code.replace(/\n$/, "")}\n\`\`\`\n\n`}
      >
        {/* Editorial header row */}
        <figcaption className="flex items-center justify-between gap-2 px-0.5 pb-2 select-none">
          <span className="truncate text-footnote font-medium text-primary">{displayTitle}</span>

          <div
            className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity duration-snap group-hover/flow:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"
            role="toolbar"
            aria-label="Flowchart actions"
          >
            {!showCode && nodeCount > 0 ? (
              <>
                <IconButton
                  variant="ghost-muted"
                  size="icon-xs"
                  label="Flip direction (TB / LR)"
                  onClick={toggleDirection}
                >
                  <AppIcon icon={LayoutTwoRowIcon} className="size-3.5" aria-hidden="true" />
                </IconButton>
                <IconButton
                  variant="ghost-muted"
                  size="icon-xs"
                  label="Download PNG"
                  onClick={handleDownloadPng}
                >
                  <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
                </IconButton>
                <IconButton
                  variant="ghost-muted"
                  size="icon-xs"
                  label="Expand diagram"
                  disabled={isStreaming}
                  onClick={handleExpand}
                >
                  <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
                </IconButton>
              </>
            ) : null}

            <IconButton
              variant="ghost-muted"
              size="icon-xs"
              label={showCode ? "Show flowchart" : "Show source"}
              onClick={() => setShowCode((v) => !v)}
            >
              <AppIcon icon={showCode ? WorkflowIcon : CodeIcon} className="size-3.5" aria-hidden="true" />
            </IconButton>

            <IconButton
              variant="ghost-muted"
              size="icon-xs"
              label={copied ? "Copied" : showCode ? "Copy source" : "Copy SVG"}
              onClick={handleCopySvg}
            >
              <AppIcon
                icon={copied ? Tick02Icon : Copy01Icon}
                className={cn("size-3.5", copied && "text-success")}
                aria-hidden="true"
              />
            </IconButton>
          </div>
        </figcaption>

        {/* Top 1px editorial hairline — traces softly while streaming */}
        <div className="tk-diagram-rule" data-streaming={isStreaming ? "true" : undefined} />

        {/* Canvas or Source */}
        {showCode ? (
          <div className="my-2 overflow-hidden rounded-lg border border-hairline bg-code text-start">
            <MarkdownCodeBody code={code} language="text" isStreaming={isStreaming} />
          </div>
        ) : (
          <div className="relative w-full">
            <div className="w-full overflow-x-auto px-1 py-5 sm:px-2 sm:py-6 tk-scroll">
              {nodeCount === 0 ? (
                <div className="flex h-20 items-center justify-center text-caption text-muted">
                  Drawing flowchart…
                </div>
              ) : (
                <div className={cn("flex w-full", isWideGraph ? "justify-start" : "justify-center")}>
                  <svg
                    ref={svgRef}
                    className="block h-auto w-full shrink-0 overflow-visible"
                    style={svgStyle}
                    viewBox={`0 0 ${layout.width} ${layout.height}`}
                    role="img"
                    aria-label={displayTitle}
                  >
                    <defs>
                      {FLOW_TONES.map((tone) => (
                        <marker
                          key={tone}
                          id={markerIdFor(tone)}
                          viewBox="0 0 10 10"
                          refX={8.5}
                          refY={5}
                          markerWidth={6}
                          markerHeight={6}
                          orient="auto-start-reverse"
                        >
                          <path
                            d="M 1.5 1.8 L 8.5 5 L 1.5 8.2"
                            fill="none"
                            stroke={EDGE_TONE_STROKE[tone]}
                            strokeWidth={1.5}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </marker>
                      ))}
                      <marker
                        id={neutralLitMarkerId}
                        viewBox="0 0 10 10"
                        refX={8.5}
                        refY={5}
                        markerWidth={6}
                        markerHeight={6}
                        orient="auto-start-reverse"
                      >
                        <path
                          d="M 1.5 1.8 L 8.5 5 L 1.5 8.2"
                          fill="none"
                          stroke="var(--yk-text-secondary)"
                          strokeWidth={1.5}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </marker>
                    </defs>

                    {/* 1. Groups & Swimlanes — lockstep coordinates with nodes & edges */}
                    <g data-layer="groups">
                      {layout.groups.map((grp) => (
                        <g
                          key={grp.group.id}
                          data-fc-group-tone={grp.group.tone}
                          data-export-x={grp.x}
                          data-export-y={grp.y}
                          transform={`translate(${grp.x}, ${grp.y})`}
                        >
                          <motion.g
                            initial={shouldAnimateEntrance ? { opacity: 0 } : false}
                            animate={{ opacity: 1 }}
                            transition={NODE_ENTER_TRANSITION}
                          >
                            <rect
                              width={grp.width}
                              height={grp.height}
                              rx={grp.group.kind === "lane" ? 6 : 8}
                              fill="var(--fc-group-bg)"
                              stroke="var(--fc-group-border)"
                              strokeWidth={1}
                              strokeDasharray={grp.group.kind === "lane" ? undefined : "5 4"}
                            />
                            <text className="tk-flow-group-label" x={12} y={20}>
                              {grp.group.title}
                            </text>
                          </motion.g>
                        </g>
                      ))}
                    </g>

                    {/* 2. Orthogonal Edges & Labels — stay strictly in their own tone on hover */}
                    <g data-layer="edges">
                      {layout.edges.map((routed) => {
                        const edge = routed.edge
                        const tone: FlowTone = edge.tone ?? "neutral"
                        const isLit =
                          hoveredId !== null && (edge.from === hoveredId || edge.to === hoveredId)
                        const isDimmed = hoveredId !== null && !isLit
                        const strokeWidth = edge.style === "thick" ? 2.1 : isLit ? 1.75 : 1.25
                        const stroke =
                          isLit && tone === "neutral" ? "var(--yk-text-secondary)" : "var(--fc-wire-color)"
                        const markerRef =
                          isLit && tone === "neutral" ? `url(#${neutralLitMarkerId})` : `url(#${markerIdFor(tone)})`
                        const dashArray =
                          edge.style === "dashed"
                            ? "5 3.5"
                            : edge.style === "dotted"
                              ? "1.5 3.5"
                              : undefined

                        return (
                          <g
                            key={edge.id}
                            className="tk-flow-edge-group"
                            data-fc-edge-tone={tone}
                            data-dimmed={isDimmed ? "true" : undefined}
                          >
                            <motion.path
                              d={routed.path}
                              fill="none"
                              stroke={stroke}
                              strokeWidth={strokeWidth}
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeDasharray={dashArray}
                              className={edge.animated ? "tk-flow-edge-animated" : undefined}
                              markerEnd={edge.arrows !== "none" ? markerRef : undefined}
                              markerStart={edge.arrows === "both" ? markerRef : undefined}
                              initial={
                                shouldAnimateEntrance
                                  ? dashArray || edge.animated
                                    ? { opacity: 0 }
                                    : { pathLength: 0, opacity: 0 }
                                  : false
                              }
                              animate={
                                dashArray || edge.animated
                                  ? { opacity: 1 }
                                  : { pathLength: 1, opacity: 1 }
                              }
                              transition={EDGE_ENTER_TRANSITION}
                            />

                            {edge.label && routed.labelPosition && routed.labelSize ? (
                              <g
                                data-export-x={routed.labelPosition.x - routed.labelSize.width / 2}
                                data-export-y={routed.labelPosition.y - routed.labelSize.height / 2}
                                transform={`translate(${routed.labelPosition.x - routed.labelSize.width / 2}, ${routed.labelPosition.y - routed.labelSize.height / 2})`}
                                pointerEvents="none"
                              >
                                <motion.g
                                  initial={shouldAnimateEntrance ? { opacity: 0 } : false}
                                  animate={{ opacity: 1 }}
                                  transition={NODE_ENTER_TRANSITION}
                                >
                                  <rect
                                    width={routed.labelSize.width}
                                    height={routed.labelSize.height}
                                    rx={3}
                                    fill="var(--fc-label-bg)"
                                    stroke="var(--fc-label-border)"
                                    strokeWidth={1}
                                  />
                                  <text
                                    className="tk-flow-edge-label"
                                    x={routed.labelSize.width / 2}
                                    y={routed.labelSize.height / 2 + 3.5}
                                    textAnchor="middle"
                                  >
                                    {edge.label}
                                  </text>
                                </motion.g>
                              </g>
                            ) : null}
                          </g>
                        )
                      })}
                    </g>

                    {/* 3. Interactive Nodes — outer <g> locks position to edges; inner <motion.g> animates entrance only */}
                    <g data-layer="nodes">
                      {layout.nodes.map((ln) => {
                        const isDimmed =
                          connectedToHover !== null && !connectedToHover.has(ln.node.id)
                        return (
                          <g
                            key={ln.node.id}
                            className="tk-flow-node"
                            data-node-id={ln.node.id}
                            data-export-x={ln.x}
                            data-export-y={ln.y}
                            data-dimmed={isDimmed ? "true" : undefined}
                            transform={`translate(${ln.x}, ${ln.y})`}
                            role="button"
                            tabIndex={isStreaming ? -1 : 0}
                            aria-label={`${ln.node.title}${ln.node.subtitle ? `: ${ln.node.subtitle}` : ""}`}
                            onMouseEnter={() => setHoveredId(ln.node.id)}
                            onMouseLeave={() => setHoveredId((prev) => (prev === ln.node.id ? null : prev))}
                            onFocus={() => setHoveredId(ln.node.id)}
                            onBlur={() => setHoveredId((prev) => (prev === ln.node.id ? null : prev))}
                            onClick={() => handleNodeClick(ln.node)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault()
                                handleNodeClick(ln.node)
                              }
                            }}
                          >
                            <title>
                              {ln.node.file && !ln.node.prompt
                                ? `Open ${ln.node.file}`
                                : `Click to ask: ${resolveNodePrompt(doc, ln.node)}`}
                            </title>
                            <motion.g
                              initial={shouldAnimateEntrance ? { opacity: 0, scale: 0.96 } : false}
                              animate={{ opacity: 1, scale: 1 }}
                              transition={NODE_ENTER_TRANSITION}
                              style={{ transformBox: "fill-box", transformOrigin: "center" }}
                            >
                              <FlowNodeGraphic
                                node={ln.node}
                                width={ln.width}
                                height={ln.height}
                                measured={ln.measured}
                                geometry={ln.geometry}
                              />
                            </motion.g>
                          </g>
                        )
                      })}
                    </g>
                  </svg>
                </div>
              )}
            </div>

            {/* Quiet floating hover prompt preview — zero resting chrome or layout shift */}
            {!isStreaming && nodeCount > 0 && onSend && hoveredNode && hoveredPrompt ? (
              <div
                className="pointer-events-none absolute right-2 bottom-2 left-2 flex justify-center"
                data-flow-hover-hint=""
                aria-live="polite"
              >
                <span className="max-w-full truncate rounded-pill border border-hairline bg-surface-popover/90 px-2.5 py-1 text-2xs text-secondary backdrop-blur-sm">
                  <strong className="font-medium text-primary">
                    {hoveredNode.file && !hoveredNode.prompt ? "Open file → " : "Ask → "}
                  </strong>
                  {hoveredNode.file && !hoveredNode.prompt ? hoveredNode.file : hoveredPrompt}
                </span>
              </div>
            ) : null}
          </div>
        )}

        {/* Bottom 1px closing hairline */}
        <div className="tk-diagram-rule" />
      </figure>
    </MotionConfig>
  )
}
