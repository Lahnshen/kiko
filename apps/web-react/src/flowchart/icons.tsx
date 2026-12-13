import type { FlowIconName } from "@kiko/protocol/flowchart"

/**
 * Curated 16x16 stroke-only SVG icon paths used inside flowchart nodes.
 * Kept self-contained as raw path primitives so exported SVG/PNG files stay 100% standalone.
 */
const FLOW_ICON_PATHS: Readonly<Record<FlowIconName, readonly string[]>> = {
  play: ["M 5 3.5 L 12.5 8 L 5 12.5 Z"],
  check: ["M 3.2 8.4 L 6.4 11.5 L 12.8 4.8"],
  x: ["M 4 4 L 12 12", "M 12 4 L 4 12"],
  alert: ["M 8 2.5 L 14 13 H 2 Z", "M 8 6.5 V 9.5", "M 8 11.4 V 11.6"],
  bug: [
    "M 5.5 6.5 C 5.5 5 6.6 4 8 4 C 9.4 4 10.5 5 10.5 6.5 V 10.2 C 10.5 11.8 9.4 13 8 13 C 6.6 13 5.5 11.8 5.5 10.2 Z",
    "M 6 4.4 L 4.5 2.8",
    "M 10 4.4 L 11.5 2.8",
    "M 3 7.5 H 5.5",
    "M 10.5 7.5 H 13",
    "M 3.2 10.5 L 5.5 10",
    "M 12.8 10.5 L 10.5 10",
  ],
  code: ["M 5.5 4.8 L 2.2 8 L 5.5 11.2", "M 10.5 4.8 L 13.8 8 L 10.5 11.2", "M 9 3.5 L 7 12.5"],
  database: [
    "M 3 4.5 C 3 3.4 5.2 2.5 8 2.5 C 10.8 2.5 13 3.4 13 4.5 C 13 5.6 10.8 6.5 8 6.5 C 5.2 6.5 3 5.6 3 4.5 Z",
    "M 3 4.5 V 11.5 C 3 12.6 5.2 13.5 8 13.5 C 10.8 13.5 13 12.6 13 11.5 V 4.5",
    "M 3 8 C 3 9.1 5.2 10 8 10 C 10.8 10 13 9.1 13 8",
  ],
  cloud: ["M 4.5 12 H 11.8 C 13.2 12 14.2 11 14.2 9.6 C 14.2 8.3 13.2 7.3 11.9 7.2 C 11.5 5 9.7 3.5 7.5 3.5 C 5.2 3.5 3.4 5.2 3.3 7.4 C 2.3 7.8 1.8 8.7 1.8 9.7 C 1.8 11 2.9 12 4.5 12 Z"],
  server: [
    "M 2.5 3.5 H 13.5 V 7 H 2.5 Z",
    "M 2.5 9 H 13.5 V 12.5 H 2.5 Z",
    "M 4.5 5.25 H 4.7",
    "M 4.5 10.75 H 4.7",
  ],
  queue: [
    "M 2.5 5 H 13.5",
    "M 2.5 11 H 13.5",
    "M 5 5 V 11",
    "M 8 5 V 11",
    "M 11 5 V 11",
  ],
  user: [
    "M 8 7.5 C 9.4 7.5 10.5 6.4 10.5 5 C 10.5 3.6 9.4 2.5 8 2.5 C 6.6 2.5 5.5 3.6 5.5 5 C 5.5 6.4 6.6 7.5 8 7.5 Z",
    "M 3 13.2 C 3.5 10.8 5.5 9.5 8 9.5 C 10.5 9.5 12.5 10.8 13 13.2",
  ],
  bot: [
    "M 3 6 H 13 V 12.5 H 3 Z",
    "M 8 3 V 6",
    "M 6 9 H 6.2",
    "M 9.8 9 H 10",
    "M 1.5 9 H 3",
    "M 13 9 H 14.5",
  ],
  mail: ["M 2.5 4 H 13.5 V 12 H 2.5 Z", "M 2.8 4.4 L 8 8.6 L 13.2 4.4"],
  lock: ["M 4 7.5 H 12 V 13 H 4 Z", "M 5.5 7.5 V 5.5 C 5.5 4.1 6.6 3 8 3 C 9.4 3 10.5 4.1 10.5 5.5 V 7.5"],
  key: [
    "M 6.2 8.2 C 7.7 8.2 9 7 9 5.5 C 9 4 7.7 2.8 6.2 2.8 C 4.7 2.8 3.5 4 3.5 5.5 C 3.5 7 4.7 8.2 6.2 8.2 Z",
    "M 8.2 7.5 L 13.2 12.5",
    "M 11 10.3 L 12.5 8.8",
  ],
  search: [
    "M 7.2 11.4 C 9.5 11.4 11.4 9.5 11.4 7.2 C 11.4 4.9 9.5 3 7.2 3 C 4.9 3 3 4.9 3 7.2 C 3 9.5 4.9 11.4 7.2 11.4 Z",
    "M 10.3 10.3 L 13.4 13.4",
  ],
  file: ["M 4 2.5 H 9.5 L 12.5 5.5 V 13.5 H 4 Z", "M 9.5 2.5 V 5.5 H 12.5"],
  folder: ["M 2.5 4.2 H 6.5 L 7.8 5.8 H 13.5 V 12.5 H 2.5 Z"],
  git: [
    "M 4.5 4.5 A 1.5 1.5 0 1 0 4.5 4.49 Z",
    "M 4.5 11.5 A 1.5 1.5 0 1 0 4.5 11.49 Z",
    "M 11.5 6.5 A 1.5 1.5 0 1 0 11.5 6.49 Z",
    "M 4.5 6 V 10",
    "M 11.5 8 C 11.5 10.2 9.2 11.5 6 11.5",
  ],
  terminal: ["M 2.5 3.5 H 13.5 V 12.5 H 2.5 Z", "M 5 6.5 L 7.2 8.2 L 5 9.9", "M 8.5 10 H 11"],
  clock: [
    "M 8 13.5 A 5.5 5.5 0 1 0 8 2.5 A 5.5 5.5 0 1 0 8 13.5 Z",
    "M 8 5 V 8.2 L 10.2 9.5",
  ],
  bolt: ["M 8.8 2.2 L 3.8 8.8 H 7.8 L 7.2 13.8 L 12.2 7.2 H 8.2 Z"],
  globe: [
    "M 8 13.5 A 5.5 5.5 0 1 0 8 2.5 A 5.5 5.5 0 1 0 8 13.5 Z",
    "M 2.6 8 H 13.4",
    "M 8 2.5 C 9.8 4.4 9.8 11.6 8 13.5 C 6.2 11.6 6.2 4.4 8 2.5 Z",
  ],
  sparkles: [
    "M 8 2 L 9.4 6.2 L 13.6 7.6 L 9.4 9 L 8 13.2 L 6.6 9 L 2.4 7.6 L 6.6 6.2 Z",
    "M 12.5 2.5 V 4.5",
    "M 11.5 3.5 H 13.5",
  ],
}

export function FlowIcon({
  name,
  x,
  y,
  size = 13,
  color,
}: {
  readonly name: FlowIconName
  readonly x: number
  readonly y: number
  readonly size?: number
  readonly color: string
}) {
  const paths = FLOW_ICON_PATHS[name]
  const scale = size / 16
  return (
    <g
      transform={`translate(${x}, ${y}) scale(${scale})`}
      fill="none"
      stroke={color}
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      pointerEvents="none"
    >
      {paths.map((d, idx) => (
        <path key={idx} d={d} />
      ))}
    </g>
  )
}
