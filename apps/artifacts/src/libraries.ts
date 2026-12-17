export const libraries = {
  "@bklitui/ui/charts": "bklit",
  "@kiko/amicro": "amicro",
  vaul: "vaul",
  sonner: "sonner",
} as const;
export const preferred: Record<string, string> = {
  "@bklitui/ui/charts":
    'BarChart, Bar, Grid, BarXAxis, BarYAxis, ChartTooltip | <BarChart data={rows} xDataKey="name"><Grid/><Bar dataKey="value" fill="#624ce0"/><BarXAxis/><ChartTooltip/></BarChart>. For time series use AreaChart with Area or LineChart with Line and date: Date values. Also PieChart, RadarChart, SankeyChart, HeatmapChart, ScatterChart, GanttChart and CandlestickChart.',
  cmdk: "Command | <Command><Command.Input/><Command.List><Command.Empty>No matches</Command.Empty><Command.Item onSelect={run}>Run</Command.Item></Command.List></Command>",
  vaul: "Drawer | Drawer.Root > Drawer.Trigger + Drawer.Portal > Drawer.Overlay + Drawer.Content > Drawer.Title, Drawer.Description, Drawer.Close. Style the fixed drawer and overlay.",
  sonner:
    "Toaster, toast | Mount one <Toaster/>. Call toast.success(message) or toast.error(message).",
  "@kiko/amicro":
    "FadeUp, FadeDown, FadeIn, ScaleIn, SlideLeft, SlideRight, ZoomIn, BlurText, WordReveal, TiltCard, ScrollReveal, PageTransition | <FadeUp duration={0.35}>…</FadeUp> or <BlurText text={title}/>. Respect prefers-reduced-motion.",
  "@tempoxyz/ds":
    "AppShell, SidebarMenu | AppShell.Root > AppShell.Sidebar > AppShell.SidebarHeader, AppShell.SidebarBody > SidebarMenu.Root > SidebarMenu.Group > SidebarMenu.Item. Use AppShell.Main for content.",
};
