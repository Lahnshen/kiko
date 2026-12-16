#!/usr/bin/env bun
/**
 * End-to-end visual verification for both Slate v2 surfaces:
 *   1. Document Mode executive brief (q4-launch-brief)
 *   2. Product Mode full-stack TDS Release Tracker (launch-tracker)
 *
 * Runs the real Slate validator/compiler (`validateSlateBundle`), real HTML shells
 * (`buildDocumentHtml` / `buildProductHtml`), real prebuilt `/slate-runtime/v2/` assets,
 * real compiled server handler (`runSlateFetch` inside the Djs sandbox with in-memory SQL),
 * and captures Chromium Playwright screenshots at desktop and mobile viewports.
 */
import { plugin } from "bun";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { validateSlateBundle } from "../apps/server/src/slate/validator";
import { lint as lintDocument } from "../packages/slate-runtime/src/document-lint";
import { buildDocumentHtml, buildProductHtml } from "../packages/slate-runtime/src/html-shell";

// Bun resolves an imported .wasm to a file path; compile it to a WebAssembly.Module so the real
// QuickJS sandbox used by runSlateFetch works unchanged under Bun.
plugin({
  name: "verify-slate-visual-wasm",
  setup(build) {
    build.onLoad({ filter: /\.wasm$/ }, async (args: { path: string }) => {
      const module = await WebAssembly.compile(await Bun.file(args.path).arrayBuffer());
      return { exports: { default: module }, loader: "object" };
    });
  },
});

const ROOT = resolve(import.meta.dir, "..");
const RUNTIME_DIR = join(ROOT, "apps/web/public/slate-runtime/v2");
const SCREENSHOT_DIR =
  "/home/ubuntu/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/7ed759cd-cf44-4bf5-8e9c-77f95d31d069/scratch/slate-visual";

// ---------------------------------------------------------------------------
// Fixture 1: Document Mode executive brief (q4-launch-brief)
// Uses only classes from the real document.css / Document.lint contract.
// ---------------------------------------------------------------------------
const DOC_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Q4 Launch Brief: Slate Surfaces</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@tempoxyz/ds@9.9.20261215214451/dist/document/document.css">
  <script defer src="https://cdn.jsdelivr.net/npm/@tempoxyz/ds@9.9.20261215214451/dist/document/script.js"></script>
</head>
<body>
<div class="brief">
  <header>
    <h1>Q4 Launch Brief: Slate Surfaces</h1>
    <p class="dek">Launch readiness for Tempo Slate Document and Product surfaces ahead of the 18 December release window.</p>
    <p class="byline">Launch Operations · 16 December 2026 · 6 min read</p>
  </header>
  <article class="doc" data-template="brief">
    <h2 id="readiness">Readiness at a glance</h2>
    <p>Slate v2 is ready for staged rollout. The compiler, validator, and prebuilt runtime pass end-to-end checks on both surfaces, with one operational watch item around pilot support capacity.<span class="sn"><small>End-to-end smoke runs covered 12 browser profiles across desktop and mobile viewports on 15 December.</small></span></p>
    <dl class="figures">
      <div>
        <dt>Pilot workspaces</dt>
        <dd>1,840</dd>
        <dd><b>+24%</b> since October</dd>
      </div>
      <div>
        <dt>Validation pass rate</dt>
        <dd>100%</dd>
        <dd><b>0 errors</b> across both surfaces</dd>
      </div>
      <div>
        <dt>Launch confidence</dt>
        <dd>High</dd>
        <dd><b>One</b> watch item open</dd>
      </div>
    </dl>
    <h2 id="decision">Decision requested</h2>
    <p>Approve the staged rollout plan below and confirm the support rota for the first ten days after launch. <span class="status">On track</span></p>
    <table class="kv">
      <tbody>
        <tr><th scope="row">Approver</th><td>Platform Leadership</td></tr>
        <tr><th scope="row">Decision by</th><td>17 December 2026, 17:00 UTC</td></tr>
        <tr><th scope="row">Rollout</th><td>10% pilot cohort, then 50%, then general availability</td></tr>
      </tbody>
    </table>
    <h2 id="signals">What the launch data says</h2>
    <p>Document authors ship faster when the shell stays out of the way. Brief templates now account for most published documents, and Product Mode apps are onboarding with a single <code>app.tsx</code> entry point.</p>
    <figure class="chart l-page" data-series="2">
      <ul class="chart-key">
        <li><span class="swatch" aria-hidden="true"></span>Active workspaces</li>
        <li><span class="swatch fill-quiet" aria-hidden="true"></span>Published apps</li>
      </ul>
      <div class="chart-scroll" role="region" tabindex="0" aria-label="Weekly pilot activations and published apps">
        <div class="chart-plot" style="--bars: 8">
          <svg role="img" aria-label="Weekly pilot activations and published apps over eight weeks" viewBox="0 0 640 220" style="height: auto">
            <line class="hair" x1="48" y1="30" x2="620" y2="30"></line>
            <line class="hair" x1="48" y1="67" x2="620" y2="67"></line>
            <line class="hair" x1="48" y1="104" x2="620" y2="104"></line>
            <line class="hair" x1="48" y1="141" x2="620" y2="141"></line>
            <line class="hair" x1="48" y1="178" x2="620" y2="178"></line>
            <rect class="fill-quiet" x="92" y="156" width="18" height="22"></rect>
            <rect class="fill-quiet" x="162" y="150" width="18" height="28"></rect>
            <rect class="fill-quiet" x="232" y="144" width="18" height="34"></rect>
            <rect class="fill-quiet" x="302" y="138" width="18" height="40"></rect>
            <rect class="fill-quiet" x="372" y="132" width="18" height="46"></rect>
            <rect class="fill-quiet" x="442" y="126" width="18" height="52"></rect>
            <rect class="fill-quiet" x="512" y="118" width="18" height="60"></rect>
            <rect class="fill-quiet" x="582" y="110" width="18" height="68"></rect>
            <rect class="fill-ink" x="66" y="148" width="18" height="30"></rect>
            <rect class="fill-ink" x="136" y="136" width="18" height="42"></rect>
            <rect class="fill-ink" x="206" y="126" width="18" height="52"></rect>
            <rect class="fill-ink" x="276" y="114" width="18" height="64"></rect>
            <rect class="fill-ink" x="346" y="100" width="18" height="78"></rect>
            <rect class="fill-ink" x="416" y="88" width="18" height="90"></rect>
            <rect class="fill-ink" x="486" y="74" width="18" height="104"></rect>
            <rect class="fill-ink" x="556" y="58" width="18" height="120"></rect>
            <polyline class="ink" points="75,142 145,130 215,120 285,108 355,94 425,82 495,68 565,52"></polyline>
            <text class="label" x="48" y="18">Peak week: 1,840 active workspaces</text>
            <text class="meta" x="75" y="200" text-anchor="middle">W1</text>
            <text class="meta" x="145" y="200" text-anchor="middle">W2</text>
            <text class="meta" x="215" y="200" text-anchor="middle">W3</text>
            <text class="meta" x="285" y="200" text-anchor="middle">W4</text>
            <text class="meta" x="355" y="200" text-anchor="middle">W5</text>
            <text class="meta" x="425" y="200" text-anchor="middle">W6</text>
            <text class="meta" x="495" y="200" text-anchor="middle">W7</text>
            <text class="meta" x="565" y="200" text-anchor="middle">W8</text>
          </svg>
        </div>
      </div>
      <figcaption>Pilot activations grew 3.1× over eight weeks while published apps kept pace, with the steepest lift after the Product Mode preview.</figcaption>
    </figure>
    <h3>Reading the signal</h3>
    <p>Two behaviors stand out in the pilot:</p>
    <ul>
      <li><strong>Documents convert on first read.</strong> Briefs with a summary column and clear figures hold attention through the decision section.</li>
      <li><strong>Products stay small.</strong> Single-entry Product Mode apps load their runtime once and keep app state on the server.</li>
    </ul>
    <h2 id="risks">Risks and mitigations</h2>
    <p>The rollout carries two moderate risks. Neither blocks launch, and both have named owners. <span class="status" data-tone="risk">At risk</span></p>
    <table class="results">
      <caption>Risk register reviewed on 16 December 2026. Owners rotate weekly through launch plus ten days.</caption>
      <thead>
        <tr><th scope="col">Risk</th><th scope="col">Owner</th><th scope="col">Status</th></tr>
      </thead>
      <tbody>
        <tr><td>Pilot support load</td><td>M. Chen</td><td><span class="status">Watch</span></td></tr>
        <tr><td>Docs template gaps</td><td>A. Okafor</td><td><span class="status">Watching</span></td></tr>
        <tr><td>Runtime cache warm-up</td><td>R. Singh</td><td><span class="status">Mitigated</span></td></tr>
      </tbody>
    </table>
    <blockquote class="input" data-label="Voice of the pilot">
      <p>I wrote the whole launch brief in one HTML file and it rendered on my phone without a single layout fix. The summary column is the part my team actually reads.</p>
      <footer>Design partner, Northwind Studio</footer>
    </blockquote>
    <h2 id="sequence">Launch sequence</h2>
    <p>The rollout moves in three gates, each with a clear exit condition.</p>
    <ol class="steps">
      <li><strong>Gate 1 — Internal cohort.</strong> Enable Slate v2 for the internal editor tools team and verify zero console errors across both surfaces.</li>
      <li><strong>Gate 2 — Design partners.</strong> Open publishing to 25 partner workspaces and review support volume daily.</li>
      <li><strong>Gate 3 — General availability.</strong> Publish the getting-started guide and switch new documents to the brief template.</li>
    </ol>
    <h3>Key dates</h3>
    <ol class="chronology">
      <li><time datetime="2026-12-17">17 Dec</time><p>Go/no-go review with Platform Leadership at 17:00 UTC.</p></li>
      <li><time datetime="2026-12-18">18 Dec</time><p>Staged rollout opens to the internal cohort; daily health checks begin.</p></li>
      <li><time datetime="2027-01-08">8 Jan</time><p>General availability after two clean weeks of pilot telemetry.</p></li>
    </ol>
    <h2 id="excerpt">Implementation excerpt</h2>
    <p>Product Mode apps compile from one entry file. The server handler below returns a release list from private SQL storage.</p>
    <pre><code class="language-ts">export default {
  async fetch(req, env) {
    const router = env.router();
    router.get("/api/releases", async () => {
      const rows = await env.sql\x60SELECT id, name FROM releases ORDER BY id\x60;
      return { releases: rows.rows };
    });
    return router.handle(req);
  },
};</code></pre>
    <p class="note">Methodology: figures combine pilot activation data from 1,840 workspaces with automated validation runs of both Slate surfaces. All percentages are rounded to the nearest whole point.</p>
  </article>
  <aside class="summary">
    <p class="minor">Decision in brief</p>
    <p>Proceed with a staged rollout. Keep the support rota at current headcount through 8 January.</p>
    <dl class="facts">
      <div><dt>Owner</dt><dd>Launch Operations</dd></div>
      <div><dt>Review</dt><dd>17 Dec 2026</dd></div>
      <div><dt>Rollout</dt><dd>Staged, 3 gates</dd></div>
      <div><dt>Watch items</dt><dd>2 moderate risks</dd></div>
    </dl>
    <nav aria-label="Contents">
      <h2>Contents</h2>
      <ol>
        <li><a href="#readiness">Readiness at a glance</a></li>
        <li><a href="#decision">Decision requested</a></li>
        <li><a href="#signals">What the launch data says</a></li>
        <li><a href="#risks">Risks and mitigations</a></li>
        <li><a href="#sequence">Launch sequence</a></li>
        <li><a href="#excerpt">Implementation excerpt</a></li>
      </ol>
    </nav>
  </aside>
