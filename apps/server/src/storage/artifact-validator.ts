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

const IMPORT_SUGGESTIONS: Readonly<Record<string, string>> = {
  react: 'Use "preact" and "preact/hooks" (or "preact/compat") directly.',
  "react-dom": 'Use "preact" (Tock mounts your default export automatically).',
  "react-dom/client": 'Use "preact" (Tock mounts your default export automatically).',
  "@ui-sdk/react": 'Use "@ui-sdk/web" custom elements or "@tock/ui" components directly.',
  "framer-motion": 'Use "motion/mini" (animate, stagger) or CSS transitions.',
  motion: 'Import from "motion/mini" instead of "motion".',
  recharts: 'Use "@tock/charts" (EvilCharts on ECharts: AreaChart, LineChart, BarChart, ComposedChart, PieChart, RadialChart, RadarChart, SankeyChart, HeatmapChart).',
  "chart.js": 'Use "@tock/charts" (EvilCharts on ECharts).',
  "lucide-react": 'Use "@tock/icons" (Hugeicons) with <Icon icon={...} /> from "@tock/ui".',
};

const JS_EXTENSIONS = new Set([".js", ".mjs"]);
const ALLOWED_EXTENSIONS = new Set([".js", ".mjs", ".css", ".json", ".svg", ".md", ".txt"]);

const STATIC_IMPORT_RE =
  /(?:^|[;\n\r])\s*(?:import|export)\s+(?:type\s+)?(?:[^"'`\n;]*?\s+from\s+)?(["'])([^"']+)\1/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(([^)]+)\)/g;
const DEFAULT_EXPORT_RE = /(?:^|[;\n\r])\s*export\s+(?:default\b|\{[^}]*\bas\s+default\b)/m;
const DATA_SLOT_CALL_RE = /\bdata\.(?:read|subscribe|peek)\s*\(\s*(["'])([^"']+)\1/g;
const ACTION_CALL_RE = /\bactions\.invoke\s*\(\s*(["'])([^"']+)\1/g;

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

function stripCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function checkBalancedSyntax(path: string, source: string): ArtifactValidationIssue | null {
  const stack: Array<{ readonly ch: string; readonly offset: number }> = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let quote: '"' | "'" | "`" | null = null;
  let templateDepth = 0;
  const templateBraceDepths: number[] = [];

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
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }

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

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push({ ch, offset: i });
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
    }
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

  const allowedDatasets = new Set([
    ...manifest.permissions.datasets,
    ...(manifest.datasets?.map((d) => d.slot) ?? []),
  ]);
  const allowedActions = new Set([
    ...manifest.permissions.actions,
    ...(manifest.actions?.map((a) => a.name) ?? []),
  ]);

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

    const cleaned = stripCommentsPreserveLines(content);

    if (path === normalizedEntry && !DEFAULT_EXPORT_RE.test(cleaned)) {
      issues.push({
        code: "missing_default_export",
        path,
        message: `Entry file "${path}" must export a default component (e.g. export default function App() { ... }).`,
      });
    }

    for (const match of cleaned.matchAll(STATIC_IMPORT_RE)) {
      const spec = match[2];
      if (!spec) continue;
      const pos = lineAndColumn(cleaned, match.index ?? 0);
      if (spec.startsWith(".")) {
        if (!resolveRelative(path, spec, fileSet)) {
          issues.push({
            code: "unresolved_relative_import",
            path,
            ...pos,
            specifier: spec,
            message: `Relative import "${spec}" does not match any file in this artifact.`,
          });
        }
      } else if (isPinnedRuntimeImport(spec)) {
        imports.add(spec);
      } else {
        issues.push({
          code: "disallowed_import",
          path,
          ...pos,
          specifier: spec,
          message: `Import "${spec}" is not available in the pinned artifact runtime.`,
          suggestion: IMPORT_SUGGESTIONS[spec],
        });
      }
    }

    for (const match of cleaned.matchAll(DYNAMIC_IMPORT_RE)) {
      const rawArg = (match[1] ?? "").trim();
      const pos = lineAndColumn(cleaned, match.index ?? 0);
      const literalMatch = /^(['"])([^'"]+)\1$/.exec(rawArg);
      if (!literalMatch) {
        issues.push({
          code: "disallowed_import",
          path,
          ...pos,
          specifier: rawArg,
          message: "Dynamic import() must use a static string literal specifier.",
        });
        continue;
      }
      const spec = literalMatch[2]!;
      if (spec.startsWith(".")) {
        if (!resolveRelative(path, spec, fileSet)) {
          issues.push({
            code: "unresolved_relative_import",
            path,
            ...pos,
            specifier: spec,
            message: `Relative dynamic import "${spec}" does not match any file in this artifact.`,
          });
        }
      } else if (isPinnedRuntimeImport(spec)) {
        imports.add(spec);
      } else {
        issues.push({
          code: "disallowed_import",
          path,
          ...pos,
          specifier: spec,
          message: `Dynamic import "${spec}" is not available in the pinned artifact runtime.`,
          suggestion: IMPORT_SUGGESTIONS[spec],
        });
      }
    }

    for (const match of cleaned.matchAll(DATA_SLOT_CALL_RE)) {
      const slot = match[2]!;
      if (!allowedDatasets.has(slot)) {
        const pos = lineAndColumn(cleaned, match.index ?? 0);
        issues.push({
          code: "undeclared_dataset",
          path,
          ...pos,
          specifier: slot,
          message: `Dataset slot "${slot}" is referenced but not declared in manifest.permissions.datasets.`,
        });
      }
    }

    for (const match of cleaned.matchAll(ACTION_CALL_RE)) {
      const action = match[2]!;
      if (!allowedActions.has(action)) {
        const pos = lineAndColumn(cleaned, match.index ?? 0);
        issues.push({
          code: "undeclared_action",
          path,
          ...pos,
          specifier: action,
          message: `Action "${action}" is invoked but not declared in manifest.permissions.actions.`,
        });
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return {
    ok: true,
    imports: [...imports].sort(),
    totalBytes,
    fileCount: normalizedFiles.size,
  };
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
