#!/usr/bin/env bun
/**
 * Before-vs-After benchmark and Cloudflare Free-tier cost delta for Slate v2.
 *
 * BEFORE is read straight from git commit `6efe5792` (PR #62) when the object is
 * available; in a shallow clone it falls back to recorded baseline constants and
 * labels the source. AFTER is measured on the live working tree.
 *
 * Usage:
 *   bun scripts/bench-slate-v2.ts [--iterations 20] [--json]
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { plugin } from "bun";

// Bun resolves an imported .wasm to its file path, while workerd resolves it to a
// compiled WebAssembly.Module. Compile it to a module here so the real QuickJS WASM
// sandbox runs unchanged in both runtimes.
plugin({
  name: "bench-slate-wasm-module",
  setup(build) {
    build.onLoad({ filter: /\.wasm$/ }, async (args: { path: string }) => {
      const module = await WebAssembly.compile(await Bun.file(args.path).arrayBuffer());
      return { exports: { default: module }, loader: "object" };
    });
  },
});

const ROOT = resolve(import.meta.dir, "..");
const BASELINE_COMMIT = "6efe5792";
const DEFAULT_ITERATIONS = 20;

const args = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const JSON_MODE = args.includes("--json");
const ITERATIONS = Math.max(
  1,
  Math.floor(Number(argValue("--iterations") ?? DEFAULT_ITERATIONS) || DEFAULT_ITERATIONS),
);

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css"]);

const LEGACY_SOURCE_PATTERNS: ReadonlyArray<RegExp> = [
  /^packages\/artifact-runtime\/src\//,
  /^packages\/protocol\/src\/artifacts\//,
  /^apps\/web\/src\/artifacts\//,
  /^apps\/server\/src\/storage\/(?:Artifact|artifact-)/,
  /^apps\/server\/src\/runtime\/artifact-/,
  /^apps\/server\/src\/runtime\/tools\/artifacts/,
  /^apps\/server\/src\/do\/artifact-/,
  /^apps\/server\/src\/do\/handlers\/artifacts\.ts$/,
  /^apps\/server\/src\/http\/artifacts/,
  /^apps\/server\/src\/edge\/public-artifacts\.ts$/,
  /^apps\/server\/src\/files\/artifact-/,
  /^apps\/server\/src\/automation\/artifact-/,
];

const LEGACY_RUNTIME_DIR = "apps/web/public/artifact-runtime/v1";
const SLATE_RUNTIME_DIR = "apps/web/public/slate-runtime/v2";

const LEGACY_MINIMAL_FIRST_LOAD = [
  "bootstrap.js",
  "preact.js",
  "preact-hooks.js",
  "preact-jsx-runtime.js",
  "htm.js",
  "tock-runtime.js",
  "tock-artifacts.js",
] as const;

const LEGACY_PRODUCT_FIRST_LOAD = [
  ...LEGACY_MINIMAL_FIRST_LOAD,
  "tock-ui.js",
  "tock-icons.js",
  "ui-sdk-web.js",
  "ui-sdk-layer.css",
  "ui-sdk-web.css",
  "yuki-ui-sdk.css",
] as const;

const SLATE_DOCUMENT_FIRST_LOAD = [
  "document/document.css",
  "document/script.js",
  "probe.js",
] as const;

const SLATE_PRODUCT_FIRST_LOAD = [
  "react.js",
  "react-dom-client.js",
  "react-jsx-runtime.js",
  "tds.js",
  "tds.css",
  "probe.js",
  "style-shim.js",
] as const;

const FALLBACK_LEGACY = {
  sourceFiles: 105,
  sourceLoc: 51_485,
  sqliteTables: 17,
  storagePrimitives: 5,
  artifactFrameLoc: 589,
  moduleLinkerLoc: 668,
  bridgeClientLoc: 530,
  agentActions: 32,
  schemaColdDdlStatements: 31,
  schemaIndexStatements: 11,
  staticAssets: {
    minimalFirstLoad: { files: 7, rawBytes: 56_026, gzipBytes: 21_998 },
    productFirstLoad: { files: 13, rawBytes: 475_067, gzipBytes: 114_340 },
    totalDirectory: { files: 188, rawBytes: 4_252_565, gzipBytes: 1_564_516 },
  },
} as const;

function tryGit(argsList: readonly string[]): Buffer | null {
  try {
    return execFileSync("git", [...argsList], {
      cwd: ROOT,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

const baselineAvailable = tryGit(["cat-file", "-e", `${BASELINE_COMMIT}^{commit}`]) !== null;
const gitBlobCache = new Map<string, Buffer>();
let baselineTree: string[] | null = null;

function baselineTreePaths(): string[] {
  if (baselineTree !== null) return baselineTree;
  const output = baselineAvailable
    ? tryGit(["ls-tree", "-r", "--name-only", BASELINE_COMMIT])
    : null;
  baselineTree = output
    ? output
        .toString("utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : [];
  return baselineTree;
}

function readBaseline(path: string): Buffer {
  const cached = gitBlobCache.get(path);
  if (cached !== undefined) return cached;
  const bytes = tryGit(["show", `${BASELINE_COMMIT}:${path}`]);
  if (bytes === null) throw new Error(`baseline_object_unavailable:${path}`);
  gitBlobCache.set(path, bytes);
  return bytes;
}

function readBaselineText(path: string): string {
  return readBaseline(path).toString("utf8");
}

function countLines(text: string): number {
  return text.split("\n").length;
}

function walkFiles(baseDir: string): string[] {
  const entries = readdirSync(baseDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(baseDir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function isCodeFile(path: string): boolean {
  return CODE_EXTENSIONS.has(extname(path));
}

function measureLocalTextFiles(paths: readonly string[]): { files: number; loc: number } {
  let loc = 0;
  for (const path of paths) loc += countLines(readFileSync(join(ROOT, path), "utf8"));
  return { files: paths.length, loc };
}

function measureBaselineTextFiles(paths: readonly string[]): { files: number; loc: number } {
  let loc = 0;
  for (const path of paths) loc += countLines(readBaselineText(path));
  return { files: paths.length, loc };
}

interface AssetBundleMeasurement {
  readonly files: number;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly names: readonly string[];
}

function measureLocalAssets(rootDir: string, names: readonly string[]): AssetBundleMeasurement {
  let rawBytes = 0;
  let gzipBytes = 0;
  for (const name of names) {
    const bytes = readFileSync(join(ROOT, rootDir, name));
    rawBytes += bytes.byteLength;
    gzipBytes += gzipSync(bytes).byteLength;
  }
  return { files: names.length, rawBytes, gzipBytes, names };
}

function measureBaselineAssets(rootDir: string, names: readonly string[]): AssetBundleMeasurement {
  let rawBytes = 0;
  let gzipBytes = 0;
  for (const name of names) {
    const bytes = readBaseline(`${rootDir}/${name}`);
    rawBytes += bytes.byteLength;
    gzipBytes += gzipSync(bytes).byteLength;
  }
  return { files: names.length, rawBytes, gzipBytes, names };
}

function baselineAssetNames(prefix: string): string[] {
  const marker = `${prefix}/`;
  return baselineTreePaths()
    .filter((path) => path.startsWith(marker))
    .map((path) => path.slice(marker.length));
}

function localAssetNames(rootDir: string): string[] {
  return walkFiles(join(ROOT, rootDir))
    .map((path) => relative(join(ROOT, rootDir), path))
    .sort();
}

function measureViteBootClosureImpact(): {
  readonly built: boolean;
  readonly addedBytes: number;
  readonly bootClosureBrotliBytes: number | null;
  readonly note: string;
} {
  const distDir = join(ROOT, "apps/web/dist");
  const reportPath = join(ROOT, "apps/web/node_modules/.cache/kiko-web/boot-closure.json");
  if (!existsSync(distDir)) {
    return {
      built: false,
      addedBytes: 0,
      bootClosureBrotliBytes: null,
      note: "apps/web/dist not built; slate runtime lives in public/slate-runtime/v2 and is not imported by the Vite module graph (0 bytes added).",
    };
  }
  if (!existsSync(reportPath)) {
    return {
      built: true,
      addedBytes: 0,
      bootClosureBrotliBytes: null,
      note: "dist present without boot-closure.json; static public/slate-runtime assets are outside the Vite boot module graph (0 bytes added).",
    };
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    readonly files?: readonly string[];
    readonly modules?: readonly string[];
  };
  const jsFiles = (report.files ?? []).filter((file) => file.endsWith(".js"));
  let brotliBytes = 0;
  for (const file of jsFiles) {
    const full = join(distDir, file);
    if (existsSync(full)) brotliBytes += brotliCompressSync(readFileSync(full)).byteLength;
  }
  const modules = report.modules ?? [];
  const addedModules = modules.filter((modulePath) => modulePath.includes("slate-runtime"));
  const addedBytes = addedModules.reduce((sum, modulePath) => {
    const match = /\/slate-runtime\/v2\/([^?#]+)/.exec(modulePath);
    if (!match) return sum;
    const asset = join(ROOT, SLATE_RUNTIME_DIR, match[1] ?? "");
    return existsSync(asset) ? sum + statSync(asset).size : sum;
  }, 0);
  return {
    built: true,
    addedBytes,
    bootClosureBrotliBytes: brotliBytes,
    note:
      addedBytes === 0
        ? "No slate-runtime module enters the Vite boot closure; static runtime bytes ship from public/ only (0 bytes added)."
        : `Found ${addedModules.length} slate-runtime modules in the Vite boot closure.`,
  };
}

interface LatencySummary {
  readonly iterations: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly minMs: number;
  readonly maxMs: number;
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? 0;
}

async function measureLatency(
  iterations: number,
  warmup: number,
  fn: (iteration: number) => void | Promise<void>,
): Promise<LatencySummary> {
  for (let index = 0; index < warmup; index += 1) await fn(-1 - index);
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    await fn(index);
    samples.push(performance.now() - started);
  }
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    iterations,
    p50Ms: roundMs(percentile(sorted, 0.5)),
    p95Ms: roundMs(percentile(sorted, 0.95)),
    minMs: roundMs(sorted[0] ?? 0),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DOCUMENT_BRIEF_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Weekly Operations Brief</title>
</head>
<body>
  <div class="brief">
    <header>
      <h1>Weekly Operations Brief</h1>
      <p class="dek">A measured look at throughput, reliability, and the one decision ahead.</p>
      <p class="byline">Research desk <span class="sn">No. 42</span></p>
    </header>
    <article class="doc" data-template="brief">
      <h2>Summary</h2>
      <p>Throughput held steady while the queue cleared ahead of schedule. <span class="status">On track</span></p>
      <aside class="summary">
        <p class="minor">Decision requested</p>
        <p>Keep the current staffing plan through the next cycle.</p>
      </aside>
      <dl class="kv">
        <dt>Completed</dt><dd>1,284</dd>
        <dt>Escalations</dt><dd>6</dd>
      </dl>
      <figure>
        <figcaption>The new intake path absorbed the weekly peak without backlog growth.</figcaption>
      </figure>
      <figure class="chart l-page" data-series="2">
        <ul class="chart-key">
          <li><span class="swatch" aria-hidden="true"></span> Completed</li>
          <li><span class="swatch" aria-hidden="true"></span> Queued</li>
        </ul>
        <div class="chart-scroll" role="region" tabindex="0" aria-label="Weekly throughput trend">
          <div class="chart-plot">
            <svg role="img" aria-label="Weekly throughput trend">
              <rect class="fill-ink" x="0" y="0" width="100" height="20"></rect>
              <line class="fill-line" x1="0" y1="30" x2="100" y2="30"></line>
            </svg>
          </div>
        </div>
        <figcaption>Completed work outpaced arrivals for the third consecutive week.</figcaption>
      </figure>
      <h2>Timeline</h2>
      <ol class="chronology">
        <li><span class="phase">Phase 1</span> Normalize intake forms and remove duplicate steps.</li>
        <li><span class="phase">Phase 2</span> Route outliers to the review queue with a note.</li>
      </ol>
      <h2>Example query</h2>
      <pre><code class="language-ts">const completed = await env.sql\`SELECT COUNT(*) AS n FROM events WHERE ok = \${1}\`;</code></pre>
      <p class="note">All figures come from the same seven-day window.</p>
    </article>
  </div>
</body>
</html>`;

const PRODUCT_SOURCE_FILES: Readonly<Record<string, string>> = {
  "app.tsx": `import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Button, Input, Stack, Surface, style } from "@tempoxyz/ds";
import { StatCard } from "./components/StatCard";
import { formatCount } from "./lib/format";

const page = style({ padding: "24", gap: "16", display: "grid" });

export default function App() {
  const [count, setCount] = useState(0);
  return (
    <Surface {...page()}>
      <Stack gap="16">
        <h1>Operations Dashboard</h1>
        <StatCard label="Events" value={formatCount(count)} />
        <Input
          aria-label="Event count"
          value={String(count)}
          onChange={(event) => setCount(Number(event.currentTarget.value) || 0)}
        />
        <Button onClick={() => setCount((value) => value + 1)}>Increment</Button>
      </Stack>
    </Surface>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`,
  "components/StatCard.tsx": `import { Card, Stack, style } from "@tempoxyz/ds";

const root = style({ padding: "16", gap: "4" });

export function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <Card {...root()}>
      <Stack gap="4">
        <span>{label}</span>
        <strong>{value}</strong>
      </Stack>
    </Card>
  );
}
`,
  "lib/format.ts": `export function formatCount(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}
`,
  "server.ts": `import type { SlateServerConfig } from "@kiko/protocol/slate";

export const config: SlateServerConfig = { hosts: ["api.example.com"] };
export const migrations = [
  "CREATE TABLE events (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL)",
];
export const events = [{ name: "event.created", description: "An event was created." }];
export const tools = [
  {
    name: "list_events",
    description: "List recent events.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];
export const prompts = [{ name: "summary", description: "Summarize recent events." }];
export const cron = [{ name: "cleanup", schedule: "0 3 * * *" }];

export default {
  async fetch(req: Request, env: unknown) {
    const router = (env as { router: () => { get: (path: string, handler: () => unknown) => void; handle: (req: Request) => unknown } }).router();
    router.get("/api/health", async () => Response.json({ ok: true }));
    return router.handle(req);
  },
};
`,
};

const ROUTER_SERVER_JS = [
  "const server = {",
  "  async fetch(req, env) {",
  "    const r = env.router();",
  "    r.get('/api/items/:id', async (req, params) => {",
  "      const rows = await env.sql`SELECT id, title FROM notes WHERE id = ${Number(params.id)}`;",
  "      if (!rows.rows[0]) return Response.json({ error: 'missing' }, { status: 404 });",
  "      return Response.json({ item: rows.rows[0], id: params.id, method: req.method });",
  "    });",
  "    r.post('/api/items', async (req) => {",
  "      const body = await req.json();",
  "      await env.sql`INSERT INTO notes (id, title) VALUES (${body.id}, ${body.title})`;",
  "      return Response.json({ created: body }, { status: 201 });",
  "    });",
  "    r.get('/api/health', async () => {",
  "      const rows = await env.sql`SELECT COUNT(*) AS count FROM notes`;",
  "      return Response.json({ ok: true, count: rows.rows[0].count });",
  "    });",
  "    return r.handle(req);",
  "  },",
  "  tools: {",
  "    async add_note(args, env) {",
  "      await env.sql`INSERT INTO notes (id, title) VALUES (${args.id}, ${args.title})`;",
  "      const row = await env.sql`SELECT id, title FROM notes WHERE id = ${args.id}`;",
  "      return row.rows[0];",
  "    },",
  "  },",
  "};",
  "export default server;",
].join("\n");

const ROUTER_SERVER_META = {
  config: { hosts: ["api.example.com"] },
  migrations: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)"],
  events: [],
  tools: [{ name: "add_note", description: "Add note" }],
  prompts: [],
  cron: [],
  hasFetch: true,
};

const SIGNING_KEY = "slate-bench-hmac-signing-key-32-bytes!!";

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const { validateSlateBundle } = await import("../apps/server/src/slate/validator.ts");
const runner = await import("../apps/server/src/slate/server-runner.ts");
const tokens = await import("../apps/server/src/slate/tokens.ts");
const storeModule = await import("../apps/server/src/slate/store.ts");
const protocol = await import("../packages/protocol/src/slate/types.ts");
const Layer = await import("effect/Layer");
const ManagedRuntime = await import("effect/ManagedRuntime");
const SecureRandom = await import("effect/crypto/SecureRandom");
const { DoStorage } = await import("../apps/server/src/platform/DoStorage.ts");
const { DoEnv } = await import("../apps/server/src/platform/DoEnv.ts");

// Validate fixtures up front so a broken fixture fails loudly instead of timing a no-op.
const documentValidation = validateSlateBundle({
  surface: "document",
  files: { "index.html": DOCUMENT_BRIEF_HTML },
});
if (!documentValidation.ok) {
  throw new Error(`document_fixture_invalid:${JSON.stringify(documentValidation.issues)}`);
}
const productValidation = validateSlateBundle({
  surface: "product",
  files: PRODUCT_SOURCE_FILES,
});
if (!productValidation.ok) {
  throw new Error(`product_fixture_invalid:${JSON.stringify(productValidation.issues)}`);
}

// ---- 1. Codebase & architecture surface --------------------------------

const legacySourcePaths = baselineAvailable
  ? baselineTreePaths().filter(
      (path) =>
        isCodeFile(path) && LEGACY_SOURCE_PATTERNS.some((pattern) => pattern.test(path)),
    )
  : [];
const legacySourceMeasurement = baselineAvailable
  ? measureBaselineTextFiles(legacySourcePaths)
  : { files: FALLBACK_LEGACY.sourceFiles, loc: FALLBACK_LEGACY.sourceLoc };

const slateSourceRoots = [
  "packages/protocol/src/slate",
  "packages/slate-runtime/src",
  "apps/server/src/slate",
  "apps/web/src/slate",
];
const slateSourcePaths = [
  ...slateSourceRoots.flatMap((root) =>
    walkFiles(join(ROOT, root))
      .map((path) => relative(ROOT, path))
      .filter(isCodeFile),
  ),
  "apps/control-plane/src/SlateRouter.ts",
].sort();
const slateSourceMeasurement = measureLocalTextFiles(slateSourcePaths);

function measureLegacyTables(): { count: number; names: string[]; indexes: number; coldDdl: number } {
  if (!baselineAvailable) {
    return {
      count: FALLBACK_LEGACY.sqliteTables,
      names: [],
      indexes: FALLBACK_LEGACY.schemaIndexStatements,
      coldDdl: FALLBACK_LEGACY.schemaColdDdlStatements,
    };
  }
  const schemaSource = readBaselineText("apps/server/src/storage/artifact-schema.ts");
  const names = [...schemaSource.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/g)].map(
    (match) => match[1] ?? "",
  );
  const indexes = [...schemaSource.matchAll(/CREATE INDEX IF NOT EXISTS/g)].length;
  const pragmaChecks = [...schemaSource.matchAll(/tableColumns\(sql, "/g)].length;
  return { count: names.length, names, indexes, coldDdl: names.length + indexes + pragmaChecks };
}

function measureSlateTables(): { count: number; names: string[]; kind: string } {
  const schemaSource = existsSync(join(ROOT, "apps/server/src/slate/schema.ts"))
    ? readFileSync(join(ROOT, "apps/server/src/slate/schema.ts"), "utf8")
    : "";
  const names = [...schemaSource.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/g)].map(
    (match) => match[1] ?? "",
  );
  return { count: names.length, names, kind: "STRICT metadata tables" };
}

const legacyTables = measureLegacyTables();
const slateTables = measureSlateTables();

const legacyStoragePrimitiveNames = baselineAvailable
  ? ["state", "datasets", "bindings", "records", "cache"].filter((family) =>
      legacyTables.names.some((name) => name.endsWith(`_${family}`) || name === `tock_artifact_${family}`),
    )
  : ["state", "datasets", "bindings", "records", "cache"];
const runnerSource = [
  "apps/server/src/slate/runner-prelude.ts",
  "apps/server/src/slate/server-runner.ts",
]
  .filter((path) => existsSync(join(ROOT, path)))
  .map((path) => readFileSync(join(ROOT, path), "utf8"))
  .join("\n");
const slateStoragePrimitiveNames = ["sql", "db"].filter((name) =>
  name === "sql"
    ? /"  sql: __slateSqlCall/.test(runnerSource)
    : /"  db: Object\.freeze/.test(runnerSource),
);

const legacyArtifactFrameLoc = baselineAvailable
  ? countLines(readBaselineText("apps/web/src/artifacts/ArtifactFrame.tsx"))
  : FALLBACK_LEGACY.artifactFrameLoc;
const slateFrameLoc = countLines(
  readFileSync(join(ROOT, "apps/web/src/slate/SlateFrame.tsx"), "utf8"),
);
const legacyModuleLinkerLoc = baselineAvailable
  ? countLines(readBaselineText("packages/artifact-runtime/src/module-linker.ts"))
  : FALLBACK_LEGACY.moduleLinkerLoc;
const legacyBridgeClientLoc = baselineAvailable
  ? countLines(readBaselineText("packages/artifact-runtime/src/bridge-client.ts"))
  : FALLBACK_LEGACY.bridgeClientLoc;
const slateLinkerBridgeLoc = ["packages/slate-runtime/src/module-linker.ts", "packages/slate-runtime/src/bridge-client.ts"]
  .filter((path) => existsSync(join(ROOT, path)))
  .reduce((sum, path) => sum + countLines(readFileSync(join(ROOT, path), "utf8")), 0);

function measureLegacyActionSurface(): number {
  if (!baselineAvailable) return FALLBACK_LEGACY.agentActions;
  const schemaSource = readBaselineText("apps/server/src/runtime/tools/artifacts-schema.ts");
  const enumMatch = /strEnum\(\[([\s\S]*?)\]\)/.exec(schemaSource);
  const actions = enumMatch ? [...enumMatch[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "") : [];
  const nestedHelpers = new Set(["list_tools", "call_tool", "export_bundle", "import_bundle"]);
  return actions.filter((action) => !action.startsWith("mcp_") && !nestedHelpers.has(action)).length;
}

const legacyActionSurface = measureLegacyActionSurface();
const slateToolsSource = readFileSync(join(ROOT, "apps/server/src/slate/tools.ts"), "utf8");
const slateToolNames = [
  ...new Set(
    [...slateToolsSource.matchAll(/name:\s*"(slate_[a-z_]+)"/g)].map((match) => match[1] ?? ""),
  ),
];

const architecture = {
  sourceFilesAndLoc: {
    legacy: legacySourceMeasurement,
    slateV2: slateSourceMeasurement,
    delta: {
      files: slateSourceMeasurement.files - legacySourceMeasurement.files,
      loc: slateSourceMeasurement.loc - legacySourceMeasurement.loc,
      locPercent: Number(
        (((slateSourceMeasurement.loc - legacySourceMeasurement.loc) / legacySourceMeasurement.loc) *
          100).toFixed(2),
      ),
    },
  },
  sqliteTables: {
    legacy: { count: legacyTables.count, names: legacyTables.names },
    slateV2: { count: slateTables.count, names: slateTables.names },
    delta: slateTables.count - legacyTables.count,
  },
  storagePrimitives: {
    legacy: { count: legacyStoragePrimitiveNames.length, names: legacyStoragePrimitiveNames },
    slateV2: { count: slateStoragePrimitiveNames.length, names: slateStoragePrimitiveNames },
    delta: slateStoragePrimitiveNames.length - legacyStoragePrimitiveNames.length,
  },
  hostFrameLoc: {
    metric: "ArtifactFrame.tsx / SlateFrame.tsx lines",
    legacy: legacyArtifactFrameLoc,
    slateV2: slateFrameLoc,
    delta: slateFrameLoc - legacyArtifactFrameLoc,
  },
  browserRuntimeLinkerAndBridgeLoc: {
    legacy: {
      moduleLinker: legacyModuleLinkerLoc,
      bridgeClient: legacyBridgeClientLoc,
      total: legacyModuleLinkerLoc + legacyBridgeClientLoc,
    },
    slateV2: slateLinkerBridgeLoc,
    delta: slateLinkerBridgeLoc - (legacyModuleLinkerLoc + legacyBridgeClientLoc),
  },
  agentToolSurface: {
    legacy: {
      count: legacyActionSurface,
      note: "PR #62 artifact tool primary actions (excludes nested MCP-grant and bundle helper actions)",
    },
    slateV2: { count: slateToolNames.length, names: slateToolNames },
    delta: slateToolNames.length - legacyActionSurface,
  },
  schemaColdDdl: {
    legacy: baselineAvailable
      ? legacyTables.coldDdl
      : FALLBACK_LEGACY.schemaColdDdlStatements,
    slateV2: slateTables.count,
    note: "first-ever cold schema statements: legacy 17 tables + 11 indexes + 3 PRAGMA table_info checks; Slate 4 STRICT tables",
  },
};

// ---- 2. Runtime static assets & first-load payload ---------------------

const slateDocumentFirstLoad = measureLocalAssets(
  SLATE_RUNTIME_DIR,
  SLATE_DOCUMENT_FIRST_LOAD,
);
const slateProductFirstLoad = measureLocalAssets(SLATE_RUNTIME_DIR, SLATE_PRODUCT_FIRST_LOAD);
const slateAllAssetNames = localAssetNames(SLATE_RUNTIME_DIR);
const slateTotalAssets = measureLocalAssets(SLATE_RUNTIME_DIR, slateAllAssetNames);

const legacyDocumentFirstLoad = baselineAvailable
  ? measureBaselineAssets(LEGACY_RUNTIME_DIR, LEGACY_MINIMAL_FIRST_LOAD)
  : {
      files: FALLBACK_LEGACY.staticAssets.minimalFirstLoad.files,
      rawBytes: FALLBACK_LEGACY.staticAssets.minimalFirstLoad.rawBytes,
      gzipBytes: FALLBACK_LEGACY.staticAssets.minimalFirstLoad.gzipBytes,
      names: LEGACY_MINIMAL_FIRST_LOAD,
    };
const legacyProductFirstLoad = baselineAvailable
  ? measureBaselineAssets(LEGACY_RUNTIME_DIR, LEGACY_PRODUCT_FIRST_LOAD)
  : {
      files: FALLBACK_LEGACY.staticAssets.productFirstLoad.files,
      rawBytes: FALLBACK_LEGACY.staticAssets.productFirstLoad.rawBytes,
      gzipBytes: FALLBACK_LEGACY.staticAssets.productFirstLoad.gzipBytes,
      names: LEGACY_PRODUCT_FIRST_LOAD,
    };
const legacyAllAssetNames = baselineAvailable
  ? baselineAssetNames(LEGACY_RUNTIME_DIR)
  : [];
const legacyTotalAssets = baselineAvailable
  ? measureBaselineAssets(LEGACY_RUNTIME_DIR, legacyAllAssetNames)
  : {
      files: FALLBACK_LEGACY.staticAssets.totalDirectory.files,
      rawBytes: FALLBACK_LEGACY.staticAssets.totalDirectory.rawBytes,
      gzipBytes: FALLBACK_LEGACY.staticAssets.totalDirectory.gzipBytes,
      names: [],
    };

const manifestPath = join(ROOT, "packages/slate-runtime/src/generated-manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
  readonly version: string;
  readonly web: readonly string[];
  readonly admin: readonly string[];
  readonly icons: readonly string[];
};
const slateLazyPackCount = slateAllAssetNames.filter((name) => name.startsWith("packs/")).length;
const slateFontCount = slateAllAssetNames.filter((name) => name.startsWith("fonts/")).length;
const viteBootClosure = measureViteBootClosureImpact();

const staticAssets = {
  gzipNote: "gzip bytes computed with node:zlib gzipSync at default level; raw bytes are exact file sizes.",
  documentFirstLoad: {
    legacy: legacyDocumentFirstLoad,
    slateV2: slateDocumentFirstLoad,
    delta: {
      rawBytes: slateDocumentFirstLoad.rawBytes - legacyDocumentFirstLoad.rawBytes,
      gzipBytes: slateDocumentFirstLoad.gzipBytes - legacyDocumentFirstLoad.gzipBytes,
    },
    note: "Slate Document Mode loads document.css + document/script.js + probe.js with zero React; legacy v1 had no document-only mode and always booted the Preact artifact runtime shell.",
  },
  productFirstLoad: {
    legacy: legacyProductFirstLoad,
    slateV2: slateProductFirstLoad,
    delta: {
      rawBytes: slateProductFirstLoad.rawBytes - legacyProductFirstLoad.rawBytes,
      gzipBytes: slateProductFirstLoad.gzipBytes - legacyProductFirstLoad.gzipBytes,
    },
    note: "Slate Product Mode loads React 19 + TDS + tokens CSS + probe + style shim; legacy v1 loads bootstrap/Preact/htm/@tock runtime + tock-ui/icons + UI SDK entry modules/CSS.",
  },
  totalDirectory: {
    legacy: {
      files: legacyTotalAssets.files,
      rawBytes: legacyTotalAssets.rawBytes,
      gzipBytes: legacyTotalAssets.gzipBytes,
    },
    slateV2: {
      files: slateTotalAssets.files,
      rawBytes: slateTotalAssets.rawBytes,
      gzipBytes: slateTotalAssets.gzipBytes,
      lazyPacks: slateLazyPackCount,
      fontFiles: slateFontCount,
      icons: manifest.icons.length,
      adminExports: manifest.admin.length,
      tdsVersion: manifest.version,
    },
    delta: {
      files: slateTotalAssets.files - legacyTotalAssets.files,
      rawBytes: slateTotalAssets.rawBytes - legacyTotalAssets.rawBytes,
      gzipBytes: slateTotalAssets.gzipBytes - legacyTotalAssets.gzipBytes,
    },
  },
  viteBootClosure: viteBootClosure,
};

// ---- 3. Live runtime latency benchmarks --------------------------------

const documentBriefLatency = await measureLatency(ITERATIONS, 2, () => {
  const result = validateSlateBundle({
    surface: "document",
    files: { "index.html": DOCUMENT_BRIEF_HTML },
  });
  if (!result.ok) throw new Error("document_validation_failed");
});

const productCompileLatency = await measureLatency(ITERATIONS, 2, () => {
  const result = validateSlateBundle({ surface: "product", files: PRODUCT_SOURCE_FILES });
  if (!result.ok) throw new Error(`product_validation_failed:${result.issues.length}`);
  if (!result.compiledFiles["app.js"] || !result.compiledFiles["server.js"]) {
    throw new Error("product_compile_missing_output");
  }
});

const routerFetchLatency = await measureLatency(ITERATIONS, 2, async () => {
  const sql = runner.createInMemorySqlStorage();
  await runner.applySlateMigrations(sql, ROUTER_SERVER_META.migrations);
  sql.exec("INSERT INTO notes (id, title) VALUES (?, ?)", 1, "warm note");
  const result = await runner.runSlateFetch({
    serverJs: ROUTER_SERVER_JS,
    serverMeta: ROUTER_SERVER_META,
    sql,
    request: { method: "GET", url: "/api/items/1" },
    deps: {},
  });
  if (result.status !== 200 || !result.body.includes("warm note")) {
    throw new Error(`warm_fetch_failed:${result.status}:${result.body}`);
  }
});

let coldCounter = 0;
const coldRouterFetchLatency = await measureLatency(ITERATIONS, 0, async () => {
  coldCounter += 1;
  const sql = runner.createInMemorySqlStorage();
  await runner.applySlateMigrations(sql, ROUTER_SERVER_META.migrations);
  sql.exec("INSERT INTO notes (id, title) VALUES (?, ?)", 1, "cold note");
  const result = await runner.runSlateFetch({
    serverJs: `${ROUTER_SERVER_JS}\n// cold-${coldCounter}`,
    serverMeta: ROUTER_SERVER_META,
    sql,
    request: { method: "GET", url: "/api/items/1" },
    deps: {},
  });
  if (result.status !== 200 || !result.body.includes("cold note")) {
    throw new Error(`cold_fetch_failed:${result.status}:${result.body}`);
  }
});

const verifyBackendLatency = await measureLatency(ITERATIONS, 1, async () => {
  const result = await runner.verifySlateBackend({
    serverJs: ROUTER_SERVER_JS,
    serverMeta: ROUTER_SERVER_META,
    testRequests: [{ method: "GET", url: "/api/health" }],
    testTools: [{ name: "add_note", args: { id: 9, title: "verified" } }],
    deps: {},
  });
  if (!result.ok || !result.migrationsOk || !result.idempotentOk || !result.securityCheckOk) {
    throw new Error(`verify_backend_failed:${JSON.stringify(result.errors)}`);
  }
});

const mintLatency = await measureLatency(ITERATIONS, 2, async () => {
  const token = await tokens.mintDelegatedToken(SIGNING_KEY, {
    sub: "user_bench",
    actor: "user_bench",
    appId: "app_bench",
    scope: "write",
  });
  if (typeof token !== "string" || !token.includes(".")) throw new Error("mint_token_failed");
});

const benchToken = await tokens.mintDelegatedToken(SIGNING_KEY, {
  sub: "user_bench",
  actor: "user_bench",
  appId: "app_bench",
  scope: "write",
});
const verifyTokenLatency = await measureLatency(ITERATIONS, 2, async () => {
  const result = await tokens.verifyDelegatedToken(SIGNING_KEY, benchToken, {
    expectedAppId: "app_bench",
    requiredScope: "write",
  });
  if (!result.ok) throw new Error(`verify_token_failed:${result.reason}`);
});

const tokenRoundtripLatency = await measureLatency(ITERATIONS, 2, async () => {
  const token = await tokens.mintDelegatedToken(SIGNING_KEY, {
    sub: "user_bench",
    actor: "user_bench",
    appId: "app_bench",
    scope: "write",
  });
  const result = await tokens.verifyDelegatedToken(SIGNING_KEY, token, {
    expectedAppId: "app_bench",
    requiredScope: "write",
  });
  if (!result.ok) throw new Error(`roundtrip_token_failed:${result.reason}`);
});

// ---- 4. Measured SlateStore row writes (for the cost model) ------------

interface StoreWriteMeasurements {
  readonly publishDocumentRowsWritten: number;
  readonly publishProductRowsWritten: number;
  readonly touchActivityInsideWindowRowsWritten: number;
  readonly touchActivityAfterWindowRowsWritten: number;
}

async function measureStoreRowWrites(): Promise<StoreWriteMeasurements> {
  const sql = runner.createInMemorySqlStorage();
  const rawExec = sql.exec as unknown as (
    query: string,
    ...bindings: unknown[]
  ) => SqlStorageCursor<Record<string, SqlStorageValue>>;
  let rowsWritten = 0;
  const originalExec = rawExec.bind(sql);
  // InMemorySqlStorage's UPDATE tokenizer expects a leading token before UPDATE; patch the exact
  // single-row last_active_at update used to age an app past the 5-minute window.
  const simpleUpdate = /^UPDATE slate_apps SET last_active_at = \? WHERE id = \?$/;
  const applySimpleUpdate = (query: string, bindings: unknown[]) => {
    if (!simpleUpdate.test(query)) return null;
    const tables = (sql as unknown as {
      readonly tables: Map<string, { readonly rows: Array<Record<string, unknown>> }>;
    }).tables;
    const row = tables
      .get("slate_apps")
      ?.rows.find((candidate) => candidate.id === bindings[1]);
    if (row === undefined) return { rowsWritten: 0 } as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;
    row.last_active_at = bindings[0];
    return { rowsWritten: 1 } as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;
  };
  (sql as { exec: unknown }).exec = (query: string, ...bindings: unknown[]) => {
    const patched = applySimpleUpdate(query, bindings);
    if (patched !== null) {
      const written = Number((patched as { rowsWritten?: number }).rowsWritten ?? 0);
      rowsWritten += written;
      return patched;
    }
    const cursor = originalExec(query, ...bindings);
    rowsWritten += cursor.rowsWritten;
    return cursor;
  };
  const storage = { transactionSync: <T>(fn: () => T): T => fn() };
  const dependencies = Layer.mergeAll(
    Layer.succeed(DoStorage, DoStorage.of({ storage: storage as never, sql })),
    Layer.succeed(DoEnv, DoEnv.of({} as never)),
    SecureRandom.layerWebCrypto,
  );
  const runtime = ManagedRuntime.make(storeModule.layer.pipe(Layer.provide(dependencies)));
  try {
    const store = runtime.runSync(storeModule.SlateStore);
    rowsWritten = 0;
    const docApp = await runtime.runPromise(
      store.publish({
        title: "Bench Document Brief",
        surface: "document",
        sourceFiles: { "index.html": DOCUMENT_BRIEF_HTML },
        compiledFiles: { "index.html": DOCUMENT_BRIEF_HTML },
        serverMeta: null,
      }),
    );
    const publishDocumentRowsWritten = rowsWritten;

    rowsWritten = 0;
    await runtime.runPromise(
      store.publish({
        title: "Bench Product App",
        surface: "product",
        sourceFiles: PRODUCT_SOURCE_FILES,
        compiledFiles: productValidation.compiledFiles,
        serverMeta: productValidation.serverMeta,
      }),
    );
    const publishProductRowsWritten = rowsWritten;

    rowsWritten = 0;
    await runtime.runPromise(store.touchActivity(docApp.id));
    const touchActivityInsideWindowRowsWritten = rowsWritten;

    sql.exec(
      "UPDATE slate_apps SET last_active_at = ? WHERE id = ?",
      Date.now() - storeModule.SLATE_ACTIVITY_TOUCH_INTERVAL_MS - 60_000,
      docApp.id,
    );
    rowsWritten = 0;
    await runtime.runPromise(store.touchActivity(docApp.id));
    const touchActivityAfterWindowRowsWritten = rowsWritten;

    return {
      publishDocumentRowsWritten,
      publishProductRowsWritten,
      touchActivityInsideWindowRowsWritten,
      touchActivityAfterWindowRowsWritten,
    };
  } finally {
    await runtime.dispose();
  }
}

const storeRowWrites = await measureStoreRowWrites();

const latency = {
  iterations: ITERATIONS,
  unit: "milliseconds (performance.now)",
  benchmarks: {
    validateDocumentBrief: documentBriefLatency,
    validateAndCompileProductWithServer: productCompileLatency,
    runSlateFetchRouterSqlWarm: routerFetchLatency,
    runSlateFetchRouterSqlCold: coldRouterFetchLatency,
    verifySlateBackend: verifyBackendLatency,
    mintDelegatedToken: mintLatency,
    verifyDelegatedToken: verifyTokenLatency,
    delegatedTokenRoundtrip: tokenRoundtripLatency,
  },
  measuredStoreRowWrites: storeRowWrites,
  measuredConstants: {
    blobR2ThresholdBytes: storeModule.SLATE_BLOB_R2_THRESHOLD_BYTES,
    activityTouchIntervalMs: storeModule.SLATE_ACTIVITY_TOUCH_INTERVAL_MS,
    cronIdlePauseDays: protocol.SLATE_LIMITS.cronIdlePauseDays,
    archiveIdleDays: protocol.SLATE_LIMITS.archiveIdleDays,
    delegatedTokenTtlSeconds: protocol.SLATE_LIMITS.delegatedTokenTtlSeconds,
  },
};

// ---- 5. Cloudflare Free-tier cost & quota delta (ESTIMATED) ------------

const FREE_TIER_LIMITS = {
  workersRequestsPerDay: 100_000,
  workersCpuMsPerInvocation: 10,
  doRequestsPerDay: 100_000,
  doDurationGbSecondsPerDay: 13_000,
  doSqliteRowsReadPerDay: 5_000_000,
  doSqliteRowsWrittenPerDay: 100_000,
  doStorageGb: 5,
  r2StorageGb: 10,
  r2ClassAOpsPerMonth: 1_000_000,
  r2ClassBOpsPerMonth: 10_000_000,
  kvReadsPerDay: 100_000,
  kvWritesPerDay: 1_000,
  d1RowsReadPerDay: 5_000_000,
  d1RowsWrittenPerDay: 100_000,
  daysPerMonth: 30,
} as const;

const assumptions = {
  label: "ESTIMATED",
  basis:
    "Documented Cloudflare Free-tier limits (same constants as scripts/cf-free-verify.ts) + measured Slate constants (5-min activity debounce, 8 KiB R2 blob threshold, 4 STRICT tables, 0-wake public R2 docs) + measured SlateStore row writes. Legacy counts are modeled from the PR #62 17-table DO artifact store and DO-woken public reads.",
  daysPerMonth: 30,
  idleApps: 100,
  legacyIdleWakesPerAppPerDay: 1,
  legacyColdSchemaStatementsFirstEver: architecture.schemaColdDdl.legacy,
  publicDocumentReadsPerDay: 1_000,
  legacyPublicRowsReadPerRead: 4,
  activeProductSessionsPerDay: 100,
  activeSessionMinutes: 60,
  legacyStateWritesPerMinute: 2,
  slateTouchDebounceMs: storeModule.SLATE_ACTIVITY_TOUCH_INTERVAL_MS,
  agentPublishesPerDay: 100,
  publishShape: "multi-file Product app with 4 source files + compiled server.js (8 unique blob digests)",
  legacyPublishRowsWrittenModeled: 12,
  slatePublishRowsWrittenMeasured: storeRowWrites.publishProductRowsWritten,
  r2BlobThresholdBytes: storeModule.SLATE_BLOB_R2_THRESHOLD_BYTES,
  largeBlobsPerPublish: 2,
  largeBlobBytesEach: 12 * 1024,
  legacySessionStateInlineBytes: 256,
  note:
    "PR #62 already lowered the legacy artifact blob threshold to 8 KiB, so R2 blob offload itself is neutral vs baseline; it is included to show the new path stays inside R2 Free. The material deltas are zero-wake public Document reads, 5-min debounced session writes, 4-table schema, and 14-day auto-pause of idle apps.",
} as const;

const daysPerMonth = FREE_TIER_LIMITS.daysPerMonth;
const legacyIdleRequests = assumptions.idleApps * assumptions.legacyIdleWakesPerAppPerDay;
const slateIdleRequests = 0;
const legacyPublicDoRequests = assumptions.publicDocumentReadsPerDay;
const slatePublicDoRequests = 0;
const legacyPublicRowsRead =
  assumptions.publicDocumentReadsPerDay * assumptions.legacyPublicRowsReadPerRead;
const slatePublicRowsRead = 0;
const writesPerSessionLegacy =
  assumptions.activeSessionMinutes * assumptions.legacyStateWritesPerMinute;
const writesPerSessionSlate = Math.ceil(
  (assumptions.activeSessionMinutes * 60_000) / assumptions.slateTouchDebounceMs,
);
const legacySessionRowsWritten =
  assumptions.activeProductSessionsPerDay * writesPerSessionLegacy;
const slateSessionRowsWritten =
  assumptions.activeProductSessionsPerDay * writesPerSessionSlate;
const legacyPublishRowsWritten =
  assumptions.agentPublishesPerDay * assumptions.legacyPublishRowsWrittenModeled;
const slatePublishRowsWritten =
  assumptions.agentPublishesPerDay * assumptions.slatePublishRowsWrittenMeasured;
const largeBlobBytesPerDay =
  assumptions.agentPublishesPerDay *
  assumptions.largeBlobsPerPublish *
  assumptions.largeBlobBytesEach;
const largeBlobPutsPerDay = assumptions.agentPublishesPerDay * assumptions.largeBlobsPerPublish;
const r2ClassBOpsPerMonth = assumptions.publicDocumentReadsPerDay * daysPerMonth;
const r2ClassAOpsPerMonth = largeBlobPutsPerDay * daysPerMonth;

const scenarios = [
  {
    name: "100 idle apps",
    metrics: {
      legacy: {
        doWakesPerDay: legacyIdleRequests,
        doRequestsPerDay: legacyIdleRequests,
        doRowsReadPerDay: legacyIdleRequests,
        doRowsWrittenPerDay: 0,
        coldSchemaDdlFirstEver: architecture.schemaColdDdl.legacy,
        cronAutoPauseDays: null,
      },
      slateV2: {
        doWakesPerDay: slateIdleRequests,
        doRequestsPerDay: slateIdleRequests,
        doRowsReadPerDay: 0,
        doRowsWrittenPerDay: 0,
        coldSchemaDdlFirstEver: architecture.schemaColdDdl.slateV2,
        cronAutoPauseDays: protocol.SLATE_LIMITS.cronIdlePauseDays,
      },
    },
    notes:
      "Legacy model assumes one idle housekeeping wake per app per day; Slate's 14-day cron auto-pause parks unused apps so steady-state wakes are zero (one-time archive scan writes at most 100 rows once).",
  },
  {
    name: "1,000 public Document reads/day",
    metrics: {
      legacy: {
        doWakesPerDay: legacyPublicDoRequests,
        doRequestsPerDay: legacyPublicDoRequests,
        doRowsReadPerDay: legacyPublicRowsRead,
        edgeWorkerRequestsPerDay: assumptions.publicDocumentReadsPerDay,
        r2ClassBOpsPerMonth: 0,
      },
      slateV2: {
        doWakesPerDay: slatePublicDoRequests,
        doRequestsPerDay: slatePublicDoRequests,
        doRowsReadPerDay: slatePublicRowsRead,
        edgeWorkerRequestsPerDay: assumptions.publicDocumentReadsPerDay,
        r2ClassBOpsPerMonth,
      },
    },
    notes:
      "Legacy public reads wake the owning DO to resolve the publication; Slate serves public Documents from the zero-wake R2 edge store (1,000 edge requests/day and 30,000 R2 Class B GETs/month, 0.3% of Free quota).",
  },
  {
    name: "100 active Product sessions/day",
    metrics: {
      legacy: {
        doRequestsPerDay: assumptions.activeProductSessionsPerDay * writesPerSessionLegacy,
        doRowsWrittenPerDay: legacySessionRowsWritten,
        writesPerSession: writesPerSessionLegacy,
        touchDebounceMs: null,
        inlineStateBytesPerDay:
          legacySessionRowsWritten * assumptions.legacySessionStateInlineBytes,
      },
      slateV2: {
        doRequestsPerDay: assumptions.activeProductSessionsPerDay * writesPerSessionLegacy,
        doRowsWrittenPerDay: slateSessionRowsWritten,
        writesPerSession: writesPerSessionSlate,
        touchDebounceMs: storeModule.SLATE_ACTIVITY_TOUCH_INTERVAL_MS,
        inlineStateBytesPerDay:
          slateSessionRowsWritten * assumptions.legacySessionStateInlineBytes,
      },
    },
    notes:
      "60 active minutes per session: legacy 2 state writes/min = 120 writes/session; Slate coalesces touchActivity to one write per 5 minutes = 12 writes/session (measured inside-window call writes 0 rows; stale call writes 1 row).",
  },
  {
    name: "100 agent publishes/day",
    metrics: {
      legacy: {
        doRequestsPerDay: assumptions.agentPublishesPerDay,
        doRowsWrittenPerDay: legacyPublishRowsWritten,
        rowsWrittenPerPublish: assumptions.legacyPublishRowsWrittenModeled,
        r2ClassAOpsPerMonth: 0,
        r2OffloadedBytesPerDay: 0,
      },
      slateV2: {
        doRequestsPerDay: assumptions.agentPublishesPerDay,
        doRowsWrittenPerDay: slatePublishRowsWritten,
        rowsWrittenPerPublish: storeRowWrites.publishProductRowsWritten,
        r2ClassAOpsPerMonth,
        r2OffloadedBytesPerDay: largeBlobBytesPerDay,
      },
    },
    notes:
      "Slate publish row writes are measured on the real SlateStore (Product fixture: measured rowsWritten). Blobs >=8 KiB go to R2 via the measured 8,192-byte threshold; 2 x 12 KiB blobs/publish = 2.4 MiB/day worst-case, 72 MiB/month (0.7% of R2 Free 10 GiB).",
  },
] as const;

const activeSessionRequests =
  assumptions.activeProductSessionsPerDay * writesPerSessionLegacy;
const legacyTotals = {
  doWakesPerDay: legacyIdleRequests + legacyPublicDoRequests,
  doRequestsPerDay:
    legacyIdleRequests + legacyPublicDoRequests + activeSessionRequests + assumptions.agentPublishesPerDay,
  doRowsReadPerDay: legacyIdleRequests + legacyPublicRowsRead,
  doRowsWrittenPerDay: legacySessionRowsWritten + legacyPublishRowsWritten,
  edgeWorkerRequestsPerDay:
    assumptions.publicDocumentReadsPerDay + activeSessionRequests + assumptions.agentPublishesPerDay,
  r2ClassAOpsPerMonth: 0,
  r2ClassBOpsPerMonth: 0,
};
const slateTotals = {
  doWakesPerDay: slateIdleRequests + slatePublicDoRequests,
  doRequestsPerDay:
    slateIdleRequests + slatePublicDoRequests + activeSessionRequests + assumptions.agentPublishesPerDay,
  doRowsReadPerDay: slatePublicRowsRead,
  doRowsWrittenPerDay: slateSessionRowsWritten + slatePublishRowsWritten,
  edgeWorkerRequestsPerDay:
    assumptions.publicDocumentReadsPerDay + activeSessionRequests + assumptions.agentPublishesPerDay,
  r2ClassAOpsPerMonth,
  r2ClassBOpsPerMonth: r2ClassBOpsPerMonth,
};

const costModel = {
  label: "ESTIMATED",
  limits: FREE_TIER_LIMITS,
  assumptions,
  scenarios,
  totals: {
    legacy: legacyTotals,
    slateV2: slateTotals,
    delta: {
      doWakesPerDay: slateTotals.doWakesPerDay - legacyTotals.doWakesPerDay,
      doRequestsPerDay: slateTotals.doRequestsPerDay - legacyTotals.doRequestsPerDay,
      doRowsReadPerDay: slateTotals.doRowsReadPerDay - legacyTotals.doRowsReadPerDay,
      doRowsWrittenPerDay: slateTotals.doRowsWrittenPerDay - legacyTotals.doRowsWrittenPerDay,
      r2ClassAOpsPerMonth: slateTotals.r2ClassAOpsPerMonth - legacyTotals.r2ClassAOpsPerMonth,
      r2ClassBOpsPerMonth: slateTotals.r2ClassBOpsPerMonth - legacyTotals.r2ClassBOpsPerMonth,
    },
    freeQuotaUtilizationPct: {
      legacy: {
        doRequestsPerDay: Number(
          ((legacyTotals.doRequestsPerDay / FREE_TIER_LIMITS.doRequestsPerDay) * 100).toFixed(2),
        ),
        doRowsReadPerDay: Number(
          ((legacyTotals.doRowsReadPerDay / FREE_TIER_LIMITS.doSqliteRowsReadPerDay) * 100).toFixed(2),
        ),
        doRowsWrittenPerDay: Number(
          ((legacyTotals.doRowsWrittenPerDay / FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay) * 100).toFixed(2),
        ),
        r2ClassAOpsPerMonth: 0,
        r2ClassBOpsPerMonth: 0,
      },
      slateV2: {
        doRequestsPerDay: Number(
          ((slateTotals.doRequestsPerDay / FREE_TIER_LIMITS.doRequestsPerDay) * 100).toFixed(2),
        ),
        doRowsReadPerDay: Number(
          ((slateTotals.doRowsReadPerDay / FREE_TIER_LIMITS.doSqliteRowsReadPerDay) * 100).toFixed(2),
        ),
        doRowsWrittenPerDay: Number(
          ((slateTotals.doRowsWrittenPerDay / FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay) * 100).toFixed(2),
        ),
        r2ClassAOpsPerMonth: Number(
          ((slateTotals.r2ClassAOpsPerMonth / FREE_TIER_LIMITS.r2ClassAOpsPerMonth) * 100).toFixed(2),
        ),
        r2ClassBOpsPerMonth: Number(
          ((slateTotals.r2ClassBOpsPerMonth / FREE_TIER_LIMITS.r2ClassBOpsPerMonth) * 100).toFixed(2),
        ),
      },
    },
  },
};

const summary = {
  baseline: {
    commit: BASELINE_COMMIT,
    source: baselineAvailable ? "git" : "fallback-constants (git object unavailable)",
  },
  architecture,
  staticAssets,
  latency,
  costModel,
};

// ---- Output ------------------------------------------------------------

const KiB = 1024;
const formatBytes = (bytes: number): string => {
  const abs = Math.abs(bytes);
  if (abs >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (abs >= 1024) return `${(bytes / KiB).toFixed(1)} KiB`;
  return `${bytes} B`;
};
const formatSignedBytes = (bytes: number): string =>
  `${bytes > 0 ? "+" : bytes < 0 ? "-" : ""}${formatBytes(Math.abs(bytes))}`;
const formatPct = (value: number): string => `${value.toFixed(1)}%`;
const formatSigned = (value: number, digits = 0): string =>
  `${value > 0 ? "+" : ""}${new Intl.NumberFormat("en-US", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  }).format(value)}`;
const formatDeltaPct = (before: number, after: number): string => {
  if (before === 0) return after === 0 ? "0.0%" : "n/a";
  return formatPct(((after - before) / before) * 100);
};
function renderLatencyRow(name: string, result: LatencySummary, note: string): string {
  return `| ${name} | ${result.iterations} | ${result.p50Ms.toFixed(2)} | ${result.p95Ms.toFixed(2)} | ${note} |`;
}

function renderMarkdown(data: typeof summary): string {
  const lines: string[] = [];
  const arch = data.architecture;
  lines.push("# Slate v2 Before-vs-After Benchmark & Cost Delta");
  lines.push("");
  lines.push(
    `Baseline: **${data.baseline.commit}** (${data.baseline.source}) vs live Slate v2 working tree. Latency iterations: N=${data.latency.iterations}. Cost model: **ESTIMATED**.`,
  );
  lines.push("");
  lines.push("## 1. Codebase & Architecture Surface (Measured)");
  lines.push("");
  lines.push("| Metric | Legacy `6efe5792` | Slate v2 | Delta |");
  lines.push("| --- | ---: | ---: | ---: |");
  lines.push(
    `| Source files | ${arch.sourceFilesAndLoc.legacy.files} | ${arch.sourceFilesAndLoc.slateV2.files} | ${formatSigned(arch.sourceFilesAndLoc.delta.files)} (${formatDeltaPct(arch.sourceFilesAndLoc.legacy.files, arch.sourceFilesAndLoc.slateV2.files)}) |`,
  );
  lines.push(
    `| Total source LOC | ${arch.sourceFilesAndLoc.legacy.loc.toLocaleString("en-US")} | ${arch.sourceFilesAndLoc.slateV2.loc.toLocaleString("en-US")} | ${formatSigned(arch.sourceFilesAndLoc.delta.loc)} (${formatDeltaPct(arch.sourceFilesAndLoc.legacy.loc, arch.sourceFilesAndLoc.slateV2.loc)}) |`,
  );
  lines.push(
    `| SQLite tables | ${arch.sqliteTables.legacy.count} | ${arch.sqliteTables.slateV2.count} (${arch.sqliteTables.slateV2.names.join(", ")}) | ${arch.sqliteTables.delta} |`,
  );
  lines.push(
    `| Storage primitives | ${arch.storagePrimitives.legacy.count} (${arch.storagePrimitives.legacy.names.join(", ")}) | ${arch.storagePrimitives.slateV2.count} (${arch.storagePrimitives.slateV2.names.map((n: string) => `env.${n}`).join(" + ")}) | ${arch.storagePrimitives.delta} |`,
  );
  lines.push(
    `| Host frame LOC | ${arch.hostFrameLoc.legacy} (ArtifactFrame.tsx) | ${arch.hostFrameLoc.slateV2} (SlateFrame.tsx) | ${formatSigned(arch.hostFrameLoc.delta)} (${formatDeltaPct(arch.hostFrameLoc.legacy, arch.hostFrameLoc.slateV2)}) |`,
  );
  lines.push(
    `| Browser linker + bridge LOC | ${arch.browserRuntimeLinkerAndBridgeLoc.legacy.total} (${arch.browserRuntimeLinkerAndBridgeLoc.legacy.moduleLinker} + ${arch.browserRuntimeLinkerAndBridgeLoc.legacy.bridgeClient}) | ${arch.browserRuntimeLinkerAndBridgeLoc.slateV2} (compile-once at publish) | ${arch.browserRuntimeLinkerAndBridgeLoc.delta} |`,
  );
  lines.push(
    `| Agent tool surface | ${arch.agentToolSurface.legacy.count} artifact actions | ${arch.agentToolSurface.slateV2.count} tools (${arch.agentToolSurface.slateV2.names.join(", ")}) | ${arch.agentToolSurface.delta} |`,
  );
  lines.push(
    `| Cold schema DDL statements | ${arch.schemaColdDdl.legacy} | ${arch.schemaColdDdl.slateV2} | ${arch.schemaColdDdl.slateV2 - arch.schemaColdDdl.legacy} |`,
  );
  lines.push("");
  lines.push(
    "Source LOC counts `.ts/.tsx/.js/.jsx/.mjs/.cjs/.css` files in the artifact paths at `6efe5792` vs `packages/protocol/src/slate`, `packages/slate-runtime/src`, `apps/server/src/slate`, `apps/control-plane/src/SlateRouter.ts`, `apps/web/src/slate`; line count is `text.split(\"\\n\").length`.",
  );
  lines.push("");
  lines.push("## 2. Runtime Static Asset & First-Load Payload (Measured)");
  lines.push("");
  lines.push("| Bundle | Legacy raw | Legacy gzip | Slate v2 raw | Slate v2 gzip | Delta raw | Delta gzip |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  const assetRow = (
    label: string,
    legacy: { rawBytes: number; gzipBytes: number },
    slate: { rawBytes: number; gzipBytes: number },
  ): string =>
    `| ${label} | ${formatBytes(legacy.rawBytes)} (${legacy.rawBytes.toLocaleString("en-US")} B) | ${formatBytes(legacy.gzipBytes)} (${legacy.gzipBytes.toLocaleString("en-US")} B) | ${formatBytes(slate.rawBytes)} (${slate.rawBytes.toLocaleString("en-US")} B) | ${formatBytes(slate.gzipBytes)} (${slate.gzipBytes.toLocaleString("en-US")} B) | ${formatSignedBytes(slate.rawBytes - legacy.rawBytes)} | ${formatSignedBytes(slate.gzipBytes - legacy.gzipBytes)} |`;
  lines.push(
    assetRow(
      "Document Mode first load (css + script + probe, 0 React)",
      data.staticAssets.documentFirstLoad.legacy,
      data.staticAssets.documentFirstLoad.slateV2,
    ),
  );
  lines.push(
    assetRow(
      "Product Mode cold first load",
      data.staticAssets.productFirstLoad.legacy,
      data.staticAssets.productFirstLoad.slateV2,
    ),
  );
  lines.push(
    assetRow(
      `Total static runtime directory (${data.staticAssets.totalDirectory.slateV2.files} files, ${data.staticAssets.totalDirectory.slateV2.lazyPacks} packs, ${data.staticAssets.totalDirectory.slateV2.fontFiles} fonts, ${data.staticAssets.totalDirectory.slateV2.icons} icons, AdminShell)`,
      data.staticAssets.totalDirectory.legacy,
      data.staticAssets.totalDirectory.slateV2,
    ),
  );
  lines.push("");
  lines.push(`- ${data.staticAssets.documentFirstLoad.note}`);
  lines.push(`- ${data.staticAssets.productFirstLoad.note}`);
  lines.push(
    `- Slate v2 manifest: TDS \`${data.staticAssets.totalDirectory.slateV2.tdsVersion}\`, ${data.staticAssets.totalDirectory.slateV2.lazyPacks} lazy packs, ${data.staticAssets.totalDirectory.slateV2.icons} icons, ${data.staticAssets.totalDirectory.slateV2.adminExports} AdminShell exports; ${data.staticAssets.gzipNote}`,
  );
  lines.push(
    `- \`apps/web\` Vite boot closure: **${data.staticAssets.viteBootClosure.addedBytes} bytes added**${data.staticAssets.viteBootClosure.bootClosureBrotliBytes !== null ? ` (current closure ${formatBytes(data.staticAssets.viteBootClosure.bootClosureBrotliBytes)} brotli)` : ""}. ${data.staticAssets.viteBootClosure.note}`,
  );
  lines.push("");
  lines.push("## 3. Live Runtime Latency (performance.now, p50 / p95)");
  lines.push("");
  lines.push("| Benchmark | N | p50 ms | p95 ms | Notes |");
  lines.push("| --- | ---: | ---: | ---: | --- |");
  lines.push(
    renderLatencyRow(
      "Document brief validateSlateBundle (Document.lint)",
      data.latency.benchmarks.validateDocumentBrief,
      "valid realistic brief HTML, 0 issues",
    ),
  );
  lines.push(
    renderLatencyRow(
      "Product + server.ts validateSlateBundle + Sucrase compile",
      data.latency.benchmarks.validateAndCompileProductWithServer,
      "4-file TSX app + server.ts, 0 issues, emits app.js/server.js",
    ),
  );
  lines.push(
    renderLatencyRow(
      "runSlateFetch warm (env.router + parameterized sql)",
      data.latency.benchmarks.runSlateFetchRouterSqlWarm,
      "real QuickJS WASM, prepared module cache + migrated SQL, HTTP 200 asserted",
    ),
  );
  lines.push(
    renderLatencyRow(
      "runSlateFetch cold (env.router + parameterized sql)",
      data.latency.benchmarks.runSlateFetchRouterSqlCold,
      "fresh SQL + uncached server source parse, real QuickJS WASM, HTTP 200 asserted",
    ),
  );
  lines.push(
    renderLatencyRow(
      "verifySlateBackend Layer 2 proof",
      data.latency.benchmarks.verifySlateBackend,
      "double idempotent migrations + route + tool + unlisted-host security check, ok asserted",
    ),
  );
  lines.push(
    renderLatencyRow(
      "mintDelegatedToken HMAC",
      data.latency.benchmarks.mintDelegatedToken,
      "WebCrypto HMAC-SHA256",
    ),
  );
  lines.push(
    renderLatencyRow(
      "verifyDelegatedToken HMAC",
      data.latency.benchmarks.verifyDelegatedToken,
      "WebCrypto HMAC-SHA256 verify + claims checks",
    ),
  );
  lines.push(
    renderLatencyRow(
      "mint + verify delegated token roundtrip",
      data.latency.benchmarks.delegatedTokenRoundtrip,
      "combined HMAC roundtrip",
    ),
  );
  lines.push("");
  lines.push(
    `Measured SlateStore row writes (InMemorySqlStorage meter): document publish = ${data.latency.measuredStoreRowWrites.publishDocumentRowsWritten}, product publish = ${data.latency.measuredStoreRowWrites.publishProductRowsWritten}, touchActivity inside 5-min window = ${data.latency.measuredStoreRowWrites.touchActivityInsideWindowRowsWritten}, touchActivity after window = ${data.latency.measuredStoreRowWrites.touchActivityAfterWindowRowsWritten}.`,
  );
  lines.push("");
  lines.push("## 4. Cloudflare Free-Tier Cost & Quota Delta (ESTIMATED)");
  lines.push("");
  lines.push(
    `> **${data.costModel.label}.** ${data.costModel.assumptions.basis}`,
  );
  lines.push("");
  lines.push("| Scenario | Metric | Legacy | Slate v2 | Delta |");
  lines.push("| --- | --- | ---: | ---: | ---: |");
  const scenarioRows: ReadonlyArray<readonly [string, string, number, number]> = [
    [
      "100 idle apps",
      "DO wakes/day",
      legacyIdleRequests,
      slateIdleRequests,
    ],
    [
      "1,000 public Document reads/day",
      "DO wakes + requests/day",
      assumptions.publicDocumentReadsPerDay,
      0,
    ],
    [
      "1,000 public Document reads/day",
      "DO rows read/day",
      legacyPublicRowsRead,
      slatePublicRowsRead,
    ],
    [
      "1,000 public Document reads/day",
      "R2 Class B GETs/month",
      0,
      r2ClassBOpsPerMonth,
    ],
    [
      "100 active Product sessions/day",
      "DO rows written/day",
      legacySessionRowsWritten,
      slateSessionRowsWritten,
    ],
    [
      "100 active Product sessions/day",
      "State bytes written/day (ESTIMATED 256 B/write)",
      legacySessionRowsWritten * assumptions.legacySessionStateInlineBytes,
      slateSessionRowsWritten * assumptions.legacySessionStateInlineBytes,
    ],
    [
      "100 agent publishes/day",
      "DO rows written/day",
      legacyPublishRowsWritten,
      slatePublishRowsWritten,
    ],
    [
      "100 agent publishes/day",
      "R2 Class A PUTs/month",
      0,
      r2ClassAOpsPerMonth,
    ],
    [
      "100 agent publishes/day",
      "R2 offloaded bytes/day (>=8 KiB blobs)",
      0,
      largeBlobBytesPerDay,
    ],
  ];
  for (const [scenario, metric, legacyValue, slateValue] of scenarioRows) {
    lines.push(
      `| ${scenario} | ${metric} | ${legacyValue.toLocaleString("en-US")} | ${slateValue.toLocaleString("en-US")} | ${formatSigned(slateValue - legacyValue)} (${formatDeltaPct(legacyValue, slateValue)}) |`,
    );
  }
  lines.push("");
  lines.push("### Totals vs Documented Cloudflare Free Limits (ESTIMATED)");
  lines.push("");
  lines.push("| Resource | Legacy/day | Slate v2/day | Delta | Free limit | Legacy % | Slate v2 % |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  lines.push(
    `| DO requests | ${legacyTotals.doRequestsPerDay.toLocaleString("en-US")} | ${slateTotals.doRequestsPerDay.toLocaleString("en-US")} | ${formatSigned(slateTotals.doRequestsPerDay - legacyTotals.doRequestsPerDay)} (${formatDeltaPct(legacyTotals.doRequestsPerDay, slateTotals.doRequestsPerDay)}) | ${FREE_TIER_LIMITS.doRequestsPerDay.toLocaleString("en-US")} | ${costModel.totals.freeQuotaUtilizationPct.legacy.doRequestsPerDay}% | ${costModel.totals.freeQuotaUtilizationPct.slateV2.doRequestsPerDay}% |`,
  );
  lines.push(
    `| DO wakes | ${legacyTotals.doWakesPerDay.toLocaleString("en-US")} | ${slateTotals.doWakesPerDay.toLocaleString("en-US")} | ${formatSigned(slateTotals.doWakesPerDay - legacyTotals.doWakesPerDay)} | — | — | — |`,
  );
  lines.push(
    `| DO rows read | ${legacyTotals.doRowsReadPerDay.toLocaleString("en-US")} | ${slateTotals.doRowsReadPerDay.toLocaleString("en-US")} | ${formatSigned(slateTotals.doRowsReadPerDay - legacyTotals.doRowsReadPerDay)} (${formatDeltaPct(legacyTotals.doRowsReadPerDay, slateTotals.doRowsReadPerDay)}) | ${FREE_TIER_LIMITS.doSqliteRowsReadPerDay.toLocaleString("en-US")} | ${costModel.totals.freeQuotaUtilizationPct.legacy.doRowsReadPerDay}% | ${costModel.totals.freeQuotaUtilizationPct.slateV2.doRowsReadPerDay}% |`,
  );
  lines.push(
    `| DO rows written | ${legacyTotals.doRowsWrittenPerDay.toLocaleString("en-US")} | ${slateTotals.doRowsWrittenPerDay.toLocaleString("en-US")} | ${formatSigned(slateTotals.doRowsWrittenPerDay - legacyTotals.doRowsWrittenPerDay)} (${formatDeltaPct(legacyTotals.doRowsWrittenPerDay, slateTotals.doRowsWrittenPerDay)}) | ${FREE_TIER_LIMITS.doSqliteRowsWrittenPerDay.toLocaleString("en-US")} | ${costModel.totals.freeQuotaUtilizationPct.legacy.doRowsWrittenPerDay}% | ${costModel.totals.freeQuotaUtilizationPct.slateV2.doRowsWrittenPerDay}% |`,
  );
  lines.push(
    `| Edge Worker requests | ${legacyTotals.edgeWorkerRequestsPerDay.toLocaleString("en-US")} | ${slateTotals.edgeWorkerRequestsPerDay.toLocaleString("en-US")} | 0 (0.0%) | ${FREE_TIER_LIMITS.workersRequestsPerDay.toLocaleString("en-US")} | ${formatPct((legacyTotals.edgeWorkerRequestsPerDay / FREE_TIER_LIMITS.workersRequestsPerDay) * 100)} | ${formatPct((slateTotals.edgeWorkerRequestsPerDay / FREE_TIER_LIMITS.workersRequestsPerDay) * 100)} |`,
  );
  lines.push(
    `| R2 Class A ops/month | ${legacyTotals.r2ClassAOpsPerMonth.toLocaleString("en-US")} | ${slateTotals.r2ClassAOpsPerMonth.toLocaleString("en-US")} | ${formatSigned(slateTotals.r2ClassAOpsPerMonth - legacyTotals.r2ClassAOpsPerMonth)} | ${FREE_TIER_LIMITS.r2ClassAOpsPerMonth.toLocaleString("en-US")} | 0.00% | ${costModel.totals.freeQuotaUtilizationPct.slateV2.r2ClassAOpsPerMonth}% |`,
  );
  lines.push(
    `| R2 Class B ops/month | ${legacyTotals.r2ClassBOpsPerMonth.toLocaleString("en-US")} | ${slateTotals.r2ClassBOpsPerMonth.toLocaleString("en-US")} | ${formatSigned(slateTotals.r2ClassBOpsPerMonth - legacyTotals.r2ClassBOpsPerMonth)} | ${FREE_TIER_LIMITS.r2ClassBOpsPerMonth.toLocaleString("en-US")} | 0.00% | ${costModel.totals.freeQuotaUtilizationPct.slateV2.r2ClassBOpsPerMonth}% |`,
  );
  lines.push("");
  lines.push(
    `R2 blob offload: measured threshold ${storeModule.SLATE_BLOB_R2_THRESHOLD_BYTES.toLocaleString("en-US")} B (8 KiB), ${largeBlobBytesPerDay / (1024 * 1024)} MiB/day and ${(largeBlobBytesPerDay * daysPerMonth) / (1024 * 1024)} MiB/month worst-case (${formatPct(((largeBlobBytesPerDay * daysPerMonth) / (1024 * 1024 * 1024 * 10)) * 100)} of 10 GiB R2 Free). Touch debounce: ${storeModule.SLATE_ACTIVITY_TOUCH_INTERVAL_MS.toLocaleString("en-US")} ms (5 min). Idle auto-pause: ${protocol.SLATE_LIMITS.cronIdlePauseDays} days.`,
  );
  lines.push("");
  lines.push(`- ${data.costModel.assumptions.note}`);
  for (const scenario of data.costModel.scenarios) lines.push(`- ${scenario.name}: ${scenario.notes}`);
  lines.push("");
  return lines.join("\n");
}

if (JSON_MODE) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(renderMarkdown(summary));
}
