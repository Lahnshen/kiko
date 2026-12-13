import type { FlowShape } from "@kiko/protocol/flowchart"

export interface Point {
  readonly x: number
  readonly y: number
}

export type PortSide = "top" | "right" | "bottom" | "left"

export interface ShapeGeometry {
  /** Primary silhouette path in local coordinates `[0..w, 0..h]`. */
  readonly outline: string
  /** Optional internal structural strokes (e.g. cylinder rim, subroutine bars, page fold). */
  readonly details: readonly string[]
  /** Optional inset path for subtle Yuki top specular sheen. */
  readonly sheenPath?: string
  /** Exact boundary attachment points in local coordinates `[0..w, 0..h]`. */
  readonly ports: Readonly<Record<PortSide, Point>>
  /** Vertical offset for centering text comfortably inside asymmetric shapes (database, manual-input, etc.). */
  readonly textOffsetY: number
  /** Horizontal offset for centering text comfortably inside asymmetric shapes (queue, display, etc.). */
  readonly textOffsetX: number
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const cr = Math.min(r, w / 2, h / 2)
  return (
    `M ${x + cr} ${y} ` +
    `H ${x + w - cr} ` +
    `Q ${x + w} ${y} ${x + w} ${y + cr} ` +
    `V ${y + h - cr} ` +
    `Q ${x + w} ${y + h} ${x + w - cr} ${y + h} ` +
    `H ${x + cr} ` +
    `Q ${x} ${y + h} ${x} ${y + h - cr} ` +
    `V ${y + cr} ` +
    `Q ${x} ${y} ${x + cr} ${y} Z`
  )
}

