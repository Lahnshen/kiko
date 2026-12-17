import { useState } from "react";
import {
  Avatar,
  Badge,
  BarChart,
  Code,
  Gauge,
  Grid,
  IconTile,
  Inline,
  Kbd,
  SecretValue,
  Snippet,
  Spinner,
  SplitBar,
  Stack,
  StatusChip,
  StatusIndicator,
  StatusRow,
  Table,
  Visual,
} from "@tempoxyz/ds";
import { Check, Server } from "@tempoxyz/ds/icons";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from "recharts";
import { DemoCard, SectionIntro } from "../components/DemoBlock";

const BAR_DATA = [
  { day: "Mon", product: 14, document: 6 },
  { day: "Tue", product: 22, document: 9 },
  { day: "Wed", product: 18, document: 12 },
  { day: "Thu", product: 29, document: 15 },
  { day: "Fri", product: 34, document: 11 },
];

const AREA_DATA = [
  { label: "W1", p50: 18, p95: 42 },
  { label: "W2", p50: 15, p95: 36 },
  { label: "W3", p50: 14, p95: 31 },
  { label: "W4", p50: 12, p95: 27 },
  { label: "W5", p50: 11, p95: 24 },
];

interface RowItem {
  readonly name: string;
  readonly surface: string;
  readonly status: "live" | "building";
  readonly p95Ms: number;
}

const ROWS: readonly RowItem[] = [
  { name: "Launch Tracker", surface: "Product + SQLite", status: "live", p95Ms: 22 },
  { name: "Q4 Executive Brief", surface: "Document Mode", status: "live", p95Ms: 8 },
  { name: "Ops Webhook Relay", surface: "Product + Cron", status: "building", p95Ms: 31 },
];