</div>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Fixture 2: Product Mode full-stack app (launch-tracker)
// Uses only real exports from @tempoxyz/ds, @tempoxyz/ds/icons, react, recharts.
// ---------------------------------------------------------------------------
const SEED_RELEASES = [
  { id: "rel_001", name: "Foundations", version: "v9.9.1", owner: "Priya Nair", status: "shipped", progress: 100, targetDate: "2026-11-21" },
  { id: "rel_002", name: "Data Display Pack", version: "v9.9.4", owner: "Marcus Lee", status: "shipped", progress: 100, targetDate: "2026-12-02" },
  { id: "rel_003", name: "Slate Runtime v2", version: "v10.0.0-rc.1", owner: "Maya Chen", status: "in-review", progress: 82, targetDate: "2026-12-18" },
  { id: "rel_004", name: "Charts & Insights", version: "v10.0.0-rc.2", owner: "Sofia Alvarez", status: "in-progress", progress: 64, targetDate: "2026-12-19" },
  { id: "rel_005", name: "Forms & Inputs", version: "v10.0.0", owner: "Jonas Weber", status: "planned", progress: 22, targetDate: "2027-01-08" },
  { id: "rel_006", name: "Admin Console Pack", version: "v10.1.0", owner: "Aisha Okafor", status: "blocked", progress: 35, targetDate: "2027-01-22" },
] as const;

const SEED_SQL = SEED_RELEASES.map(
  (release) =>
    `INSERT INTO releases (id, name, version, owner, status, progress, target_date) VALUES ('${release.id}', '${release.name}', '${release.version}', '${release.owner}', '${release.status}', ${release.progress}, '${release.targetDate}')`,
).join("; ");

const SERVER_TS = [
  "export const config = { hosts: [] };",
  "",
  "export const migrations = [",
  "  \"CREATE TABLE releases (id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL, target_date TEXT NOT NULL)\",",
  `  ${JSON.stringify(SEED_SQL)},`,
  "];",
  "",
  "export const events = [",
  "  { name: \"release.created\", description: \"A release was added to the tracker.\" },",
  "];",
  "",
  "export const tools = [",
  "  { name: \"list_releases\", description: \"List all tracked releases.\", readOnly: true, inputSchema: { type: \"object\", properties: {}, additionalProperties: false } },",
  "];",
  "",
  "const router = env.router();",
  "",
  "router.get(\"/api/releases\", async () => {",
  "  const result = await env.sql`SELECT id, name, version, owner, status, progress, target_date FROM releases`;",
  "  const releases = result.rows.map((row) => ({",
  "    id: row.id,",
  "    name: row.name,",
  "    version: row.version,",
  "    owner: row.owner,",
  "    status: row.status,",
  "    progress: row.progress,",
  "    targetDate: row.target_date,",
  "  }));",
  "  return { releases };",
  "});",
  "",
  "router.post(\"/api/releases\", async (req) => {",
  "  const body = await req.json();",
  "  const name = body && typeof body.name === \"string\" ? body.name.trim() : \"\";",
  "  const version = body && typeof body.version === \"string\" ? body.version.trim() : \"\";",
  "  const owner = body && typeof body.owner === \"string\" ? body.owner.trim() : \"\";",
  "  const status = body && typeof body.status === \"string\" ? body.status.trim() : \"\";",
  "  const targetDate = body && typeof body.targetDate === \"string\" ? body.targetDate.trim() : \"\";",
  "  const allowedStatus = [\"planned\", \"in-progress\", \"in-review\", \"shipped\", \"blocked\"];",
  "  if (!name || !version || !owner || !targetDate || allowedStatus.indexOf(status) < 0) {",
  "    return Response.json({ error: \"invalid_release\" }, { status: 400 });",
  "  }",
  "  const progress = Math.min(100, Math.max(0, Number(body.progress) || 0));",
  "  const id = \"rel_\" + Date.now().toString(36) + \"_\" + Math.random().toString(36).slice(2, 6);",
  "  await env.sql`INSERT INTO releases (id, name, version, owner, status, progress, target_date) VALUES (${id}, ${name}, ${version}, ${owner}, ${status}, ${progress}, ${targetDate})`;",
  "  await env.emit(\"release.created\", { id, name });",
  "  const release = { id, name, version, owner, status, progress, targetDate };",
  "  return Response.json({ release }, { status: 201 });",
  "});",
  "",
  "export default {",
  "  async fetch(req) {",
  "    return router.handle(req);",
  "  },",
  "};",
].join("\n");

