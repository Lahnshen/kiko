import { RUNTIME_EXPORT_MANIFEST } from "@kiko/artifact-runtime/catalog";
import {
  ARTIFACT_LIMITS,
  ARTIFACT_RUNTIME_VERSION,
  isPinnedRuntimeImport,
  normalizeArtifactPath,
  type ArtifactFileMap,
  type ArtifactManifest,
  type ArtifactPatchOp,
  type ArtifactValidationIssue,
  type ArtifactValidationResult,
} from "@kiko/protocol/artifacts";
import {
  canStartRegexLiteral,
  extractServerExportedActions,
  findClosestMatches,
  scanArtifactJs,
  scanRegexLiteralEnd,
  validateArtifactManifestTriggers,
} from "./artifact-esm-scan.js";

const IMPORT_SUGGESTIONS: Readonly<Record<string, string>> = {
  react: 'Use "preact" and "preact/hooks" (or "@tock/runtime" / "preact/compat") directly.',
  "react-dom": 'Use "preact" (Tock mounts your default export automatically).',
  "react-dom/client": 'Use "preact" (Tock mounts your default export automatically).',
  "@ui-sdk/react": 'Use "@ui-sdk/web" custom elements or "@tock/ui" components directly.',
  "framer-motion": 'Use "motion/mini" (animate, animateSequence) or CSS transitions.',
  motion: 'Import from "motion/mini" instead of "motion".',
  recharts:
    'Use "@tock/charts" (EvilCharts on ECharts: AreaChart, LineChart, BarChart, ComposedChart, PieChart, RadialChart, RadarChart, SankeyChart, HeatmapChart).',
  "chart.js": 'Use "@tock/charts" (EvilCharts on ECharts).',
  echarts: 'Use "@tock/charts" (pre-themed EvilCharts on ECharts).',
  d3: 'Use "@tock/charts" for charts or plain SVG/Canvas in Preact.',
  "lucide-react": 'Use "@tock/icons" (Hugeicons) with <Icon icon={...} /> from "@tock/ui".',
  "@hugeicons/react": 'Use "@tock/icons" with <Icon icon={...} /> from "@tock/ui".',
  "@hugeicons/core-free-icons": 'Import icons from "@tock/icons" instead of "@hugeicons/core-free-icons".',
  sonner: 'Use { Toaster, toast } from "@tock/ui".',
  clsx: 'Use { cx } from "@tock/ui".',
  classnames: 'Use { cx } from "@tock/ui".',
  "tailwind-merge": 'Use { cx } from "@tock/ui".',
  "date-fns": 'Use "dayjs" (or native Intl.DateTimeFormat) for dates and "rrule" for recurrence.',
  lodash: "Use native ES2022 array/object helpers (no external utility library needed).",
};

const SPECIAL_EXPORT_SUGGESTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "@tock/ui": {
    Typography: 'Use { Heading, Text, Lead, Muted, InlineCode } from "@tock/ui".',
    Sonner: 'Use { Toaster, toast } from "@tock/ui".',
    Modal: 'Use { Dialog, DialogContent, DialogHeader, DialogTitle } from "@tock/ui".',
  },
  "@tock/charts": {
    XAxis: "Compound sub-components live on the chart, e.g. AreaChart.XAxis, BarChart.XAxis, LineChart.XAxis.",
    YAxis: "Compound sub-components live on the chart, e.g. AreaChart.YAxis, BarChart.YAxis, LineChart.YAxis.",
    Tooltip: "Compound sub-components live on the chart, e.g. AreaChart.Tooltip, BarChart.Tooltip.",
    Legend: "Compound sub-components live on the chart, e.g. AreaChart.Legend, BarChart.Legend, or LegendOverlay.",
    CartesianGrid: "Use AreaChart.Grid / BarChart.Grid / LineChart.Grid.",
    ResponsiveContainer: "Charts auto-size to their container; pass height={260} or style={{ height: 260 }} directly on the chart.",
  },
  "@tock/icons": {
    TrendingUpIcon: "Try ChartUpIcon or ArrowUpRight01Icon from @tock/icons.",
    TrashIcon: "Try Delete02Icon from @tock/icons.",
    XIcon: "Try Cancel01Icon from @tock/icons.",
    CheckIcon: "Try Tick01Icon or Tick02Icon from @tock/icons.",
    PlusIcon: "Try Add01Icon or PlusSignIcon from @tock/icons.",
  },
};