export function DataSection() {
  const [sortAsc, setSortAsc] = useState(true);
  const sorted = [...ROWS].sort((a, b) => (sortAsc ? a.p95Ms - b.p95Ms : b.p95Ms - a.p95Ms));

  return (
    <Stack gap="24">
      <SectionIntro
        title="Data, Status & Charts"
        badge="17 TDS Components + Recharts"
        description="Tables with sortable columns, native TDS BarChart / Gauge / SplitBar, full Recharts integration, status indicators, avatars, QR codes, secret reveal fields, and code snippets."
      />

      <DemoCard
        title="Table with SortButton & Subtitle"
        tag="<Table / Head / Body / Row / Cell / SortButton>"
        snippet={`<Table><Table.Head>...</Table.Head><Table.Body>...</Table.Body></Table>`}
      >
        <Table>
          <Table.Caption>Published Slate artifacts</Table.Caption>
          <Table.Head>
            <Table.Row>
              <Table.HeaderCell>Artifact</Table.HeaderCell>
              <Table.HeaderCell>Status</Table.HeaderCell>
              <Table.HeaderCell aria-sort={sortAsc ? "ascending" : "descending"}>
                <Table.SortButton onClick={() => setSortAsc((v) => !v)}>Edge p95</Table.SortButton>
              </Table.HeaderCell>
            </Table.Row>
          </Table.Head>
          <Table.Body>
            {sorted.map((row) => (
              <Table.Row key={row.name}>
                <Table.Cell>
                  {row.name}
                  <Table.Subtitle>{row.surface}</Table.Subtitle>
                </Table.Cell>
                <Table.Cell>
                  <StatusChip
                    intent={row.status === "live" ? "positive" : "warning"}
                    size="small"
                  >
                    {row.status === "live" ? "Live" : "Syncing"}
                  </StatusChip>
                </Table.Cell>
                <Table.Cell>{row.p95Ms} ms</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </DemoCard>

      <Grid fit="large" gap="16">
        <DemoCard
          title="TDS BarChart"
          tag="<BarChart data index series />"
          snippet={`<BarChart aria-label="Publishes" data={data} index="day" series={[...]} />`}
        >
          <BarChart
            aria-label="Published artifacts by day"
            data={BAR_DATA}
            index="day"
            series={[
              { color: "#e55330", key: "product", label: "Product" },
              { color: "#111111", key: "document", label: "Document" },
            ]}
          />
        </DemoCard>

        <DemoCard
          title="Recharts (AreaChart / LineChart / PieChart)"
          tag="import { ... } from 'recharts'"
          description="Full Recharts 3.10 is prebuilt into /slate-runtime/v2/recharts.js and shared across every Product app."
          snippet={`import { ResponsiveContainer, AreaChart, Area } from "recharts";`}
        >
          <div style={{ width: "100%", height: 220 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={AREA_DATA}>
                <CartesianGrid strokeDasharray="3 3" opacity={0.2} />
                <XAxis dataKey="label" fontSize={12} />
                <YAxis fontSize={12} unit="ms" />
                <RechartsTooltip />
                <Area
                  type="monotone"
                  dataKey="p95"
                  stroke="#e55330"
                  fill="#e55330"
                  fillOpacity={0.14}
                />
                <Area
                  type="monotone"
                  dataKey="p50"
                  stroke="#111111"
                  fill="#111111"
                  fillOpacity={0.08}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Gauge & SplitBar"
          tag="<Gauge value showValue /> / <SplitBar items />"
          snippet={`<Gauge aria-label="Quota" showValue value={72} />`}
        >
          <Stack gap="16">
            <Inline gap="24" align="center" wrap>
              <Gauge aria-label="DO storage used" showValue value={28} />
              <Gauge aria-label="Cache hit rate" showValue value={94} />
            </Inline>
            <SplitBar
              items={[
                { label: "Product apps", text: "72%", value: 72 },
                { label: "Document briefs", text: "28%", value: 28 },
              ]}
            />
          </Stack>
        </DemoCard>

        <DemoCard
          title="Badges, StatusChip, StatusIndicator & StatusRow"
          tag="<Badge> / <StatusChip> / <StatusIndicator> / <StatusRow>"
          snippet={`<StatusIndicator intent="positive">Operational</StatusIndicator>`}
        >
          <Stack gap="16">
            <Inline gap="8" wrap align="center">
              <Badge>Default</Badge>
              <Badge size="small" variant="outlined">
                Outlined
              </Badge>
              <StatusChip intent="positive">Live</StatusChip>
              <StatusChip intent="warning">Pending</StatusChip>
              <StatusChip loading size="small">
                Deploying
              </StatusChip>
              <StatusIndicator intent="positive">All systems operational</StatusIndicator>
            </Inline>
            <StatusRow>
              <StatusRow.Icon>
                <Spinner />
              </StatusRow.Icon>
              <StatusRow.Content>
                <StatusRow.Title>Syncing edge cache</StatusRow.Title>
                <StatusRow.Description>Propagating across Cloudflare POPs.</StatusRow.Description>
              </StatusRow.Content>
              <StatusChip intent="neutral" size="small">
                Active
              </StatusChip>
            </StatusRow>
          </Stack>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Avatar, IconTile, Code, Kbd, Snippet & SecretValue"
          tag="Identity & developer primitives"
        >
          <Stack gap="16">
            <Inline gap="12" align="center" wrap>
              <Avatar size="32">
                <Avatar.Fallback>KB</Avatar.Fallback>
              </Avatar>
              <Avatar size="40">
                <Avatar.Fallback>
                  <Server />
                </Avatar.Fallback>
              </Avatar>
              <IconTile intent="positive">
                <Check />
              </IconTile>
              <Code>a-launch-tracker.kiko.works</Code>
              <Kbd>⌘K</Kbd>
            </Inline>
            <Snippet>bun run --cwd apps/artifacts dev</Snippet>
            <SecretValue label="Delegated MCP token" value="sltd_example_9f8a7b6c5d4e3f2a" />
          </Stack>
        </DemoCard>

        <DemoCard
          title="Visual"
          tag="<Visual kind='passkey|...'>"
          description="Built-in TDS editorial spot illustrations with optional chip overlays."
          snippet={`<Visual kind="passkey"><Visual.Chip>Isolated origin</Visual.Chip></Visual>`}
        >
          <Inline gap="24" align="center" wrap>
            <Visual kind="passkey">
              <Visual.Chip>Isolated origin</Visual.Chip>
            </Visual>
          </Inline>
        </DemoCard>
      </Grid>
    </Stack>
  );
}