const APP_TSX = `import { type FormEvent, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Alert,
  Badge,
  Button,
  Callout,
  Container,
  Empty,
  Field,
  Grid,
  Inline,
  NativeSelect,
  Progress,
  Stack,
  StatusChip,
  Surface,
  Table,
  Tabs,
  TextInput,
  style,
} from "@tempoxyz/ds";
import {
  ArrowRight,
  Calendar,
  CheckCircle,
  Clock,
  Lightning,
  Plus,
  Refresh,
  Search,
  Trend,
} from "@tempoxyz/ds/icons";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

interface Release {
  id: string;
  name: string;
  version: string;
  owner: string;
  status: string;
  progress: number;
  targetDate: string;
}

const API_URL = "/s/launch-tracker/api/releases";

const TREND_DATA = [
  { week: "W1", readiness: 34, adoption: 18 },
  { week: "W2", readiness: 43, adoption: 25 },
  { week: "W3", readiness: 51, adoption: 31 },
  { week: "W4", readiness: 58, adoption: 40 },
  { week: "W5", readiness: 66, adoption: 48 },
  { week: "W6", readiness: 74, adoption: 57 },
  { week: "W7", readiness: 81, adoption: 66 },
  { week: "W8", readiness: 88, adoption: 76 },
];

const styles = {
  page: style({
    minHeight: "100vh",
    backgroundColor: "background.primary",
    color: "content.primary",
    typography: "body.b2",
  }),
  topbar: style({
    backgroundColor: "background.secondary",
    borderBlockEndColor: "line.secondary",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "thin",
    paddingBlock: "12",
  }),
  brandMark: style({
    alignItems: "center",
    backgroundColor: "inverse.background.primary",
    borderRadius: "sm",
    color: "inverse.content.primary",
    display: "inline-flex",
    fontSize: "18",
    height: "36",
    justifyContent: "center",
    width: "36",
  }),
  brandName: style({ color: "content.primary", typography: "body.b2Strong" }),
  brandMeta: style({ color: "content.tertiary", typography: "body.b3" }),
  main: style({ paddingBlock: "32" }),
  eyebrow: style({
    color: "content.secondary",
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    typography: "label.l3",
  }),
  heroTitle: style({ color: "content.primary", margin: "0", typography: "heading.h1" }),
  heroLede: style({
    color: "content.secondary",
    margin: "0",
    maxWidth: "680px",
    typography: "body.b1",
  }),
  metricLabel: style({ color: "content.secondary", typography: "body.b3Strong" }),
  metricValue: style({
    color: "content.primary",
    fontVariantNumeric: "tabular-nums",
    typography: "heading.h2",
  }),
  metricMeta: style({ color: "content.tertiary", typography: "body.b3" }),
  metricIcon: style({
    alignItems: "center",
    backgroundColor: "container.regular",
    borderRadius: "sm",
    color: "content.secondary",
    display: "inline-flex",
    fontSize: "16",
    height: "32",
    justifyContent: "center",
    width: "32",
  }),
  cardTitle: style({ margin: "0", typography: "heading.h3" }),
  cardBody: style({ color: "content.secondary", margin: "0", typography: "body.b2" }),
  chartWrap: style({ height: "220px", width: "100%" }),
  chartLegend: style({ color: "content.tertiary", margin: "0", typography: "body.b3" }),
  legendPrimary: style({
    backgroundColor: "content.primary",
    borderRadius: "full",
    display: "inline-block",
    height: "8",
    width: "8",
  }),
  legendSecondary: style({
    backgroundColor: "content.secondary",
    borderRadius: "full",
    display: "inline-block",
    height: "8",
    width: "8",
  }),
  legendItem: style({ color: "content.secondary", typography: "body.b3" }),
  tableWrap: style({ overflowX: "auto", width: "100%" }),
  releaseName: style({ display: "grid", gap: "2", minWidth: "104px" }),
  releaseTitle: style({ color: "content.primary", typography: "body.b2Strong" }),
  releaseMeta: style({ color: "content.tertiary", typography: "body.b3" }),
  progressCell: style({ display: "grid", gap: "6", minWidth: "64px" }),
  progressLabel: style({ color: "content.secondary", typography: "body.b3Strong" }),
  formGrid: style({ display: "grid", gap: "12", gridTemplateColumns: "minmax(0, 1fr)" }),
  footerNote: style({ color: "content.tertiary", typography: "body.b3" }),
  highlightItem: style({
    backgroundColor: "container.subtle",
    borderRadius: "xs",
    display: "grid",
    gap: "4",
    padding: "16",
  }),
  highlightTitle: style({ color: "content.primary", typography: "body.b2Strong" }),
  highlightBody: style({ color: "content.secondary", typography: "body.b3" }),
  footer: style({
    borderBlockStartColor: "line.secondary",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "thin",
    paddingBlock: "24",
  }),
};

function intentForStatus(status: string): "neutral" | "positive" | "warning" | "negative" {
  if (status === "shipped") return "positive";
  if (status === "in-review") return "warning";
  if (status === "blocked") return "negative";
  return "neutral";
}

function labelForStatus(status: string): string {
  if (status === "in-progress") return "In progress";
  if (status === "in-review") return "In review";
  if (status === "shipped") return "Shipped";
  if (status === "blocked") return "Blocked";
  return "Planned";
}

interface Notice {
  intent: "positive" | "negative";
  title: string;
  message: string;
}

export default function App() {
  const [releases, setReleases] = useState<Release[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [tab, setTab] = useState("board");
  const [name, setName] = useState("");
  const [version, setVersion] = useState("");
  const [owner, setOwner] = useState("");
  const [status, setStatus] = useState("planned");
  const [targetDate, setTargetDate] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const loadReleases = async () => {
    setLoading(true);
    try {
      const response = await fetch(API_URL);
      if (!response.ok) throw new Error("Request failed (" + response.status + ")");
      const payload = (await response.json()) as { releases: Release[] };
      setReleases(payload.releases);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Unable to load releases");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadReleases();
  }, []);

  const totalCount = releases.length;
  const avgReadiness =
    totalCount > 0
      ? Math.round(releases.reduce((sum, release) => sum + release.progress, 0) / totalCount)
      : 0;
  const inFlight = releases.filter(
    (release) => release.status === "in-progress" || release.status === "in-review",
  ).length;
  const shipped = releases.filter((release) => release.status === "shipped").length;

  const visibleReleases = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return releases.filter((release) => {
      const haystack = (release.name + " " + release.version + " " + release.owner).toLowerCase();
      const matchesQuery = needle.length === 0 || haystack.includes(needle);
      const matchesStatus = statusFilter === "all" || release.status === statusFilter;
      return matchesQuery && matchesStatus;
    });
  }, [releases, query, statusFilter]);

  const canSubmit =
    name.trim().length > 0 &&
    version.trim().length > 0 &&
    owner.trim().length > 0 &&
    targetDate.trim().length > 0;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setNotice(null);
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          version: version.trim(),
          owner: owner.trim(),
          status,
          progress: 10,
          targetDate: targetDate.trim(),
        }),
      });
      const payload = (await response.json()) as { release?: Release; error?: string };
      if (!response.ok || !payload.release) {
        throw new Error(
          payload.error === "invalid_release"
            ? "Check the release details and try again."
            : "Could not save release (" + response.status + ")",
        );
      }
      const created = payload.release;
      setReleases((current) => [created, ...current]);
      setName("");
      setVersion("");
      setOwner("");
      setStatus("planned");
      setTargetDate("");
      setTab("board");
      setStatusFilter("all");
      setQuery("");
      setNotice({
        intent: "positive",
        title: "Release created",
        message: created.name + " " + created.version + " is now tracked in the shared API.",
      });
    } catch (error) {
      setNotice({
        intent: "negative",
        title: "Could not create release",
        message: error instanceof Error ? error.message : "Unexpected error",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div {...styles.page()}>
      <header {...styles.topbar()}>
        <Container size="wide" gutter>
          <Inline justify="between" align="center" wrap gap="12">
            <Inline gap="12" align="center">
              <span {...styles.brandMark()} aria-hidden="true">
                <Lightning aria-hidden />
              </span>
              <Stack gap="0">
                <span {...styles.brandName()}>Tempo Release Hub</span>
                <span {...styles.brandMeta()}>Tempo Design System · Slate Product Mode</span>
              </Stack>
            </Inline>
            <Inline gap="8" align="center" wrap>
              <StatusChip intent={loadError ? "negative" : "positive"} size="small">
                {loadError ? "API unreachable" : "API connected"}
              </StatusChip>
              <Badge size="small" variant="outlined">
                Q4 2026
              </Badge>
              <Button
                variant="secondary"
                size="small"
                loading={loading}
                onClick={() => {
                  void loadReleases();
                }}
              >
                <Refresh aria-hidden />
                Refresh
              </Button>
            </Inline>
          </Inline>
        </Container>
      </header>

      <main>
        <Container size="wide" gutter>
          <Stack gap="24" {...styles.main()}>
            <Stack gap="8">
              <span {...styles.eyebrow()}>Release operations</span>
              <h1 {...styles.heroTitle()}>TDS Release Tracker</h1>
              <p {...styles.heroLede()}>
                Follow every Tempo Design System release from planning through general availability.
                Readiness rolls up test coverage, migration status, and documentation sign-off.
              </p>
            </Stack>

            <Grid fit="small" gap="16">
              <Surface size="medium">
                <Stack gap="8">
                  <Inline justify="between" align="center">
                    <span {...styles.metricLabel()}>Total releases</span>
                    <span {...styles.metricIcon()} aria-hidden="true">
                      <Lightning aria-hidden />
                    </span>
                  </Inline>
                  <span {...styles.metricValue()}>{totalCount}</span>
                  <span {...styles.metricMeta()}>Tracked across TDS 9.9 to 10.1</span>
                </Stack>
              </Surface>
              <Surface size="medium">
                <Stack gap="8">
                  <Inline justify="between" align="center">
                    <span {...styles.metricLabel()}>Avg. readiness</span>
                    <span {...styles.metricIcon()} aria-hidden="true">
                      <Trend aria-hidden />
                    </span>
                  </Inline>
                  <span {...styles.metricValue()}>{avgReadiness}%</span>
                  <span {...styles.metricMeta()}>Three gates to general availability</span>
                </Stack>
              </Surface>
              <Surface size="medium">
                <Stack gap="8">
                  <Inline justify="between" align="center">
                    <span {...styles.metricLabel()}>In flight</span>
                    <span {...styles.metricIcon()} aria-hidden="true">
                      <Clock aria-hidden />
                    </span>
                  </Inline>
                  <span {...styles.metricValue()}>{inFlight}</span>
                  <span {...styles.metricMeta()}>In review or active development</span>
                </Stack>
              </Surface>
              <Surface size="medium">
                <Stack gap="8">
                  <Inline justify="between" align="center">
                    <span {...styles.metricLabel()}>Shipped</span>
                    <span {...styles.metricIcon()} aria-hidden="true">
                      <CheckCircle aria-hidden />
                    </span>
                  </Inline>
                  <span {...styles.metricValue()}>{shipped}</span>
                  <span {...styles.metricMeta()}>Available for product teams today</span>
                </Stack>
              </Surface>
            </Grid>

            <Grid fit="large" gap="16">
              <Surface size="medium">
                <Stack gap="16">
                  <Inline justify="between" align="start" wrap gap="12">
                    <Stack gap="4">
                      <h2 {...styles.cardTitle()}>Rollout momentum</h2>
                      <p {...styles.cardBody()}>
                        Weekly readiness and adoption across the TDS 10.0 preview cohort.
                      </p>
                    </Stack>
                    <Badge size="small" variant="soft">
                      8-week trend
                    </Badge>
                  </Inline>
                  <div {...styles.chartWrap()}>
                    <ResponsiveContainer width="100%" height="100%">
                      <AreaChart data={TREND_DATA} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                        <defs>
                          <linearGradient id="readinessFill" x1="0" y1="0" x2="0" y2="1">
                            <stop
                              offset="0%"
                              stopColor="var(--z-tds_2f_web-color-content-primary)"
                              stopOpacity={0.24}
                            />
                            <stop
                              offset="100%"
                              stopColor="var(--z-tds_2f_web-color-content-primary)"
                              stopOpacity={0}
                            />
                          </linearGradient>
                        </defs>
                        <CartesianGrid
                          strokeDasharray="2 4"
                          vertical={false}
                          stroke="var(--z-tds_2f_web-color-line-secondary)"
                        />
                        <XAxis
                          dataKey="week"
                          tickLine={false}
                          axisLine={false}
                          tickMargin={8}
                          tick={{
                            fill: "var(--z-tds_2f_web-color-content-tertiary)",
                            fontSize: 12,
                          }}
                        />
                        <YAxis
                          tickLine={false}
                          axisLine={false}
                          width={44}
                          domain={[0, 100]}
                          tick={{
                            fill: "var(--z-tds_2f_web-color-content-tertiary)",
                            fontSize: 12,
                          }}
                        />
                        <Tooltip
                          cursor={{
                            stroke: "var(--z-tds_2f_web-color-line-primary)",
                            strokeWidth: 1,
                          }}
                          contentStyle={{
                            backgroundColor: "var(--z-tds_2f_web-color-background-elevated)",
                            border: "1px solid var(--z-tds_2f_web-color-line-secondary)",
                            borderRadius: 12,
                            boxShadow: "0 8px 24px rgb(0 0 0 / 0.12)",
                            color: "var(--z-tds_2f_web-color-content-primary)",
                            fontSize: 12,
                          }}
                          labelStyle={{
                            color: "var(--z-tds_2f_web-color-content-secondary)",
                            marginBottom: 4,
                          }}
                        />
                        <Area
                          type="monotone"
                          dataKey="readiness"
                          name="Readiness"
                          stroke="var(--z-tds_2f_web-color-content-primary)"
                          strokeWidth={2}
                          fill="url(#readinessFill)"
                          isAnimationActive={false}
                        />
                        <Area
                          type="monotone"
                          dataKey="adoption"
                          name="Adoption"
                          stroke="var(--z-tds_2f_web-color-content-secondary)"
                          strokeWidth={1.5}
                          strokeDasharray="4 4"
                          fill="none"
                          isAnimationActive={false}
                        />
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                  <Inline gap="16" wrap>
                    <Inline gap="8" align="center">
                      <span {...styles.legendPrimary()} aria-hidden="true" />
                      <span {...styles.legendItem()}>Readiness score</span>
                    </Inline>
                    <Inline gap="8" align="center">
                      <span {...styles.legendSecondary()} aria-hidden="true" />
                      <span {...styles.legendItem()}>Cohort adoption</span>
                    </Inline>
                  </Inline>
                  <p {...styles.chartLegend()}>
                    Readiness blends test coverage, migration status, and documentation sign-off.
                  </p>
                </Stack>
              </Surface>

              <Surface size="medium">
                <Stack gap="16">
                  <Stack gap="4">
                    <h2 {...styles.cardTitle()}>Add a release</h2>
                    <p {...styles.cardBody()}>
                      Create a tracked release in the shared API. It appears in the board immediately.
                    </p>
                  </Stack>
                  {notice ? (
                    <Alert intent={notice.intent}>
                      <Alert.Icon />
                      <Alert.Content>
                        <Alert.Title>{notice.title}</Alert.Title>
                        {notice.message}
                      </Alert.Content>
                    </Alert>
                  ) : null}
                  <form onSubmit={handleSubmit} {...styles.formGrid()}>
                    <Field.Root>
                      <Field.Label>Release name</Field.Label>
                      <TextInput.Group>
                        <TextInput.Control
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                          placeholder="e.g. Charts & Insights"
                          autoComplete="off"
                        />
                      </TextInput.Group>
                    </Field.Root>
                    <Grid fit="medium" gap="12">
                      <Field.Root>
                        <Field.Label>Version</Field.Label>
                        <TextInput.Group>
                          <TextInput.Control
                            value={version}
                            onChange={(event) => setVersion(event.target.value)}
                            placeholder="v10.0.0-rc.3"
                            autoComplete="off"
                          />
                        </TextInput.Group>
                      </Field.Root>
                      <Field.Root>
                        <Field.Label>Owner</Field.Label>
                        <TextInput.Group>
                          <TextInput.Control
                            value={owner}
                            onChange={(event) => setOwner(event.target.value)}
                            placeholder="Maya Chen"
                            autoComplete="off"
                          />
                        </TextInput.Group>
                      </Field.Root>
                    </Grid>
                    <Grid fit="medium" gap="12">
                      <Field.Root>
                        <Field.Label>Status</Field.Label>
                        <NativeSelect
                          value={status}
                          onChange={(event) => setStatus(event.target.value)}
                        >
                          <option value="planned">Planned</option>
                          <option value="in-progress">In progress</option>
                          <option value="in-review">In review</option>
                          <option value="shipped">Shipped</option>
                          <option value="blocked">Blocked</option>
                        </NativeSelect>
                      </Field.Root>
                      <Field.Root>
                        <Field.Label>Target date</Field.Label>
                        <TextInput.Group>
                          <TextInput.Control
                            value={targetDate}
                            onChange={(event) => setTargetDate(event.target.value)}
                            placeholder="2026-12-19"
                            inputMode="numeric"
                            autoComplete="off"
                          />
                        </TextInput.Group>
                      </Field.Root>
                    </Grid>
                    <Inline justify="between" align="center" gap="12" wrap>
                      <span {...styles.footerNote()}>
                        Saving emits a release.created event through the server runtime.
                      </span>
                      <Button type="submit" loading={submitting} disabled={!canSubmit}>
                        {submitting ? "Creating..." : "Create release"}
                      </Button>
                    </Inline>
                  </form>
                </Stack>
              </Surface>
            </Grid>

            <Surface size="medium">
              <Stack gap="16">
                <Stack gap="4">
                  <h2 {...styles.cardTitle()}>Release board</h2>
                  <p {...styles.cardBody()}>
                    Search, filter, and review every release. Data is read live from the compiled
                    server handler.
                  </p>
                </Stack>
                {loadError ? (
                  <Alert intent="negative">
                    <Alert.Icon />
                    <Alert.Content>
                      <Alert.Title>Could not load releases</Alert.Title>
                      {loadError}
                    </Alert.Content>
                  </Alert>
                ) : null}
                <Tabs.Root
                  value={tab}
                  onValueChange={(next) => {
                    if (typeof next === "string") setTab(next);
                  }}
                >
                  <Tabs.List aria-label="Release tracker views">
                    <Tabs.Tab value="board">Release board</Tabs.Tab>
                    <Tabs.Tab value="highlights">Launch highlights</Tabs.Tab>
                    <Tabs.Indicator />
                  </Tabs.List>
                  <Tabs.Panel value="board">
                    <Stack gap="16">
                      <Grid fit="medium" gap="12">
                        <Field.Root>
                          <Field.Label>Search releases</Field.Label>
                          <TextInput.Group>
                            <TextInput.Prefix>
                              <Search aria-hidden />
                            </TextInput.Prefix>
                            <TextInput.Control
                              type="search"
                              placeholder="Name, version, or owner"
                              value={query}
                              onChange={(event) => setQuery(event.target.value)}
                            />
                            <TextInput.Clear />
                          </TextInput.Group>
                        </Field.Root>
                        <Field.Root>
                          <Field.Label>Filter by status</Field.Label>
                          <NativeSelect
                            value={statusFilter}
                            onChange={(event) => setStatusFilter(event.target.value)}
                          >
                            <option value="all">All statuses</option>
                            <option value="planned">Planned</option>
                            <option value="in-progress">In progress</option>
                            <option value="in-review">In review</option>
                            <option value="shipped">Shipped</option>
                            <option value="blocked">Blocked</option>
                          </NativeSelect>
                        </Field.Root>
                      </Grid>
                      {visibleReleases.length === 0 ? (
                        <Empty.Root>
                          <Empty.Title>No releases match</Empty.Title>
                          <Empty.Description>
                            Adjust the search text or status filter to see more releases.
                          </Empty.Description>
                        </Empty.Root>
                      ) : (
                        <div {...styles.tableWrap()}>
                          <Table size="small" aria-label="Tracked TDS releases">
                            <Table.Head>
                              <Table.Row>
                                <Table.HeaderCell>Release</Table.HeaderCell>
                                <Table.HeaderCell>Status</Table.HeaderCell>
                                <Table.HeaderCell justify="start">Readiness</Table.HeaderCell>
                              </Table.Row>
                            </Table.Head>
                            <Table.Body>
                              {visibleReleases.map((release) => (
                                <Table.Row key={release.id}>
                                  <Table.Cell>
                                    <div {...styles.releaseName()}>
                                      <span {...styles.releaseTitle()}>{release.name}</span>
                                      <span {...styles.releaseMeta()}>
                                        {release.version} · {release.owner} · {release.targetDate}
                                      </span>
                                    </div>
                                  </Table.Cell>
                                  <Table.Cell>
                                    <StatusChip
                                      size="small"
                                      intent={intentForStatus(release.status)}
                                    >
                                      {labelForStatus(release.status)}
                                    </StatusChip>
                                  </Table.Cell>
                                  <Table.Cell justify="start">
                                    <div {...styles.progressCell()}>
                                      <span {...styles.progressLabel()}>{release.progress}%</span>
                                      <Progress.Root
                                        value={release.progress}
                                        aria-label={release.name + " readiness"}
                                      >
                                        <Progress.Track>
                                          <Progress.Indicator />
                                        </Progress.Track>
                                      </Progress.Root>
                                    </div>
                                  </Table.Cell>
                                </Table.Row>
                              ))}
                            </Table.Body>
                          </Table>
                        </div>
                      )}
                    </Stack>
                  </Tabs.Panel>
                  <Tabs.Panel value="highlights">
                    <Stack gap="16">
                      <Callout>
                        General availability is gated on two clean weeks of pilot telemetry after the
                        18 December rollout. Review the board weekly until the gate closes.
                      </Callout>
                      <Grid fit="medium" gap="12">
                        <div {...styles.highlightItem()}>
                          <span {...styles.highlightTitle()}>
                            <Calendar aria-hidden /> 17 Dec go/no-go
                          </span>
                          <span {...styles.highlightBody()}>
                            Platform Leadership signs off on the staged rollout at 17:00 UTC.
                          </span>
                        </div>
                        <div {...styles.highlightItem()}>
                          <span {...styles.highlightTitle()}>
                            <ArrowRight aria-hidden /> 18 Dec pilot opens
                          </span>
                          <span {...styles.highlightBody()}>
                            Internal cohort receives Slate v2 documents and Product Mode apps.
                          </span>
                        </div>
                        <div {...styles.highlightItem()}>
                          <span {...styles.highlightTitle()}>
                            <Plus aria-hidden /> Weekly review
                          </span>
                          <span {...styles.highlightBody()}>
                            Readiness is re-scored every Monday from coverage and migration data.
                          </span>
                        </div>
                      </Grid>
                    </Stack>
                  </Tabs.Panel>
                </Tabs.Root>
              </Stack>
            </Surface>
          </Stack>
        </Container>
      </main>

      <footer {...styles.footer()}>
        <Container size="wide" gutter>
          <p {...styles.footerNote()}>
            Backed by the compiled Slate server.ts handler and private SQL storage. Updated 16 Dec 2026.
          </p>
        </Container>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`;

