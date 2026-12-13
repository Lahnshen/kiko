import { cssKey, getColorsCount, indicatorBackground, type ChartConfig } from "./echarts-chart.js"
import type { CSSProperties } from "preact/compat"

export type LegendVariant =
  | "square"
  | "circle"
  | "circle-outline"
  | "rounded-square"
  | "rounded-square-outline"
  | "vertical-bar"
  | "horizontal-bar"

export function legendFillStyle(key: string, colorsCount: number): CSSProperties {
  if (colorsCount <= 1) return { backgroundColor: `var(--color-${cssKey(key)}-0)` }
  return { background: indicatorBackground(key, colorsCount) }
}

export function legendOutlineStyle(key: string, colorsCount: number): CSSProperties {
  const mask: CSSProperties = {
    WebkitMask: "linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)",
    WebkitMaskComposite: "xor",
    mask: "linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)",
    maskComposite: "exclude",
  }
  return { ...legendFillStyle(key, colorsCount), ...mask }
}

export function LegendIndicator({
  variant,
  dataKey,
  colorsCount,
}: {
  variant: LegendVariant
  dataKey: string
  colorsCount: number
}) {
  const fill = legendFillStyle(dataKey, colorsCount)
  const outline = legendOutlineStyle(dataKey, colorsCount)

  switch (variant) {
    case "square":
      return <div className="yk-chart-ind yk-chart-ind-square" style={fill} />
    case "circle":
      return <div className="yk-chart-ind yk-chart-ind-circle" style={fill} />
    case "circle-outline":
      return <div className="yk-chart-ind yk-chart-ind-circle-outline" style={outline} />
    case "vertical-bar":
      return <div className="yk-chart-ind yk-chart-ind-vbar" style={fill} />
    case "horizontal-bar":
      return <div className="yk-chart-ind yk-chart-ind-hbar" style={fill} />
    case "rounded-square-outline":
      return <div className="yk-chart-ind yk-chart-ind-rsquare-outline" style={outline} />
    case "rounded-square":
    default:
      return <div className="yk-chart-ind yk-chart-ind-rsquare" style={fill} />
  }
}

type LegendOverlayProps = {
  seriesKeys: string[]
  config: ChartConfig
  variant: LegendVariant
  align: "left" | "center" | "right"
  verticalAlign: "top" | "middle" | "bottom"
  selectedKey: string | null
  hoveredKey: string | null
  isClickable: boolean
  onToggle: (key: string) => void
  style: CSSProperties
}

export function LegendOverlay({
  seriesKeys,
  config,
  variant,
  align,
  selectedKey,
  hoveredKey,
  isClickable,
  onToggle,
  style,
}: LegendOverlayProps) {
  const alignClass =
    align === "left"
      ? "yk-chart-justify-start"
      : align === "center"
        ? "yk-chart-justify-center"
        : "yk-chart-justify-end"

  return (
    <div style={style} className={`yk-chart-legend ${alignClass}`}>
      {seriesKeys.map((key) => {
        const item = config[key]
        const colorsCount = item ? getColorsCount(item) : 1
        const isSelected =
          (selectedKey === null || selectedKey === key) &&
          (hoveredKey === null || hoveredKey === key)
        return (
          <div
            key={key}
            className={`yk-chart-legend-item${!isSelected ? " yk-chart-dim" : ""}${isClickable ? " yk-chart-clickable" : ""}`}
            onClick={() => {
              if (isClickable) onToggle(key)
            }}
          >
            <LegendIndicator variant={variant} dataKey={key} colorsCount={colorsCount} />
            <span>{item?.label ?? key}</span>
          </div>
        )
      })}
    </div>
  )
}
