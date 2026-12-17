import {
  Badge,
  Button,
  Grid,
  Inline,
  ListGroup,
  Separator,
  Stack,
  StatusChip,
  Surface,
  style,
} from "@tempoxyz/ds";
import { ArrowRight } from "@tempoxyz/ds/icons";
import { SectionIntro } from "../components/DemoBlock";

export type SectionId =
  | "overview"
  | "layout"
  | "forms"
  | "overlays"
  | "data"
  | "icons"
  | "packs"
  | "document"
  | "backend"
  | "playground";

const statValue = style({ typography: "value.v2", color: "content.primary" });
const statLabel = style({ typography: "mono.m1", color: "content.secondary" });
const bodyMuted = style({ typography: "body.b2", color: "content.secondary", margin: "0" });

const SECTIONS: readonly {
  readonly id: SectionId;
  readonly title: string;
  readonly count: string;
  readonly summary: string;
}[] = [
  {
    id: "layout",
    title: "Layout & Shells",
    count: "14 primitives",
    summary:
      "Container, AppShell, AdminShell, Stack, Inline, Grid, Inset, Separator, Surface, Tabs, Accordion, ListGroup, Breadcrumbs, Frame.",
  },
  {
    id: "forms",
    title: "Forms & Inputs",
    count: "23 controls",
    summary:
      "Buttons, TextInput, Textarea, NumberField, OtpField, Select, Combobox, Autocomplete, Checkbox, Radio, Choicebox, Switch, Slider, Calendar, DatePicker.",
  },
  {
    id: "overlays",
    title: "Overlays & Feedback",
    count: "18 components",
    summary:
      "Dialog, AlertDialog, Drawer, Popover, Menu, Tooltip, Toast, Spotlight, Alert, Banner, Callout, Empty, Progress, Skeleton, Spinner, Stepper, Pagination.",
  },
  {
    id: "data",
    title: "Data, Status & Charts",
    count: "17 + Recharts",
    summary:
      "Table, BarChart, Gauge, SplitBar, Badge, StatusChip, StatusIndicator, StatusRow, Avatar, IconTile, Code, Snippet, Kbd, SecretValue, Qr, Visual, Recharts.",
  },
  {
    id: "icons",
    title: "Icons (@tempoxyz/ds/icons)",
    count: "301 icons",
    summary: "Searchable catalog of every 1em SVG icon in the runtime with one-click copy.",
  },
  {
    id: "packs",
    title: "Lazy Client Packs",
    count: "26 packs",
    summary:
      "Zero bytes until imported: virtualized 10k lists, TanStack Table/Query, dnd-kit, cmdk, resizable panes, marked+DOMPurify, minisearch, zod, zustand, immer, motion/mini, more.",
  },
  {
    id: "document",
    title: "Document Mode",
    count: "3 templates + linter",
    summary:
      "Plain semantic HTML briefs, essays, and posts styled by TDS Document Mode with sidenotes, figures, charts, syntax highlighting, and live Document.lint.",
  },
  {
    id: "backend",
    title: "Backend & Runtime",
    count: "Full-stack DO",
    summary:
      "rou3+ufo router, isolated per-app TockActorDO SQLite & KV, wire-secret egress, Hibernatable WebSockets & SSE, signed webhooks, cron, push, events, MCP, share links.",
  },
  {
    id: "playground",
    title: "Live Playground",
    count: "TSX + HTML",
    summary:
      "Write Product TSX or Document HTML, compile live in the browser against /slate-runtime/v2/*, switch Desktop/Mobile & Light/Dark, and inspect errors.",
  },
];