const PRODUCT_FILES: Readonly<Record<string, string>> = {
  "app.tsx": APP_TSX,
  "server.ts": SERVER_TS,
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const documentValidation = validateSlateBundle({
  surface: "document",
  files: { "index.html": DOC_HTML },
});
const documentErrorIssues = documentValidation.issues.filter(
  (issue) => issue.severity === "error",
);
if (!documentValidation.ok || documentErrorIssues.length > 0) {
  throw new Error(
    `document_validation_failed:${JSON.stringify(documentValidation.issues, null, 2)}`,
  );
}

const productValidation = validateSlateBundle({
  surface: "product",
  files: PRODUCT_FILES,
});
const productErrorIssues = productValidation.issues.filter((issue) => issue.severity === "error");
if (!productValidation.ok || productErrorIssues.length > 0) {
  throw new Error(`product_validation_failed:${JSON.stringify(productValidation.issues, null, 2)}`);
}
if (!productValidation.compiledFiles["app.js"]) {
  throw new Error("product_compile_missing_app_js");
}
if (!productValidation.compiledFiles["server.js"]) {
  throw new Error("product_compile_missing_server_js");
}
if (!productValidation.serverMeta) {
  throw new Error("product_missing_server_meta");
}

const RUNTIME_BASE_URL = "/slate-runtime/v2";
const documentPageHtml = buildDocumentHtml({
  html: DOC_HTML,
  runtimeBaseUrl: RUNTIME_BASE_URL,
  title: "Q4 Launch Brief: Slate Surfaces",
  viewer: { viewer: "owner", owner: "launch-ops@example.test" },
});
const documentPageLint = lintDocument(documentPageHtml, { page: true });
if (documentPageLint.length > 0) {
  throw new Error(`document_page_lint_failed:${JSON.stringify(documentPageLint, null, 2)}`);
}

function productPageHtml(theme?: string): string {
  return buildProductHtml({
    appId: "app_launch_tracker",
    slug: "launch-tracker",
    title: "TDS Release Tracker",
    versionId: "ver_2026_12_16",
    runtimeBaseUrl: RUNTIME_BASE_URL,
    entryUrl: "/s/launch-tracker/_app/app.js",
    viewer: { name: "Launch Operations", scopes: ["owner"] },
    hosts: [],
    theme: theme === "dark" || theme === "light" ? theme : "system",
  });
}

// ---------------------------------------------------------------------------
// Real Slate server runtime (compiled server.js inside the Djs sandbox)
// ---------------------------------------------------------------------------
const runner = await import("../apps/server/src/slate/server-runner.ts");
const sql = runner.createInMemorySqlStorage();
const migrationsResult = await runner.applySlateMigrations(
  sql,
  productValidation.serverMeta.migrations,
);
if (migrationsResult.applied.length !== productValidation.serverMeta.migrations.length) {
  throw new Error(`migrations_not_applied:${JSON.stringify(migrationsResult)}`);
}

const emittedEvents: Array<{ name: string; payload: unknown }> = [];
const apiCalls: Array<{ method: string; url: string; status: number }> = [];

async function runApiFetch(request: Request): Promise<Response> {
  const method = request.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? null : await request.text();
  const result = await runner.runSlateFetch({
    serverJs: productValidation.compiledFiles["server.js"] ?? "",
    serverMeta: productValidation.serverMeta ?? {
      config: { hosts: [] },
      migrations: [],
      events: [],
      tools: [],
      prompts: [],
      cron: [],
      hasFetch: true,
    },
    sql,
    request: {
      method,
      url: "/api/releases",
      headers: {
        accept: "application/json",
        "content-type": request.headers.get("content-type") ?? "application/json",
      },
      body,
    },
    user: { viewer: "owner", owner: "launch-ops@example.test" },
    deps: {
      onEmit: (name, payload) => {
        emittedEvents.push({ name, payload });
      },
    },
  });
  apiCalls.push({ method, url: "/api/releases", status: result.status });
  const headers: Record<string, string> = { ...result.headers };
  if (!headers["content-type"]) headers["content-type"] = "application/json; charset=utf-8";
  headers["cache-control"] = "no-store";
  return new Response(result.body, { status: result.status, headers });
}

// ---------------------------------------------------------------------------
// Local Bun HTTP server serving runtime assets, pages, compiled app, and API
// ---------------------------------------------------------------------------
const MIME_TYPES: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".wasm": "application/wasm",
};

