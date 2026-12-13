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
import { Suspense, useEffect, useId, useMemo, useRef, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { IconButton } from "~/components/ui/button"
import { MarkdownCodeBody } from "~/chat/markdown/MarkdownCodeBlock"
import { useFlash } from "~/hooks/useFlash"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import { writeTextToClipboard } from "~/lib/clipboard"
import { cn } from "~/lib/utils"
import { downloadPngFile, downloadSvgFile, serializeStandaloneSvg } from "./export"
import { FlowNodeGraphic } from "./FlowNodeGraphic"
import { computeFlowLayout, type FlowLayoutResult } from "./layout/dagre-layout"
import "./flowchart.css"

const LazyFlowWhiteboardModal = lazyChunk(() => import("./whiteboard/FlowWhiteboardModal"))

/** Critically damped spring matching Kiko's `stream-motion.ts` ADD physics (ω ≈ 14, ζ = 1). */
const FLOW_SPRING = {
  type: "spring" as const,
  stiffness: 196,
  damping: 28,
  mass: 1,
}

const EDGE_TONE_STROKE: Readonly<Record<FlowTone, string>> = {
  neutral: "var(--yk-n-8)",
  dusk: "var(--yk-a-300)",
  emerald: "var(--yk-green)",
  sky: "var(--yk-tint-blue)",
  lagoon: "var(--yk-tint-aqua)",
  amber: "var(--yk-tint-yellow)",
  clay: "var(--yk-tint-orange)",
  rose: "var(--yk-red)",
}

/**
 * While streaming an interleaved flowchart (`node B` followed on the next line by `edge A -> B`),
 * holding a single trailing disconnected node until its connecting edge lands prevents Dagre from
 * placing it as a temporary rank-0 orphan in the top-right corner and then teleporting it downward.
 * If 2+ trailing nodes have no edges (nodes-first style), nothing is held so they stream right away.
 */
export function stabilizeStreamingDoc(doc: FlowDocument, isStreaming: boolean): FlowDocument {
  if (!isStreaming || doc.nodes.length < 2) return doc
  const connected = new Set<string>()
  for (const edge of doc.edges) {
    connected.add(edge.from)
    connected.add(edge.to)
  }
  let trailingOrphans = 0
  for (let i = doc.nodes.length - 1; i >= 1; i--) {
    if (connected.has(doc.nodes[i]!.id)) break
    trailingOrphans++
  }
  if (trailingOrphans !== 1) return doc
  return {
    ...doc,
    nodes: doc.nodes.slice(0, -1),
  }
}

export interface StreamingFlowchartProps {
  readonly code: string
  readonly isStreaming: boolean
  readonly onSend?: (text: string) => void
  readonly onOpenFile?: (fileId: string, label: string) => void
}

export default function StreamingFlowchart({
  code,
  isStreaming,
  onSend,
  onOpenFile,
}: StreamingFlowchartProps) {
  const uid = useId().replace(/:/g, "")
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [showCode, setShowCode] = useState(false)
  const [whiteboardOpen, setWhiteboardOpen] = useState(false)
  const [directionOverride, setDirectionOverride] = useState<FlowDirection | undefined>(undefined)
  const [whiteboardOverride, setWhiteboardOverride] = useState<{
    readonly sourceCode: string
    readonly layout: FlowLayoutResult
  } | null>(null)
  const [pendingExport, setPendingExport] = useState<"svg" | "png" | null>(null)
  const [copied, flashCopied] = useFlash(1500)

  // Track whether this instance ever observed streaming so settled reloads paint immediately without re-animating.
  const everStreamedRef = useRef(isStreaming)
  if (isStreaming) everStreamedRef.current = true
  const shouldAnimateEntrance = everStreamedRef.current

  const rawDoc = useMemo(() => parseFlowchart(code, { streaming: isStreaming }), [code, isStreaming])
  const doc = useMemo(() => stabilizeStreamingDoc(rawDoc, isStreaming), [rawDoc, isStreaming])
  const autoLayout = useMemo(() => computeFlowLayout(doc, directionOverride), [doc, directionOverride])
  const layout = whiteboardOverride && whiteboardOverride.sourceCode === code ? whiteboardOverride.layout : autoLayout

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- flushes SVG/PNG export after a rearranged Whiteboard layout commits to the DOM
  useEffect(() => {
    if (!pendingExport) return
    const svg = svgRef.current
    if (!svg) return
    if (pendingExport === "svg") {
      downloadSvgFile(svg, doc.title ?? "flowchart")
    } else {
      void downloadPngFile(svg, doc.title ?? "flowchart", 2)
    }
    setPendingExport(null)
  }, [pendingExport, layout, doc.title])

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
    void downloadPngFile(svg, doc.title ?? "flowchart", 2)
  }

  const handleWhiteboardExportSvg = (customLayout: FlowLayoutResult) => {
    setWhiteboardOverride({ sourceCode: code, layout: customLayout })
    setPendingExport("svg")
  }

  const handleWhiteboardExportPng = (customLayout: FlowLayoutResult) => {
    setWhiteboardOverride({ sourceCode: code, layout: customLayout })
    setPendingExport("png")
  }

  const toggleDirection = () => {
    const current = directionOverride ?? layout.direction
    setWhiteboardOverride(null)
    setDirectionOverride(current === "TB" || current === "BT" ? "LR" : "TB")
  }

  const sheenId = `fc-sheen-${uid}`
  const markerIdFor = (tone: FlowTone) => `fc-arr-${tone}-${uid}`

  const nodeCount = doc.nodes.length

  const isWideGraph = layout.width > 760
  const svgStyle = isWideGraph
    ? { maxWidth: `${layout.width}px`, minWidth: `${Math.round(layout.width * 0.72)}px` }
    : { maxWidth: `${layout.width}px` }

  return (
    <MotionConfig reducedMotion="user">
      <div
        className="tk-flow group/flow w-full min-w-0 overflow-hidden rounded-card border border-line bg-surface-panel shadow-panel-sm select-none"
        data-flowchart=""
        data-streaming={isStreaming ? "true" : undefined}
        data-markdown-copy={`\`\`\`flow\n${code.replace(/\n$/, "")}\n\`\`\`\n\n`}
      >
        {/* Quiet header bar + controls */}
        <div className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-2">
          <span className="truncate text-footnote font-medium text-primary">
            {doc.title || (isStreaming ? "Building flowchart…" : "Flowchart")}
          </span>

          <div
            className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity duration-snap group-hover/flow:opacity-100"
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
                  label="Open interactive Whiteboard"
                  disabled={isStreaming}
                  onClick={() => setWhiteboardOpen(true)}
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
        </div>

        {/* Canvas or Source */}
        {showCode ? (
          <div className="bg-code text-start">
            <MarkdownCodeBody code={code} language="text" isStreaming={isStreaming} />
          </div>
        ) : (
          <div className="tk-flow-stage relative w-full">
            <div className="w-full overflow-x-auto px-4 py-5 sm:px-6 sm:py-6 tk-scroll">
              {nodeCount === 0 ? (
                <div className="flex h-24 items-center justify-center text-caption text-muted">
                  Laying out flowchart…
                </div>
              ) : (
                <div className={cn("flex w-full", isWideGraph ? "justify-start" : "justify-center")}>
                  <svg
                    ref={svgRef}
                    className="block h-auto w-full shrink-0 overflow-visible"
                    style={svgStyle}
                    viewBox={`0 0 ${layout.width} ${layout.height}`}
                    role="img"
                    aria-label={doc.title ?? "Interactive flowchart"}
                  >
                  <defs>
                    {FLOW_TONES.map((tone) => (
                      <marker
                        key={tone}
                        id={markerIdFor(tone)}
                        viewBox="0 0 10 10"
                        refX={8.5}
                        refY={5}
                        markerWidth={6.5}
                        markerHeight={6.5}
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
                    <linearGradient id={sheenId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#ffffff" stopOpacity="0.09" />
                      <stop offset="30%" stopColor="#ffffff" stopOpacity="0" />
                    </linearGradient>
                  </defs>

                  {/* 1. Groups & Swimlanes */}
                  <g data-layer="groups">
                    {layout.groups.map((grp) => (
                      <motion.g
                        key={grp.group.id}
                        data-fc-group-tone={grp.group.tone}
                        data-export-x={grp.x}
                        data-export-y={grp.y}
                        initial={shouldAnimateEntrance ? { opacity: 0 } : false}
                        animate={{ opacity: 1, x: grp.x, y: grp.y }}
                        transition={FLOW_SPRING}
                      >
                        <rect
                          width={grp.width}
                          height={grp.height}
                          rx={grp.group.kind === "lane" ? 6 : 10}
                          fill="var(--fc-group-bg)"
                          stroke="var(--fc-group-border)"
                          strokeWidth={1}
                          strokeDasharray={grp.group.kind === "lane" ? undefined : "5 4"}
                        />
                        <text className="tk-flow-group-label" x={12} y={20}>
                          {grp.group.title}
                        </text>
                      </motion.g>
                    ))}
                  </g>

                  {/* 2. Orthogonal Edges & Labels */}
                  <g data-layer="edges">
                    {layout.edges.map((routed) => {
                      const edge = routed.edge
                      const tone: FlowTone = edge.tone ?? "neutral"
                      const isLit =
                        hoveredId !== null && (edge.from === hoveredId || edge.to === hoveredId)
                      const isDimmed = hoveredId !== null && !isLit
                      const strokeWidth = edge.style === "thick" ? 2.2 : isLit ? 2 : 1.35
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
                            stroke={isLit ? "var(--fc-wire-active)" : "var(--fc-wire-color)"}
                            strokeWidth={strokeWidth}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeDasharray={dashArray}
                            className={edge.animated ? "tk-flow-edge-animated" : undefined}
                            markerEnd={edge.arrows !== "none" ? `url(#${markerIdFor(tone)})` : undefined}
                            markerStart={edge.arrows === "both" ? `url(#${markerIdFor(tone)})` : undefined}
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
                            transition={{
                              pathLength: { duration: 0.28, ease: [0.165, 0.84, 0.44, 1] },
                              opacity: { duration: 0.16, ease: "easeOut" },
                            }}
                          />

                          {edge.label && routed.labelPosition && routed.labelSize ? (
                            <motion.g
                              data-export-x={routed.labelPosition.x - routed.labelSize.width / 2}
                              data-export-y={routed.labelPosition.y - routed.labelSize.height / 2}
                              initial={shouldAnimateEntrance ? { opacity: 0, scale: 0.92 } : false}
                              animate={{
                                opacity: 1,
                                scale: 1,
                                x: routed.labelPosition.x - routed.labelSize.width / 2,
                                y: routed.labelPosition.y - routed.labelSize.height / 2,
                              }}
                              transition={FLOW_SPRING}
                              pointerEvents="none"
                            >
                              <rect
                                width={routed.labelSize.width}
                                height={routed.labelSize.height}
                                rx={5}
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
                          ) : null}
                        </g>
                      )
                    })}
                  </g>

                  {/* 3. Interactive Nodes */}
                  <g data-layer="nodes">
                    {layout.nodes.map((ln) => {
                      const isDimmed =
                        connectedToHover !== null && !connectedToHover.has(ln.node.id)
                      return (
                        <motion.g
                          key={ln.node.id}
                          className="tk-flow-node"
                          data-node-id={ln.node.id}
                          data-export-x={ln.x}
                          data-export-y={ln.y}
                          data-dimmed={isDimmed ? "true" : undefined}
                          role="button"
                          tabIndex={isStreaming ? -1 : 0}
                          aria-label={`${ln.node.title}${ln.node.subtitle ? `: ${ln.node.subtitle}` : ""}`}
                          initial={
                            shouldAnimateEntrance
                              ? { opacity: 0, x: ln.x, y: ln.y - 8, scale: 0.96 }
                              : false
                          }
                          animate={{ opacity: 1, x: ln.x, y: ln.y, scale: 1 }}
                          transition={FLOW_SPRING}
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
                          <FlowNodeGraphic
                            node={ln.node}
                            width={ln.width}
                            height={ln.height}
                            measured={ln.measured}
                            geometry={ln.geometry}
                            sheenId={sheenId}
                          />
                        </motion.g>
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
                className="pointer-events-none absolute right-3 bottom-2.5 left-3 flex justify-center"
                data-flow-hover-hint=""
                aria-live="polite"
              >
                <span className="max-w-full truncate rounded-pill border border-hairline bg-surface-popover/90 px-2.5 py-1 text-2xs text-secondary shadow-panel-sm backdrop-blur-sm">
                  <strong className="font-medium text-primary">
                    {hoveredNode.file && !hoveredNode.prompt ? "Open file → " : "Ask → "}
                  </strong>
                  {hoveredNode.file && !hoveredNode.prompt ? hoveredNode.file : hoveredPrompt}
                </span>
              </div>
            ) : null}
          </div>
        )}

        {/* Lazy-loaded @xyflow/react Interactive Whiteboard Modal */}
        {whiteboardOpen ? (
          <Suspense fallback={null}>
            <LazyFlowWhiteboardModal
              open={whiteboardOpen}
              onOpenChange={setWhiteboardOpen}
              doc={doc}
              layout={layout}
              onExportSvg={handleWhiteboardExportSvg}
              onExportPng={handleWhiteboardExportPng}
              onSend={onSend}
            />
          </Suspense>
        ) : null}
      </div>
    </MotionConfig>
  )
}
