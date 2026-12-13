import type { FlowNode, FlowNodeStatus } from "@kiko/protocol/flowchart"
import { FlowIcon } from "./icons"
import type { MeasuredNode } from "./layout/measure"
import type { ShapeGeometry } from "./layout/shapes"

function statusColor(status: FlowNodeStatus): string {
  switch (status) {
    case "ok":
      return "var(--yk-green)"
    case "running":
      return "var(--yk-tint-blue)"
    case "warn":
      return "var(--yk-tint-yellow)"
    case "fail":
      return "var(--yk-red)"
    case "idle":
      return "var(--yk-n-9)"
  }
}

export interface FlowNodeGraphicProps {
  readonly node: FlowNode
  readonly width: number
  readonly height: number
  readonly measured: MeasuredNode
  readonly geometry: ShapeGeometry
  readonly sheenId: string
}

/**
 * Shared SVG node renderer (local `[0..width, 0..height]` coordinates) used by both the inline
 * streaming SVG renderer and `@xyflow/react` custom Whiteboard nodes so both views look 1:1 identical.
 */
export function FlowNodeGraphic({
  node,
  width,
  height,
  measured,
  geometry,
  sheenId,
}: FlowNodeGraphicProps) {
  const { titleLines, subtitleLines, titleLineHeight, subtitleLineHeight } = measured
  const hasMeta = node.shape === "card" && Boolean(node.meta?.length)
  const metaHeight = hasMeta ? 10 + node.meta!.length * 18 : 0

  const titleBlockH = Math.max(1, titleLines.length) * titleLineHeight
  const subBlockH = subtitleLines.length > 0 ? 3 + subtitleLines.length * subtitleLineHeight : 0
  const totalTextH = titleBlockH + subBlockH + metaHeight

  const centerX = width / 2 + geometry.textOffsetX
  const startY = (height - totalTextH) / 2 + geometry.textOffsetY

  const showLeadDot = !node.icon && (node.shape === "pill" || Boolean(node.status))
  const hasLeadGlyph = Boolean(node.icon) || showLeadDot
  const firstTitle = titleLines[0] ?? node.title
  const approxTitleW = Math.min(width - 28, firstTitle.length * 7.2)
  const glyphOffset = hasLeadGlyph ? 9 : 0

  const firstBaselineY = startY + titleLineHeight - 4

  return (
    <g data-fc-tone={node.tone} data-fc-shape={node.shape} data-fc-placeholder={node.placeholder ? "true" : undefined}>
      {/* Main shape silhouette */}
      <path
        className="tk-flow-shape"
        d={geometry.outline}
        strokeWidth={node.placeholder ? 1 : 1.25}
        strokeDasharray={node.placeholder ? "4 3" : undefined}
        strokeLinejoin="round"
      />

      {/* Subtle Yuki top specular sheen */}
      {geometry.sheenPath ? (
        <path d={geometry.sheenPath} fill={`url(#${sheenId})`} pointerEvents="none" />
      ) : null}

      {/* Shape structural details (cylinder rim, subroutine double bars, note fold, etc.) */}
      {geometry.details.map((d, idx) => (
        <path
          key={idx}
          d={d}
          fill="none"
          stroke="var(--fc-stroke)"
          strokeWidth={1.1}
          strokeLinecap="round"
          strokeLinejoin="round"
          pointerEvents="none"
        />
      ))}

      {/* Leading icon or status/terminal dot */}
      {node.icon ? (
        <FlowIcon
          name={node.icon}
          x={Math.max(12, centerX - approxTitleW / 2 - 12)}
          y={firstBaselineY - 10.5}
          size={13}
          color="var(--fc-dot)"
        />
      ) : showLeadDot ? (
        <circle
          cx={Math.max(16, centerX - approxTitleW / 2 - 5)}
          cy={firstBaselineY - 4}
          r={3.5}
          fill={node.status ? statusColor(node.status) : "var(--fc-dot)"}
          className={node.status === "running" ? "tk-flow-status-running" : undefined}
          pointerEvents="none"
        />
      ) : null}

      {/* Title lines */}
      {titleLines.map((line, i) => (
        <text
          key={`t-${i}`}
          className="tk-flow-title"
          x={i === 0 ? centerX + glyphOffset : centerX}
          y={startY + (i + 1) * titleLineHeight - 4}
          textAnchor="middle"
          pointerEvents="none"
        >
          {line}
        </text>
      ))}

      {/* Subtitle lines */}
      {subtitleLines.map((line, i) => (
        <text
          key={`s-${i}`}
          className="tk-flow-sub"
          x={centerX}
          y={startY + titleBlockH + 3 + (i + 1) * subtitleLineHeight - 3}
          textAnchor="middle"
          pointerEvents="none"
        >
          {line}
        </text>
      ))}

      {/* Optional top-right badge pill */}
      {node.badge ? (
        <g transform={`translate(${width - Math.min(72, node.badge.length * 6.4 + 14) - 6}, 6)`} pointerEvents="none">
          <rect
            width={Math.min(72, node.badge.length * 6.4 + 12)}
            height={16}
            rx={4}
            fill="var(--fc-badge-bg)"
            stroke="var(--fc-stroke)"
            strokeWidth={0.75}
          />
          <text
            className="tk-flow-badge font-mono"
            x={Math.min(72, node.badge.length * 6.4 + 12) / 2}
            y={11.5}
            textAnchor="middle"
          >
            {node.badge.slice(0, 10)}
          </text>
        </g>
      ) : null}

      {/* Card key-value metadata rows */}
      {hasMeta ? (
        <g pointerEvents="none">
          <line
            x1={12}
            y1={startY + titleBlockH + subBlockH + 5}
            x2={width - 12}
            y2={startY + titleBlockH + subBlockH + 5}
            stroke="var(--yk-line-subtle)"
            strokeWidth={1}
          />
          {node.meta!.map((item, idx) => {
            const rowY = startY + titleBlockH + subBlockH + 20 + idx * 18
            return (
              <g key={`${item.key}-${idx}`}>
                <text className="tk-flow-meta-key" x={14} y={rowY} textAnchor="start">
                  {item.key}
                </text>
                <text className="tk-flow-meta-val font-mono" x={width - 14} y={rowY} textAnchor="end">
                  {item.value}
                </text>
              </g>
            )
          })}
        </g>
      ) : null}
    </g>
  )
}