const servedAssets = new Set<string>();
const probeErrorReports: Array<{ status: number; message: string }> = [];

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return Response.json({ error: "invalid_path" }, { status: 400 });
  }

  if (pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }

  if (pathname === "/_error") {
    if (request.method !== "POST") {
      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    }
    const text = await request.text();
    probeErrorReports.push({ status: 200, message: text.slice(0, 400) });
    return Response.json({ ok: true });
  }

  if (pathname.startsWith("/slate-runtime/v2/")) {
    const relativePath = pathname.slice("/slate-runtime/v2/".length);
    const filePath = resolve(RUNTIME_DIR, relativePath);
    if (!filePath.startsWith(RUNTIME_DIR + sep)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      return Response.json({ error: "not_found", path: relativePath }, { status: 404 });
    }
    servedAssets.add(relativePath);
    return new Response(file, {
      status: 200,
      headers: {
        "content-type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  }

  if (pathname === "/s/q4-launch-brief" || pathname === "/s/q4-launch-brief/") {
    return htmlResponse(documentPageHtml);
  }

  if (pathname === "/s/launch-tracker" || pathname === "/s/launch-tracker/") {
    return htmlResponse(productPageHtml(url.searchParams.get("theme") ?? undefined));
  }

  if (pathname === "/s/launch-tracker/_app/app.js") {
    const compiled = productValidation.compiledFiles["app.js"];
    if (typeof compiled !== "string") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    return new Response(compiled, {
      status: 200,
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (pathname === "/s/launch-tracker/api/releases") {
    return runApiFetch(request);
  }

  if (pathname === "/s/launch-tracker/_error" || pathname === "/s/q4-launch-brief/_error") {
    if (request.method !== "POST") {
      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    }
    const text = await request.text();
    probeErrorReports.push({ status: 200, message: text.slice(0, 400) });
    return Response.json({ ok: true });
  }

  return Response.json({ error: "not_found", path: pathname }, { status: 404 });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: handleRequest,
});
const baseUrl = `http://127.0.0.1:${server.port}`;

// ---------------------------------------------------------------------------
// Playwright verification
// ---------------------------------------------------------------------------
interface SlateHealthAudit {
  readonly blank_root: boolean;
  readonly horizontal_overflow: boolean;
  readonly overflow_px: number;
  readonly zero_height_svg: number;
  readonly broken_image: number;
  readonly nodes: number;
  readonly text_length: number;
  readonly scroll?: { readonly width: number; readonly height: number };
}

interface SlateHealthMessage {
  readonly type: string;
  readonly audit: SlateHealthAudit;
}

interface PageMetrics {
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scrollWidth: number;
  readonly docOverflowPx: number;
  readonly overflowPx: number;
  readonly rootHeight: number;
  readonly rootFontFamily: string;
  readonly bodyFontFamily: string;
  readonly rootBackground: string;
  readonly rootColor: string;
  readonly bodyBackground: string;
  readonly bodyColor: string;
  readonly tdsContentPrimaryToken: string;
  readonly docContentPrimaryToken: string;
  readonly probeResourceLoaded: boolean;
  readonly health: SlateHealthMessage | null;
  readonly slateErrors: readonly unknown[];
  readonly prefersDark: boolean;
  readonly documentScript: {
    readonly jsClass: boolean;
    readonly headingAnchors: number;
    readonly copyButtons: number;
    readonly footnotes: number;
    readonly codeHighlighted: boolean;
  } | null;
  readonly productTable: {
    readonly rows: number;
    readonly textMatches: boolean;
  } | null;
}

interface ErrorBuckets {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly networkErrors: string[];
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function attachErrorTracking(page: Page, buckets: ErrorBuckets): void {
  page.on("console", (message) => {
    if (message.type() === "error") {
      buckets.consoleErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    buckets.pageErrors.push(error.message);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      buckets.networkErrors.push(
        `${response.status()} ${response.request().method()} ${response.url()}`,
      );
    }
  });
  page.on("requestfailed", (request) => {
    buckets.networkErrors.push(
      `REQUEST_FAILED ${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}`,
    );
  });
}

async function preparePage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __slateHealth: unknown;
      __slateErrors: unknown[];
    };
    w.__slateHealth = null;
    w.__slateErrors = [];
    const fakeParent = {
      postMessage: (message: unknown) => {
        if (typeof message !== "object" || message === null) return;
        const typed = message as { type?: string; error?: unknown };
        if (typed.type === "slate:health") w.__slateHealth = message;
        if (typed.type === "slate:error") w.__slateErrors.push(typed.error);
      },
    };
    try {
      Object.defineProperty(window, "parent", {
        configurable: true,
        get: () => fakeParent,
      });
    } catch {
      // Leave the native parent intact if a browser refuses the override.
    }
  });
}

async function waitForProbeHealth(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const w = window as unknown as { __slateHealth?: unknown };
      return Boolean(w.__slateHealth);
    },
    null,
    { timeout: 10_000 },
  );
}