/** Builds crisp SVG geometry + exact perimeter ports for all 21 supported flowchart shapes. */
export function buildShapeGeometry(shape: FlowShape, w: number, h: number): ShapeGeometry {
  const cx = w / 2
  const cy = h / 2
  const defaultPorts: Readonly<Record<PortSide, Point>> = {
    top: { x: cx, y: 0 },
    right: { x: w, y: cy },
    bottom: { x: cx, y: h },
    left: { x: 0, y: cy },
  }

  switch (shape) {
    case "pill": {
      const r = h / 2
      return {
        outline: roundedRectPath(0, 0, w, h, r),
        details: [],
        sheenPath: roundedRectPath(1, 1, w - 2, h - 2, Math.max(0, r - 1)),
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "decision": {
      // Soft-cornered diamond with exact vertex ports
      return {
        outline: `M ${cx} 1 L ${w - 1} ${cy} L ${cx} ${h - 1} L 1 ${cy} Z`,
        details: [],
        ports: {
          top: { x: cx, y: 1 },
          right: { x: w - 1, y: cy },
          bottom: { x: cx, y: h - 1 },
          left: { x: 1, y: cy },
        },
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "io": {
      const skew = Math.min(16, w * 0.12)
      return {
        outline: `M ${skew} 0 H ${w} L ${w - skew} ${h} H 0 Z`,
        details: [],
        ports: {
          top: { x: cx, y: 0 },
          right: { x: w - skew / 2, y: cy },
          bottom: { x: cx, y: h },
          left: { x: skew / 2, y: cy },
        },
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "subproc": {
      const inset = 12
      return {
        outline: roundedRectPath(0, 0, w, h, 7),
        details: [`M ${inset} 0.5 V ${h - 0.5}`, `M ${w - inset} 0.5 V ${h - 0.5}`],
        sheenPath: roundedRectPath(1, 1, w - 2, h - 2, 6),
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "document": {
      const waveY = h - 8
      return {
        outline:
          `M 6 0 H ${w - 6} Q ${w} 0 ${w} 6 V ${waveY} ` +
          `C ${w * 0.72} ${h - 16} ${w * 0.35} ${h + 4} 0 ${waveY - 2} ` +
          `V 6 Q 0 0 6 0 Z`,
        details: [],
        ports: {
          top: { x: cx, y: 0 },
          right: { x: w, y: cy - 3 },
          bottom: { x: cx, y: h - 5 },
          left: { x: 0, y: cy - 3 },
        },
        textOffsetX: 0,
        textOffsetY: -3,
      }
    }

    case "documents": {
      const off = 6
      const fw = w - off
      const fh = h - off
      const waveY = fh - 7
      return {
        outline:
          `M 5 ${off} H ${fw - 5} Q ${fw} ${off} ${fw} ${off + 5} V ${off + waveY} ` +
          `C ${fw * 0.72} ${h - 14} ${fw * 0.35} ${h + 3} 0 ${off + waveY - 2} ` +
          `V ${off + 5} Q 0 ${off} 5 ${off} Z`,
        details: [
          `M ${off} ${off} V 4 Q ${off} 0 ${off + 5} 0 H ${w - 5} Q ${w} 0 ${w} 5 V ${fh - 4} Q ${w} ${fh} ${fw} ${fh}`,
        ],
        ports: {
          top: { x: cx, y: 0 },
          right: { x: w, y: cy },
          bottom: { x: cx, y: h - 4 },
          left: { x: 0, y: cy + 2 },
        },
        textOffsetX: -3,
        textOffsetY: 0,
      }
    }

    case "manual": {
      const inset = Math.min(13, w * 0.1)
      return {
        outline:
          `M 6 0 H ${w - 6} Q ${w} 0 ${w - 1} 6 ` +
          `L ${w - inset} ${h - 5} Q ${w - inset - 1} ${h} ${w - inset - 6} ${h} ` +
          `H ${inset + 6} Q ${inset + 1} ${h} ${inset} ${h - 5} ` +
          `L 1 6 Q 0 0 6 0 Z`,
        details: [],
        ports: {
          top: { x: cx, y: 0 },
          right: { x: w - inset / 2, y: cy },
          bottom: { x: cx, y: h },
          left: { x: inset / 2, y: cy },
        },
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "manual-input": {
      const slant = 11
      return {
        outline: `M 0 ${slant} L ${w} 0 V ${h - 6} Q ${w} ${h} ${w - 6} ${h} H 6 Q 0 ${h} 0 ${h - 6} Z`,
        details: [],
        ports: {
          top: { x: cx, y: slant / 2 },
          right: { x: w, y: cy },
          bottom: { x: cx, y: h },
          left: { x: 0, y: cy + 3 },
        },
        textOffsetX: 0,
        textOffsetY: 4,
      }
    }

    case "prep": {
      const cut = Math.min(16, w * 0.12)
      return {
        outline: `M ${cut} 0 H ${w - cut} L ${w} ${cy} L ${w - cut} ${h} H ${cut} L 0 ${cy} Z`,
        details: [],
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "delay": {
      const r = h / 2
      const flatW = Math.max(12, w - r)
      return {
        outline: `M 6 0 H ${flatW} A ${r} ${r} 0 0 1 ${flatW} ${h} H 6 Q 0 ${h} 0 ${h - 6} V 6 Q 0 0 6 0 Z`,
        details: [],
        ports: defaultPorts,
        textOffsetX: -4,
        textOffsetY: 0,
      }
    }

    case "display": {
      const nose = Math.min(16, w * 0.11)
      const curve = Math.min(14, w * 0.1)
      return {
        outline:
          `M ${nose} 0 H ${w - curve} ` +
          `Q ${w} 0 ${w} ${cy} Q ${w} ${h} ${w - curve} ${h} ` +
          `H ${nose} L 0 ${cy} Z`,
        details: [],
        ports: defaultPorts,
        textOffsetX: 2,
        textOffsetY: 0,
      }
    }

    case "connector": {
      const r = Math.min(w, h) / 2
      return {
        outline: `M ${cx} ${cy - r} A ${r} ${r} 0 1 0 ${cx} ${cy + r} A ${r} ${r} 0 1 0 ${cx} ${cy - r} Z`,
        details: [],
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "offpage": {
      const tip = Math.min(14, h * 0.28)
      return {
        outline: `M 6 0 H ${w - 6} Q ${w} 0 ${w} 6 V ${h - tip} L ${cx} ${h} L 0 ${h - tip} V 6 Q 0 0 6 0 Z`,
        details: [],
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: -4,
      }
    }

    case "database": {
      const ry = Math.min(10, h * 0.18)
      const rx = w / 2
      return {
        outline:
          `M 0 ${ry} ` +
          `A ${rx} ${ry} 0 0 1 ${w} ${ry} ` +
          `V ${h - ry} ` +
          `A ${rx} ${ry} 0 0 1 0 ${h - ry} Z`,
        details: [`M 0 ${ry} A ${rx} ${ry} 0 0 0 ${w} ${ry}`],
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: Math.round(ry * 0.6),
      }
    }

    case "queue": {
      const rx = Math.min(10, w * 0.08)
      const ry = h / 2
      return {
        outline:
          `M ${rx} 0 H ${w - rx} ` +
          `A ${rx} ${ry} 0 0 1 ${w - rx} ${h} ` +
          `H ${rx} ` +
          `A ${rx} ${ry} 0 0 1 ${rx} 0 Z`,
        details: [`M ${w - rx} 0 A ${rx} ${ry} 0 0 0 ${w - rx} ${h}`],
        ports: defaultPorts,
        textOffsetX: -Math.round(rx * 0.5),
        textOffsetY: 0,
      }
    }

    case "storage": {
      const bow = Math.min(14, w * 0.1)
      return {
        outline:
          `M ${bow} 0 H ${w - 4} Q ${w - bow} ${cy} ${w - 4} ${h} ` +
          `H ${bow} Q 0 ${cy} ${bow} 0 Z`,
        details: [],
        ports: {
          top: { x: cx, y: 0 },
          right: { x: w - bow * 0.65, y: cy },
          bottom: { x: cx, y: h },
          left: { x: bow * 0.5, y: cy },
        },
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "cloud": {
      // Smooth symmetric geometric cloud scaled cleanly to (w, h)
      const sx = (p: number) => Number((p * w).toFixed(1))
      const sy = (p: number) => Number((p * h).toFixed(1))
      const outline =
        `M ${sx(0.22)} ${sy(0.86)} ` +
        `H ${sx(0.80)} ` +
        `C ${sx(0.94)} ${sy(0.86)} ${sx(1.0)} ${sy(0.72)} ${sx(0.98)} ${sy(0.56)} ` +
        `C ${sx(0.96)} ${sy(0.42)} ${sx(0.86)} ${sy(0.34)} ${sx(0.76)} ${sy(0.34)} ` +
        `C ${sx(0.73)} ${sy(0.14)} ${sx(0.56)} ${sy(0.03)} ${sx(0.40)} ${sy(0.08)} ` +
        `C ${sx(0.26)} ${sy(0.12)} ${sx(0.19)} ${sy(0.26)} ${sx(0.19)} ${sy(0.38)} ` +
        `C ${sx(0.07)} ${sy(0.40)} ${sx(0.0)} ${sy(0.52)} ${sx(0.02)} ${sy(0.66)} ` +
        `C ${sx(0.04)} ${sy(0.79)} ${sx(0.12)} ${sy(0.86)} ${sx(0.22)} ${sy(0.86)} Z`
      return {
        outline,
        details: [],
        ports: {
          top: { x: cx, y: sy(0.08) },
          right: { x: sx(0.98), y: sy(0.58) },
          bottom: { x: cx, y: sy(0.86) },
          left: { x: sx(0.02), y: sy(0.60) },
        },
        textOffsetX: 0,
        textOffsetY: 4,
      }
    }

    case "note": {
      const fold = 12
      return {
        outline:
          `M 5 0 H ${w - fold} L ${w} ${fold} V ${h - 5} ` +
          `Q ${w} ${h} ${w - 5} ${h} H 5 Q 0 ${h} 0 ${h - 5} V 5 Q 0 0 5 0 Z`,
        details: [`M ${w - fold} 0 V ${fold} H ${w}`],
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "actor": {
      return {
        outline: roundedRectPath(0, 0, w, h, 10),
        details: [],
        sheenPath: roundedRectPath(1, 1, w - 2, h - 2, 9),
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "card": {
      return {
        outline: roundedRectPath(0, 0, w, h, 9),
        details: [],
        sheenPath: roundedRectPath(1, 1, w - 2, h - 2, 8),
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }

    case "process":
    default: {
      return {
        outline: roundedRectPath(0, 0, w, h, 8),
        details: [],
        sheenPath: roundedRectPath(1, 1, w - 2, h - 2, 7),
        ports: defaultPorts,
        textOffsetX: 0,
        textOffsetY: 0,
      }
    }
  }
}
