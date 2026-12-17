declare module "@bklitui/ui/charts" {
  type Chart = import("react").ComponentType<{
    data: Record<string, unknown>[];
    xDataKey?: string;
    children: import("react").ReactNode;
  }>;
  export const BarChart: Chart, AreaChart: Chart;
  export const Bar: import("react").ComponentType<{ dataKey: string; fill: string }>,
    Area: import("react").ComponentType<{ dataKey: string; stroke: string }>;
  export const Grid: import("react").ComponentType,
    BarXAxis: import("react").ComponentType,
    ChartTooltip: import("react").ComponentType;
}