const JS_EXTENSIONS = new Set([".js", ".mjs"]);
const ALLOWED_EXTENSIONS = new Set([".js", ".mjs", ".css", ".json", ".svg", ".md", ".txt"]);

const DEFAULT_EXPORT_RE = /(?:^|[;\n\r])\s*export\s+(?:default\b|\{[^}]*\bas\s+default\b)/m;
const DATA_SLOT_CALL_RE = /\bdata\.(?:read|subscribe|peek)\s*\(\s*(["'])([^"']+)\1/g;
const ACTION_CALL_RE = /\bactions\.invoke\s*\(\s*(["'])([^"']+)\1/g;
const STATE_SCOPE_CALL_RE = /\bstate\.(?:get|patch|subscribe)\s*\(\s*(["'])(personal|shared|draft)\1/g;
const EXPORT_FILE_CALL_RE = /\bexportFile\s*\(/g;
const BROWSER_NETWORK_CALL_RE = /(?<![.\w$])(?:(?:window|globalThis|self)\s*\.\s*)?(?:fetch\s*\(|new\s+(?:XMLHttpRequest|WebSocket|EventSource)\s*\()/g;

function extOf(path: string): string {
  const idx = path.lastIndexOf(".");
  return idx >= 0 ? path.slice(idx).toLowerCase() : "";
}

function lineAndColumn(source: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, column: offset - lastNl };
}

function checkBalancedSyntax(path: string, source: string): ArtifactValidationIssue | null {
  const stack: Array<{ readonly ch: string; readonly offset: number }> = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let quote: '"' | "'" | "`" | null = null;
  let templateDepth = 0;
  const templateBraceDepths: number[] = [];
  let prevNonWs = "";
  let prevWord = "";

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (quote === "`" && ch === "$" && next === "{") {
        templateDepth += 1;
        templateBraceDepths.push(stack.length);
        stack.push({ ch: "{", offset: i + 1 });
        quote = null;
        prevNonWs = "{";
        prevWord = "";
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        prevNonWs = ch;
        prevWord = "";
      }
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        const pos = lineAndColumn(source, start);
        return { code: "syntax_error", path, ...pos, message: "Unterminated block comment." };
      }
      continue;
    }

    if (ch === "/" && canStartRegexLiteral(prevNonWs, prevWord)) {
      const end = scanRegexLiteralEnd(source, i);
      if (end > i + 1) {
        i = end - 1;
        prevNonWs = "/";
        prevWord = "";
        continue;
      }
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      prevNonWs = ch;
      prevWord = "";
      continue;
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push({ ch, offset: i });
      prevNonWs = ch;
      prevWord = "";
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack.pop();
      if (!top || top.ch !== pairs[ch]) {
        const pos = lineAndColumn(source, i);
        return {
          code: "syntax_error",
          path,
          ...pos,
          message: `Unexpected closing "${ch}".`,
        };
      }
      if (ch === "}" && templateDepth > 0 && templateBraceDepths[templateBraceDepths.length - 1] === stack.length) {
        templateBraceDepths.pop();
        templateDepth -= 1;
        quote = "`";
      }
      prevNonWs = ch;
      prevWord = "";
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) i += 1;
      prevWord = source.slice(start, i);
      prevNonWs = source[i - 1]!;
      i -= 1;
      continue;
    }

    prevNonWs = ch;
    prevWord = "";
  }

  if (quote) {
    const pos = lineAndColumn(source, source.length - 1);
    return {
      code: "syntax_error",
      path,
      ...pos,
      message: `Unterminated ${quote === "`" ? "template literal" : "string literal"}.`,
    };
  }
  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    const pos = lineAndColumn(source, unclosed.offset);
    return {
      code: "syntax_error",
      path,
      ...pos,
      message: `Unclosed "${unclosed.ch}".`,
    };
  }
  return null;
}

function resolveRelative(fromPath: string, specifier: string, files: ReadonlySet<string>): string | null {
  const fromParts = fromPath.split("/").slice(0, -1);
  const resolved = [...fromParts];
  for (const part of specifier.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  const base = resolved.join("/");
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, `${base}/index.js`, `${base}/index.mjs`]) {
    const normalized = normalizeArtifactPath(candidate);
    if (normalized && files.has(normalized)) return normalized;
  }
  return null;
}

function suggestionForDisallowedImport(spec: string): string | undefined {
  if (IMPORT_SUGGESTIONS[spec]) return IMPORT_SUGGESTIONS[spec];
  if (spec.startsWith("@radix-ui/")) return 'Use "@tock/ui" components (built on @ui-sdk/web) instead of @radix-ui/*.';
  if (spec.startsWith("@ui-sdk/web/")) return 'Use a valid @ui-sdk/web subpath or import components from "@tock/ui" (call discover to list valid subpaths).';
  if (spec.startsWith("@shadcn/") || spec.startsWith("@/components/ui/")) return 'Import UI components directly from "@tock/ui".';
  return undefined;
}

function detectImportCycles(graph: ReadonlyMap<string, ReadonlySet<string>>): string[] | null {
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 1);
    stack.push(node);
    const neighbors = graph.get(node);
    if (neighbors) {
      for (const next of neighbors) {
        const st = state.get(next);
        if (st === 1) {
          const idx = stack.indexOf(next);
          return [...stack.slice(idx), next];
        }
        if (!st) {
          const cycle = dfs(next);
          if (cycle) return cycle;
        }
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const node of graph.keys()) {
    if (!state.get(node)) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }
  return null;
}

export function validateArtifactDraft(manifest: ArtifactManifest, rawFiles: ArtifactFileMap): ArtifactValidationResult {
  const issues: ArtifactValidationIssue[] = [];
  const imports = new Set<string>();

  if (!manifest.title.trim() || manifest.title.length > ARTIFACT_LIMITS.maxTitleLength) {
    issues.push({
      code: "invalid_manifest",
      message: `Title must be 1..${ARTIFACT_LIMITS.maxTitleLength} characters.`,
    });
  }
  if (manifest.runtimeVersion !== ARTIFACT_RUNTIME_VERSION) {
    issues.push({
      code: "invalid_manifest",
      message: `Unsupported runtimeVersion "${manifest.runtimeVersion}". Expected "${ARTIFACT_RUNTIME_VERSION}".`,
    });
  }

  const normalizedEntry = normalizeArtifactPath(manifest.entry);
  if (!normalizedEntry || !JS_EXTENSIONS.has(extOf(normalizedEntry))) {
    issues.push({
      code: "missing_entry",
      path: manifest.entry,
      message: `Entry must be a safe relative .js or .mjs file path (got "${manifest.entry}").`,
    });
  }

  const normalizedFiles = new Map<string, string>();
  const encoder = new TextEncoder();
  let totalBytes = 0;

  for (const [rawPath, content] of Object.entries(rawFiles)) {
    if (typeof content !== "string") {
      issues.push({
        code: "invalid_path",
        path: rawPath,
        message: `File "${rawPath}" content must be a string.`,
      });
      continue;
    }
    const normalized = normalizeArtifactPath(rawPath);
    if (!normalized) {
      issues.push({
        code: "invalid_path",
        path: rawPath,
        message: `Unsafe or invalid artifact file path: "${rawPath}".`,
      });
      continue;
    }
    const ext = extOf(normalized);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      issues.push({
        code: "invalid_path",
        path: normalized,
        message: `Unsupported artifact file extension "${ext}". Allowed: ${[...ALLOWED_EXTENSIONS].join(", ")}.`,
        suggestion: ext === ".jsx" || ext === ".ts" || ext === ".tsx"
          ? 'Artifacts execute plain ES2022 .js/.mjs in the browser without a build step — use .js with html`...` from "@tock/runtime".'
          : undefined,
      });
      continue;
    }
    const bytes = encoder.encode(content).byteLength;
    if (bytes > ARTIFACT_LIMITS.maxFileBytes) {
      issues.push({
        code: "budget_exceeded",
        path: normalized,
        message: `File "${normalized}" is ${bytes} bytes (max ${ARTIFACT_LIMITS.maxFileBytes}).`,
      });
    }
    totalBytes += bytes;
    normalizedFiles.set(normalized, content);
  }

  if (normalizedFiles.size === 0) {
    issues.push({ code: "missing_entry", message: "Artifact must contain at least one file." });
  }
  if (normalizedFiles.size > ARTIFACT_LIMITS.maxFiles) {
    issues.push({
      code: "budget_exceeded",
      message: `Artifact has ${normalizedFiles.size} files (max ${ARTIFACT_LIMITS.maxFiles}).`,
    });
  }
  if (totalBytes > ARTIFACT_LIMITS.maxTotalBytes) {
    issues.push({
      code: "budget_exceeded",
      message: `Artifact total size is ${totalBytes} bytes (max ${ARTIFACT_LIMITS.maxTotalBytes}).`,
    });
  }

  const fileSet = new Set(normalizedFiles.keys());
  if (normalizedEntry && !fileSet.has(normalizedEntry)) {
    issues.push({
      code: "missing_entry",
      path: normalizedEntry,
      message: `Declared entry file "${normalizedEntry}" does not exist in files.`,
    });
  }

  const serverEntry = normalizeArtifactPath(manifest.serverEntry ?? "server.js");
  const serverSource = serverEntry ? normalizedFiles.get(serverEntry) : undefined;
  const serverExports = serverSource ? extractServerExportedActions(serverSource) : { names: [], hasDefaultHandler: false };
  validateArtifactManifestTriggers(manifest.triggers, issues);

  const perms = manifest.permissions ?? { stateScopes: ["personal"], datasets: [], actions: [] };
  const allowedDatasets = new Set([
    ...(perms.datasets ?? []),
    ...(manifest.datasets?.map((d) => d.slot) ?? []),
  ]);
  const allowedActions = new Set([
    ...(perms.actions ?? []),
    ...(manifest.actions?.map((a) => a.name) ?? []),
    ...serverExports.names,
  ]);
  const allowedScopes = new Set(perms.stateScopes ?? []);
  const relativeGraph = new Map<string, Set<string>>();

  for (const [path, content] of normalizedFiles) {
    const ext = extOf(path);
    if (ext === ".json") {
      try {
        JSON.parse(content);
      } catch (error) {
        issues.push({
          code: "syntax_error",
          path,
          message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      continue;
    }

    if (!JS_EXTENSIONS.has(ext)) continue;

    const balanceErr = checkBalancedSyntax(path, content);
    if (balanceErr) {
      issues.push(balanceErr);
      continue;
    }

    const scan = scanArtifactJs(content);
    const deps = new Set<string>();
    relativeGraph.set(path, deps);

    if (scan.tsSyntaxOffset !== null) {
      const pos = lineAndColumn(content, scan.tsSyntaxOffset);
      issues.push({
        code: "unsupported_syntax",
        path,
        ...pos,
        message: "TypeScript-only syntax (interface / type / enum / import type) cannot run directly in the browser.",
        suggestion: "Write plain ES2022 JavaScript without TypeScript type declarations or type-only imports.",
      });
    }

    if (scan.jsxSyntaxOffset !== null) {
      const pos = lineAndColumn(content, scan.jsxSyntaxOffset);
      issues.push({
        code: "unsupported_syntax",
        path,
        ...pos,
        message: "Raw JSX syntax cannot run in the sandboxed ES module runtime.",
        suggestion: 'Import { html } from "@tock/runtime" and write html`<${Card}>...<//>` tagged templates instead of JSX.',
      });
    }

    if (path === normalizedEntry && !DEFAULT_EXPORT_RE.test(scan.codeOnly)) {
      issues.push({
        code: "missing_default_export",
        path,
        message: `Entry file "${path}" must export a default component (e.g. export default function App() { ... }).`,
      });
    }

    for (const imp of scan.imports) {
      const pos = lineAndColumn(content, imp.offset);
      if (imp.isTypeOnly) continue;
      if (imp.specifier.startsWith(".")) {
        const resolved = resolveRelative(path, imp.specifier, fileSet);
        if (!resolved) {
          issues.push({
            code: "unresolved_relative_import",
            path,
            ...pos,
            specifier: imp.specifier,
            message: `Relative ${imp.kind === "dynamic" ? "dynamic " : ""}import "${imp.specifier}" does not match any file in this artifact.`,
          });
        } else if (imp.kind === "static" && JS_EXTENSIONS.has(extOf(resolved))) {
          deps.add(resolved);
        }
      } else if (isPinnedRuntimeImport(imp.specifier)) {
        imports.add(imp.specifier);
        const manifestSpec = RUNTIME_EXPORT_MANIFEST[imp.specifier];
        if (manifestSpec && imp.kind === "static") {
          if (imp.hasDefault && !manifestSpec.hasDefault) {
            issues.push({
              code: "unknown_export",
              path,
              ...pos,
              specifier: imp.specifier,
              message: `"${imp.specifier}" does not have a default export.`,
              suggestion: `Use named imports: import { ${manifestSpec.named.slice(0, 4).join(", ")} } from "${imp.specifier}".`,
            });
          }
          if (imp.named.length > 0) {
            const exportSet = new Set(manifestSpec.named);
            for (const sym of imp.named) {
              if (!exportSet.has(sym)) {
                const special = SPECIAL_EXPORT_SUGGESTIONS[imp.specifier]?.[sym];
                const closest = findClosestMatches(sym, manifestSpec.named, 4);
                issues.push({
                  code: "unknown_export",
                  path,
                  ...pos,
                  specifier: `${imp.specifier}#${sym}`,
                  message: `"${sym}" is not exported by "${imp.specifier}".`,
                  suggestion:
                    special ??
                    (closest.length > 0
                      ? `Did you mean: ${closest.join(", ")}?`
                      : `Call artifact(action: "discover") to inspect available exports for "${imp.specifier}".`),
                });
              }
            }
          }
        }
      } else {
        issues.push({
          code: "disallowed_import",
          path,
          ...pos,
          specifier: imp.specifier,
          message: `${imp.kind === "dynamic" ? "Dynamic import" : "Import"} "${imp.specifier}" is not available in the pinned artifact runtime.`,
          suggestion: suggestionForDisallowedImport(imp.specifier),
        });
      }
    }

    for (const dyn of scan.dynamicInvalid) {
      const pos = lineAndColumn(content, dyn.offset);
      issues.push({
        code: "disallowed_import",
        path,
        ...pos,
        specifier: dyn.raw,
        message: "Dynamic import() must use a static string literal specifier.",
      });
    }

    if (path !== serverEntry) {
      for (const match of scan.codeOnly.matchAll(BROWSER_NETWORK_CALL_RE)) {
        const idx = match.index ?? 0;
        if (/\bfunction\s+$/.test(scan.codeOnly.slice(Math.max(0, idx - 16), idx))) continue;
        issues.push({
          code: "invalid_permission",
          path,
          ...lineAndColumn(content, idx),
          specifier: match[0].trim(),
          message: 'Browser artifact files run under CSP connect-src "none", so direct fetch()/XHR/WebSocket calls always fail.',
          suggestion: 'Move SQL/HTTP/MCP work into server.js and call it from app.js via `import { actions } from "@tock/artifacts"; await actions.invoke("name", args)` (or `useAction` / `useCollection`).',
        });
      }
    }

    // Check data/action/state/exportFile references against manifest permissions (using original source for string args, masked for comments)
    for (const match of content.matchAll(DATA_SLOT_CALL_RE)) {
      const idx = match.index ?? 0;
      if (scan.codeOnly[idx] !== "d") continue; // inside comment or string
      const slot = match[2]!;
      if (!allowedDatasets.has(slot)) {
        const pos = lineAndColumn(content, idx);
        issues.push({
          code: "undeclared_dataset",
          path,
          ...pos,
          specifier: slot,
          message: `Dataset slot "${slot}" is referenced but not declared in datasets (pass datasets: ["${slot}"] in tool args or manifest.permissions.datasets).`,
        });
      }
    }

    for (const match of content.matchAll(ACTION_CALL_RE)) {
      const idx = match.index ?? 0;
      if (scan.codeOnly[idx] !== "a") continue;
      const action = match[2]!;
      if (!serverExports.hasDefaultHandler && !allowedActions.has(action)) {
        const pos = lineAndColumn(content, idx);
        issues.push({
          code: "undeclared_action",
          path,
          ...pos,
          specifier: action,
          message: `Action "${action}" is invoked but not declared in actions (pass actions: ["${action}"] in tool args or export it from server.js).`,
        });
      }
    }

    for (const match of content.matchAll(STATE_SCOPE_CALL_RE)) {
      const idx = match.index ?? 0;
      if (scan.codeOnly[idx] !== "s") continue;
      const scope = match[2] as "personal" | "shared" | "draft";
      if (!allowedScopes.has(scope)) {
        const pos = lineAndColumn(content, idx);
        issues.push({
          code: "invalid_permission",
          path,
          ...pos,
          specifier: scope,
          message: `State scope "${scope}" is used but not declared in stateScopes (pass stateScopes: ["${scope}"]).`,
        });
      }
    }

    if (perms.export === false) {
      for (const match of content.matchAll(EXPORT_FILE_CALL_RE)) {
        const idx = match.index ?? 0;
        if (scan.codeOnly[idx] !== "e") continue;
        const pos = lineAndColumn(content, idx);
        issues.push({
          code: "invalid_permission",
          path,
          ...pos,
          specifier: "export",
          message: 'exportFile() is called but manifest.permissions.export is disabled.',
        });
      }
    }
  }

  const cycle = detectImportCycles(relativeGraph);
  if (cycle) {
    issues.push({
      code: "circular_import",
      path: cycle[0],
      message: `Circular relative import detected: ${cycle.join(" -> ")}.`,
      suggestion: "Extract shared helpers/state into a leaf module that both files import.",
    });
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, imports: [...imports].sort(), totalBytes, fileCount: normalizedFiles.size };
}

export function applyArtifactPatchOps(
  baseFiles: ArtifactFileMap,
  ops: readonly ArtifactPatchOp[],
): { readonly ok: true; readonly files: Record<string, string> } | { readonly ok: false; readonly error: string } {
  const next: Record<string, string> = { ...baseFiles };

  for (const op of ops) {
    switch (op.kind) {
      case "create": {
        const path = normalizeArtifactPath(op.path);
        if (!path) return { ok: false, error: `Invalid file path: ${op.path}` };
        if (path in next) return { ok: false, error: `File already exists: ${path}` };
        next[path] = op.content;
        break;
      }
      case "replace": {
        const path = normalizeArtifactPath(op.path);
        if (!path) return { ok: false, error: `Invalid file path: ${op.path}` };
        next[path] = op.content;
        break;
      }
      case "patch": {
        const path = normalizeArtifactPath(op.path);
        if (!path) return { ok: false, error: `Invalid file path: ${op.path}` };
        const existing = next[path];
        if (existing === undefined) return { ok: false, error: `Cannot patch missing file: ${path}` };
        if (!op.find) return { ok: false, error: `Patch "find" string must be non-empty for ${path}` };
        if (!existing.includes(op.find)) {
          return { ok: false, error: `Patch target not found in ${path}` };
        }
        next[path] = op.all ? existing.split(op.find).join(op.replace) : existing.replace(op.find, op.replace);
        break;
      }
      case "delete": {
        const path = normalizeArtifactPath(op.path);
        if (!path) return { ok: false, error: `Invalid file path: ${op.path}` };
        if (!(path in next)) return { ok: false, error: `Cannot delete missing file: ${path}` };
        delete next[path];
        break;
      }
      case "rename": {
        const from = normalizeArtifactPath(op.from);
        const to = normalizeArtifactPath(op.to);
        if (!from || !to) return { ok: false, error: `Invalid rename path: ${op.from} -> ${op.to}` };
        const content = next[from];
        if (content === undefined) return { ok: false, error: `Cannot rename missing file: ${from}` };
        if (to in next && to !== from) return { ok: false, error: `Rename destination already exists: ${to}` };
        delete next[from];
        next[to] = content;
        break;
      }
    }
  }

  return { ok: true, files: next };
}