export function OverviewSection({
  onNavigate,
  iconCount,
}: {
  readonly onNavigate: (id: SectionId) => void;
  readonly iconCount: number;
}) {
  return (
    <Stack gap="24">
      <SectionIntro
        title="Slate Runtime & TDS Workbench"
        badge="artifacts.kiko.works · Isolated"
        description="Standalone showcase and interactive playground running on the exact /slate-runtime/v2/* runtime that powers published artifacts — completely separate from app.kiko.works and Tock."
      />

      <Grid fit="small" gap="16">
        <Surface size="medium">
          <Stack gap="4">
            <span {...statLabel()}>TDS WEB + ADMIN</span>
            <span {...statValue()}>75</span>
            <p {...bodyMuted()}>Curated @tempoxyz/ds components</p>
          </Stack>
        </Surface>
        <Surface size="medium">
          <Stack gap="4">
            <span {...statLabel()}>ICONS</span>
            <span {...statValue()}>{iconCount}</span>
            <p {...bodyMuted()}>@tempoxyz/ds/icons SVG set</p>
          </Stack>
        </Surface>
        <Surface size="medium">
          <Stack gap="4">
            <span {...statLabel()}>LAZY CLIENT PACKS</span>
            <span {...statValue()}>26</span>
            <p {...bodyMuted()}>On-demand ESM import-map packs</p>
          </Stack>
        </Surface>
        <Surface size="medium">
          <Stack gap="4">
            <span {...statLabel()}>SERVER PACKS</span>
            <span {...statValue()}>6</span>
            <p {...bodyMuted()}>rou3, ufo, valibot, defu, es-toolkit, sql</p>
          </Stack>
        </Surface>
      </Grid>

      <Grid fit="large" gap="16">
        <Surface size="medium">
          <Stack gap="12">
            <Inline align="center" justify="between">
              <Surface.Title>Product Mode (app.tsx + server.ts)</Surface.Title>
              <StatusChip intent="positive" size="small">
                Interactive Apps
              </StatusChip>
            </Inline>
            <p {...bodyMuted()}>
              React 19 + @tempoxyz/ds + Recharts + 26 lazy utility packs, paired with an optional
              QuickJS server.ts backed by per-app Durable Object SQLite, KV, WebSockets, SSE,
              webhooks, cron, and MCP.
            </p>
            <Inline gap="8" wrap>
              <Badge size="small" variant="outlined">
                tds.css + official zyzz.js
              </Badge>
              <Badge size="small" variant="outlined">
                Import map · 0 bundler step
              </Badge>
              <Badge size="small" variant="outlined">
                Direct a-&lt;slug&gt;.kiko.works
              </Badge>
            </Inline>
          </Stack>
        </Surface>

        <Surface size="medium">
          <Stack gap="12">
            <Inline align="center" justify="between">
              <Surface.Title>Document Mode (index.html)</Surface.Title>
              <StatusChip intent="neutral" size="small">
                Reports &amp; Briefs
              </StatusChip>
            </Inline>
            <p {...bodyMuted()}>
              Zero-JS semantic HTML essays, briefs, and posts styled by TDS Document Mode
              (document.css + script.js + highlight.js) with sidenotes, figure KPI strips, SVG
              charts, and strict Document.lint validation.
            </p>
            <Inline gap="8" wrap>
              <Badge size="small" variant="outlined">
                essay · brief · post
              </Badge>
              <Badge size="small" variant="outlined">
                Zero external links
              </Badge>
              <Badge size="small" variant="outlined">
                Zero-wake R2 edge cache
              </Badge>
            </Inline>
          </Stack>
        </Surface>
      </Grid>

      <Separator />

      <Stack gap="12">
        <ListGroup.Heading>Explore every capability</ListGroup.Heading>
        <Grid fit="medium" gap="16">
          {SECTIONS.map((section) => (
            <Surface key={section.id} size="medium">
              <Stack gap="12">
                <Inline align="center" justify="between" gap="8">
                  <Surface.Title>{section.title}</Surface.Title>
                  <Badge size="small" variant="outlined">
                    {section.id === "icons" ? `${iconCount} icons` : section.count}
                  </Badge>
                </Inline>
                <p {...bodyMuted()}>{section.summary}</p>
                <Inline justify="start">
                  <Button
                    size="small"
                    variant="secondary"
                    onClick={() => onNavigate(section.id)}
                  >
                    Open
                    <ArrowRight />
                  </Button>
                </Inline>
              </Stack>
            </Surface>
          ))}
        </Grid>
      </Stack>
    </Stack>
  );
}