async function settleFontsAndLayout(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(200);
}

async function collectMetrics(page: Page, isDocument: boolean): Promise<PageMetrics> {
  return page.evaluate((documentSurface: boolean) => {
    const w = window as unknown as {
      __slateHealth: unknown;
      __slateErrors: unknown[];
    };
    const html = document.documentElement;
    const body = document.body;
    const root = documentSurface
      ? (document.querySelector(".brief") ?? document.querySelector("article.doc") ?? body)
      : (document.getElementById("root") ?? body);
    const surfaceRoot = documentSurface
      ? root
      : (document.querySelector("#root > *") ?? root);
    const rootRect = root.getBoundingClientRect();
    const htmlStyle = getComputedStyle(html);
    const bodyStyle = getComputedStyle(body);
    const rootStyle = getComputedStyle(surfaceRoot);
    const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
    const code = document.querySelector("pre code.language-ts");
    const documentScript = documentSurface
      ? {
          jsClass: html.classList.contains("js"),
          headingAnchors: document.querySelectorAll(".h-anchor").length,
          copyButtons: document.querySelectorAll(".copy").length,
          footnotes: document.querySelectorAll(".footnotes li").length,
          codeHighlighted: Boolean(code && code.hasAttribute("data-highlighted")),
        }
      : null;
    const table = document.querySelector("table");
    const productTable = documentSurface
      ? null
      : {
          rows: document.querySelectorAll("table tbody tr").length,
          textMatches: (body.textContent ?? "").includes("TDS Release Tracker"),
        };
    void table;
    return {
      url: window.location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: Math.max(html.scrollWidth, body.scrollWidth),
      docOverflowPx: Math.max(0, html.scrollWidth - window.innerWidth),
      overflowPx: Math.max(
        0,
        Math.max(html.scrollWidth, body.scrollWidth) - window.innerWidth,
      ),
      rootHeight: Math.round(rootRect.height),
      rootFontFamily: rootStyle.fontFamily,
      bodyFontFamily: bodyStyle.fontFamily,
      rootBackground: rootStyle.backgroundColor,
      rootColor: rootStyle.color,
      bodyBackground: bodyStyle.backgroundColor,
      bodyColor: bodyStyle.color,
      tdsContentPrimaryToken: getComputedStyle(body)
        .getPropertyValue("--z-tds_2f_web-color-content-primary")
        .trim(),
      docContentPrimaryToken: htmlStyle.getPropertyValue("--doc-content-primary").trim(),
      probeResourceLoaded: resources.some((name) => name.includes("/slate-runtime/v2/probe.js")),
      health: w.__slateHealth as SlateHealthMessage | null,
      slateErrors: w.__slateErrors,
      prefersDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
      documentScript,
      productTable,
    };
  }, isDocument);
}

interface ViewportCheck {
  readonly name: string;
  readonly screenshot: { readonly path: string; readonly bytes: number; readonly width: number; readonly height: number };
  readonly metrics: PageMetrics;
  readonly errors: {
    readonly console: readonly string[];
    readonly page: readonly string[];
    readonly network: readonly string[];
    readonly slate: readonly unknown[];
  };
  readonly docPageText?: boolean;
}

function assertMetricsHealthy(name: string, metrics: PageMetrics, isDocument: boolean): void {
  assertCondition(
    metrics.docOverflowPx <= 2,
    `${name}: horizontal overflow ${metrics.docOverflowPx}px (scrollWidth=${metrics.scrollWidth}, viewport=${metrics.viewport.width})`,
  );
  assertCondition(metrics.overflowPx <= 2, `${name}: overflowPx ${metrics.overflowPx} > 2`);
  assertCondition(metrics.rootHeight > 300, `${name}: root height ${metrics.rootHeight} <= 300`);
  assertCondition(metrics.probeResourceLoaded, `${name}: probe.js resource not loaded`);
  assertCondition(
    metrics.health?.type === "slate:health",
    `${name}: slate:health not received (${JSON.stringify(metrics.health)})`,
  );
  const audit = metrics.health.audit;
  assertCondition(audit.blank_root === false, `${name}: audit blank_root is true`);
  assertCondition(audit.horizontal_overflow === false, `${name}: audit horizontal_overflow is true`);
  assertCondition(audit.overflow_px <= 2, `${name}: audit overflow_px ${audit.overflow_px} > 2`);
  assertCondition(audit.zero_height_svg === 0, `${name}: audit zero_height_svg ${audit.zero_height_svg}`);
  assertCondition(audit.broken_image === 0, `${name}: audit broken_image ${audit.broken_image}`);
  assertCondition(metrics.slateErrors.length === 0, `${name}: probe reported slate errors`);
  const fontFamily = (isDocument ? metrics.bodyFontFamily : metrics.rootFontFamily).toLowerCase();
  assertCondition(fontFamily.includes("inter"), `${name}: font-family missing Inter: ${fontFamily}`);
  const rootBackground = isDocument ? metrics.bodyBackground : metrics.rootBackground;
  const rootColor = isDocument ? metrics.bodyColor : metrics.rootColor;
  assertCondition(
    Boolean(rootBackground) &&
      rootBackground !== "rgba(0, 0, 0, 0)" &&
      rootBackground !== "transparent",
    `${name}: background not resolved: ${rootBackground}`,
  );
  assertCondition(Boolean(rootColor) && rootColor !== "rgba(0, 0, 0, 0)", `${name}: color not resolved: ${rootColor}`);
  if (isDocument) {
    assertCondition(
      metrics.docContentPrimaryToken.length > 0,
      `${name}: --doc-content-primary token not resolved`,
    );
    assertCondition(metrics.bodyFontFamily.includes("Inter"), `${name}: body font missing Inter`);
    assertCondition(metrics.documentScript?.jsClass === true, `${name}: document script did not add .js`);
    assertCondition(
      (metrics.documentScript?.headingAnchors ?? 0) > 0,
      `${name}: document heading anchors missing`,
    );
    assertCondition(
      (metrics.documentScript?.copyButtons ?? 0) > 0,
      `${name}: document code copy button missing`,
    );
    assertCondition(
      (metrics.documentScript?.footnotes ?? 0) > 0,
      `${name}: document footnotes missing`,
    );
    assertCondition(
      metrics.documentScript?.codeHighlighted === true,
      `${name}: highlight.js did not highlight the code block`,
    );
  } else {
    assertCondition(
      metrics.tdsContentPrimaryToken.length > 0,
      `${name}: --z-tds_2f_web-color-content-primary token not resolved`,
    );
    assertCondition(
      metrics.rootBackground !== "rgba(0, 0, 0, 0)",
      `${name}: product root background transparent`,
    );
    assertCondition(
      Boolean(metrics.productTable?.textMatches),
      `${name}: product table/text missing`,
    );
  }
}

function assertZeroErrors(name: string, buckets: ErrorBuckets, metrics: PageMetrics): void {
  assertCondition(
    buckets.consoleErrors.length === 0,
    `${name}: console errors: ${JSON.stringify(buckets.consoleErrors)}`,
  );
  assertCondition(
    buckets.pageErrors.length === 0,
    `${name}: page errors: ${JSON.stringify(buckets.pageErrors)}`,
  );
  assertCondition(
    buckets.networkErrors.length === 0,
    `${name}: network errors: ${JSON.stringify(buckets.networkErrors)}`,
  );
  assertCondition(
    metrics.slateErrors.length === 0,
    `${name}: slate errors: ${JSON.stringify(metrics.slateErrors)}`,
  );
}

function pngDimensions(path: string): { width: number; height: number } {
  const bytes = readFileSync(path);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return { width, height };
}

interface ScreenshotInfo {
  readonly path: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
}

async function captureScreenshot(page: Page, filename: string): Promise<ScreenshotInfo> {
  const path = join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path, fullPage: true, type: "png" });
  const size = statSync(path);
  const dims = pngDimensions(path);
  return { path, bytes: size.size, width: dims.width, height: dims.height };
}

function checkResult(
  name: string,
  screenshot: ScreenshotInfo,
  metrics: PageMetrics,
  buckets: ErrorBuckets,
): ViewportCheck {
  return {
    name,
    screenshot,
    metrics,
    errors: {
      console: [...buckets.consoleErrors],
      page: [...buckets.pageErrors],
      network: [...buckets.networkErrors],
      slate: [...metrics.slateErrors],
    },
  };
}

mkdirSync(SCREENSHOT_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true });
const checks: Record<string, ViewportCheck> = {};
let interactiveFlow: Record<string, unknown> = {};

async function openPage(
  context: BrowserContext,
  path: string,
): Promise<{ page: Page; buckets: ErrorBuckets }> {
  const page = await context.newPage();
  const buckets: ErrorBuckets = { consoleErrors: [], pageErrors: [], networkErrors: [] };
  attachErrorTracking(page, buckets);
  await preparePage(page);
  await page.goto(`${baseUrl}${path}`, { waitUntil: "load", timeout: 30_000 });
  await waitForProbeHealth(page);
  return { page, buckets };
}

try {
  // ---- Document Mode: desktop ----
  const docDesktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
  });
  {
    const { page, buckets } = await openPage(docDesktopContext, "/s/q4-launch-brief/");
    await page.locator("h1").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator(".h-anchor").first().waitFor({ state: "visible", timeout: 10_000 });
    const code = page.locator("pre code.language-ts");
    await code.scrollIntoViewIfNeeded();
    await page.waitForFunction(
      () => {
        const el = document.querySelector("pre code.language-ts");
        return Boolean(el && el.hasAttribute("data-highlighted"));
      },
      null,
      { timeout: 10_000 },
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await settleFontsAndLayout(page);
    const metrics = await collectMetrics(page, true);
    assertMetricsHealthy("doc-desktop", metrics, true);
    const screenshot = await captureScreenshot(page, "doc-desktop.png");
    assertZeroErrors("doc-desktop", buckets, metrics);
    checks["doc-desktop"] = checkResult("doc-desktop", screenshot, metrics, buckets);
    await page.close();
  }
  await docDesktopContext.close();

  // ---- Document Mode: mobile ----
  const docMobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 1,
  });
  {
    const { page, buckets } = await openPage(docMobileContext, "/s/q4-launch-brief/");
    await page.locator("h1").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator(".h-anchor").first().waitFor({ state: "visible", timeout: 10_000 });
    const code = page.locator("pre code.language-ts");
    await code.scrollIntoViewIfNeeded();
    await page.waitForFunction(
      () => {
        const el = document.querySelector("pre code.language-ts");
        return Boolean(el && el.hasAttribute("data-highlighted"));
      },
      null,
      { timeout: 10_000 },
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await settleFontsAndLayout(page);
    const metrics = await collectMetrics(page, true);
    assertMetricsHealthy("doc-mobile", metrics, true);
    const screenshot = await captureScreenshot(page, "doc-mobile.png");
    assertZeroErrors("doc-mobile", buckets, metrics);
    checks["doc-mobile"] = checkResult("doc-mobile", screenshot, metrics, buckets);
    await page.close();
  }
  await docMobileContext.close();

  // ---- Product Mode: desktop light + interactive full-stack flow ----
  const productDesktopContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "light",
  });
  let lightDesktopBackground = "";
  {
    const { page, buckets } = await openPage(productDesktopContext, "/s/launch-tracker/");
    await page.locator("h1").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("table tbody tr").first().waitFor({ state: "visible", timeout: 15_000 });
    await settleFontsAndLayout(page);

    const rowsBefore = await page.locator("table tbody tr").count();
    await page.getByLabel("Release name").fill("TDS Charts 10.0");
    await page.getByLabel("Version").fill("v10.0.0-rc.2");
    await page.getByLabel("Owner").fill("Maya Chen");
    await page.locator("form").getByLabel("Status").selectOption("in-progress");
    await page.getByLabel("Target date").fill("2026-12-19");

    const [postResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/releases") && response.request().method() === "POST",
        { timeout: 15_000 },
      ),
      page.getByRole("button", { name: "Create release" }).click(),
    ]);
    const postStatus = postResponse.status();
    const postPayload = (await postResponse.json()) as {
      release?: { id?: string; name?: string; version?: string };
      error?: string;
    };
    const newRow = page
      .locator("table tbody tr")
      .filter({ hasText: "TDS Charts 10.0" })
      .first();
    await newRow.waitFor({ state: "visible", timeout: 5_000 });
    const rowsAfter = await page.locator("table tbody tr").count();
    const successVisible = await page.getByText("Release created").isVisible();
    const createdId = postPayload.release?.id ?? null;

    const persistedResponse = await fetch(`${baseUrl}/s/launch-tracker/api/releases`);
    const persistedJson = (await persistedResponse.json()) as {
      releases?: Array<{ id?: string; name?: string }>;
    };
    const persistedViaGet = Boolean(
      createdId && persistedJson.releases?.some((release) => release.id === createdId),
    );
    const emittedCreated = emittedEvents.some(
      (event) => event.name === "release.created" && (event.payload as { id?: string }).id === createdId,
    );
    const flowPassed =
      postStatus === 201 &&
      rowsAfter === rowsBefore + 1 &&
      successVisible &&
      persistedViaGet &&
      emittedCreated;
    interactiveFlow = {
      passed: flowPassed,
      postStatus,
      createdReleaseId: createdId,
      createdReleaseText: `${postPayload.release?.name ?? ""} ${postPayload.release?.version ?? ""}`.trim(),
      rowsBefore,
      rowsAfter,
      successAlertVisible: successVisible,
      persistedViaGet,
      emittedEvent: "release.created",
      emittedEventObserved: emittedCreated,
    };
    assertCondition(flowPassed, `interactive_flow_failed:${JSON.stringify(interactiveFlow)}`);
    await settleFontsAndLayout(page);

    const metrics = await collectMetrics(page, false);
    lightDesktopBackground = metrics.rootBackground;
    assertMetricsHealthy("product-desktop", metrics, false);
    const screenshot = await captureScreenshot(page, "product-desktop.png");
    assertZeroErrors("product-desktop", buckets, metrics);
    checks["product-desktop"] = checkResult("product-desktop", screenshot, metrics, buckets);
    await page.close();
  }
  await productDesktopContext.close();

  // ---- Product Mode: desktop dark (colorScheme dark) ----
  const productDarkContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  {
    const { page, buckets } = await openPage(productDarkContext, "/s/launch-tracker/");
    await page.locator("h1").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("table tbody tr").first().waitFor({ state: "visible", timeout: 15_000 });
    await page.getByText("TDS Charts 10.0").first().waitFor({ state: "visible", timeout: 5_000 });
    await settleFontsAndLayout(page);
    const metrics = await collectMetrics(page, false);
    assertMetricsHealthy("product-desktop-dark", metrics, false);
    assertCondition(metrics.prefersDark === true, "product-desktop-dark: prefers-color-scheme is not dark");
    assertCondition(
      metrics.rootBackground !== lightDesktopBackground,
      `product-desktop-dark: background did not change in dark mode (${metrics.rootBackground})`,
    );
    const screenshot = await captureScreenshot(page, "product-desktop-dark.png");
    assertZeroErrors("product-desktop-dark", buckets, metrics);
    checks["product-desktop-dark"] = checkResult("product-desktop-dark", screenshot, metrics, buckets);
    await page.close();
  }
  await productDarkContext.close();

  // ---- Product Mode: mobile ----
  const productMobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "light",
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 1,
  });
  {
    const { page, buckets } = await openPage(productMobileContext, "/s/launch-tracker/");
    await page.locator("h1").waitFor({ state: "visible", timeout: 10_000 });
    await page.locator("table tbody tr").first().waitFor({ state: "visible", timeout: 15_000 });
    await page.getByText("TDS Charts 10.0").first().waitFor({ state: "visible", timeout: 5_000 });
    await settleFontsAndLayout(page);
    const metrics = await collectMetrics(page, false);
    assertMetricsHealthy("product-mobile", metrics, false);
    const screenshot = await captureScreenshot(page, "product-mobile.png");
    assertZeroErrors("product-mobile", buckets, metrics);
    checks["product-mobile"] = checkResult("product-mobile", screenshot, metrics, buckets);
    await page.close();
  }
  await productMobileContext.close();

  assertCondition(probeErrorReports.length === 0, `probe_error_reports:${JSON.stringify(probeErrorReports)}`);
  assertCondition(apiCalls.some((call) => call.method === "GET" && call.status === 200), "no successful GET /api/releases");
  assertCondition(apiCalls.some((call) => call.method === "POST" && call.status === 201), "no successful POST /api/releases");

  const requiredScreenshots = [
    "doc-desktop.png",
    "doc-mobile.png",
    "product-desktop.png",
    "product-desktop-dark.png",
    "product-mobile.png",
  ];
  const screenshots = requiredScreenshots.map((name) => {
    const path = join(SCREENSHOT_DIR, name);
    if (!existsSync(path)) throw new Error(`missing_screenshot:${path}`);
    const bytes = statSync(path).size;
    const dims = pngDimensions(path);
    return { name, path, bytes, width: dims.width, height: dims.height };
  });

  const summarizeCheck = (name: string) => {
    const entry = checks[name];
    if (!entry) throw new Error(`missing_check:${name}`);
    const audit = entry.metrics.health?.audit;
    return {
      viewport: entry.metrics.viewport,
      url: entry.metrics.url,
      overflowPx: entry.metrics.overflowPx,
      docOverflowPx: entry.metrics.docOverflowPx,
      scrollWidth: entry.metrics.scrollWidth,
      rootHeight: entry.metrics.rootHeight,
      fontFamily: name.startsWith("doc-")
        ? entry.metrics.bodyFontFamily
        : entry.metrics.rootFontFamily,
      background: name.startsWith("doc-")
        ? entry.metrics.bodyBackground
        : entry.metrics.rootBackground,
      color: name.startsWith("doc-") ? entry.metrics.bodyColor : entry.metrics.rootColor,
      tdsToken: {
        contentPrimary: entry.metrics.tdsContentPrimaryToken || null,
        docContentPrimary: entry.metrics.docContentPrimaryToken || null,
      },
      prefersDark: entry.metrics.prefersDark,
      probeLoaded: entry.metrics.probeResourceLoaded,
      health: audit
        ? {
            blank_root: audit.blank_root,
            horizontal_overflow: audit.horizontal_overflow,
            overflow_px: audit.overflow_px,
            zero_height_svg: audit.zero_height_svg,
            broken_image: audit.broken_image,
            nodes: audit.nodes,
            text_length: audit.text_length,
          }
        : null,
      documentScript: entry.metrics.documentScript,
      productTable: entry.metrics.productTable,
      consoleErrors: entry.errors.console.length,
      pageErrors: entry.errors.page.length,
      networkErrors: entry.errors.network.length,
      slateErrors: entry.errors.slate.length,
      screenshot: entry.screenshot,
    };
  };

  const result = {
    ok: true,
    surface: "both",
    validation: {
      document: {
        ok: documentValidation.ok,
        errorIssues: documentErrorIssues.length,
        issues: documentValidation.issues,
        durationMs: Number(documentValidation.durationMs.toFixed(2)),
      },
      product: {
        ok: productValidation.ok,
        errorIssues: productErrorIssues.length,
        issues: productValidation.issues,
        durationMs: Number(productValidation.durationMs.toFixed(2)),
        compiledFiles: Object.keys(productValidation.compiledFiles).sort(),
        serverMeta: productValidation.serverMeta,
      },
      documentPageLint: { ok: documentPageLint.length === 0, diagnostics: documentPageLint.length },
    },
    server: {
      port: server.port,
      migrationsApplied: migrationsResult.applied.length,
      apiCalls,
      emittedEvents,
      runtimeAssetsServed: [...servedAssets].sort(),
      probeErrorReports: probeErrorReports.length,
    },
    interactiveFlow,
    checks: {
      "doc-desktop": summarizeCheck("doc-desktop"),
      "doc-mobile": summarizeCheck("doc-mobile"),
      "product-desktop": summarizeCheck("product-desktop"),
      "product-desktop-dark": summarizeCheck("product-desktop-dark"),
      "product-mobile": summarizeCheck("product-mobile"),
    },
    screenshots,
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
  server.stop(true);
}
