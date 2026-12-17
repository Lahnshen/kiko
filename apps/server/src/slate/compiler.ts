import type { SlateValidationIssue } from "@kiko/protocol/slate";
import { parse as parseModule } from "es-module-lexer/minimal/js";
import { transform } from "sucrase";
import { SLATE_SERVER_ALLOWED_IMPORTS } from "./generated-server-packs.js";

export type SlateCompileResult =
  | {
      readonly ok: true;
      readonly compiledFiles: Record<string, string>;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly issues: SlateValidationIssue[];
    };

const COMPILABLE_EXT_RE = /\.(?:tsx?|jsx)$/i;
const JS_EXT_RE = /\.(?:js|mjs)$/i;
const KNOWN_EXT_RE = /\.[a-z0-9]+$/i;
const INDEX_FALLBACKS = [".ts", ".tsx", ".jsx", ".js"] as const;

const own = (record: Readonly<Record<string, string>>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

/** 1-based line and column for a source offset. */
export function lineColumnAt(source: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let column = 1;
  const limit = Math.max(0, Math.min(offset, source.length));
  for (let i = 0; i < limit; i += 1) {
    if (source[i] === "\n") { line += 1; column = 1; } else column += 1;
  }
  return { line, column };
}

/** Index after a quoted JS string starting at `start`, or the line end if unterminated on that line. */
export function skipJsString(source: string, start: number): number {
  const quote = source[start]!;
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === "\\") i += 2;
    else if (source[i] === quote) return i + 1;
    else if (source[i] === "\n" || source[i] === "\r") return i;
    else i += 1;
  }
  return source.length;
}

/** Index after a template literal starting at `start`. */
export function skipJsTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === "\\") i += 2;
    else if (source[i] === "`") return i + 1;
    else i += 1;
  }
  return source.length;
}

/** Index after a line or block comment, or null when `start` is not a comment. */
export function skipJsComment(source: string, start: number): number | null {
  if (source[start] !== "/") return null;
  const next = source[start + 1];
  if (next === "/") {
    const newline = source.indexOf("\n", start + 2);
    return newline === -1 ? source.length : newline + 1;
  }
  if (next === "*") {
    const close = source.indexOf("*/", start + 2);
    return close === -1 ? source.length : close + 2;
  }
  return null;
}

/** Index after the brace matching `{` at `open`, skipping strings, templates, and comments. */
export function scanBalancedBraces(source: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') { i = skipJsString(source, i); continue; }
    if (ch === "`") { i = skipJsTemplate(source, i); continue; }
    const comment = skipJsComment(source, i);
    if (comment !== null) { i = comment; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return source.length;
}

/** Skip whitespace and JS comments from `start`. */
export function skipJsTrivia(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    if (/\s/.test(source[i]!)) { i += 1; continue; }
    const comment = skipJsComment(source, i);
    if (comment !== null) { i = comment; continue; }
    break;
  }
  return i;
}

const outputPathFor = (path: string): string => {
  if (path === "server.ts") return "server.js";
  if (path === "App.tsx" || path === "App.ts" || path === "App.jsx" || path === "App.js") return "app.js";
  return path.replace(COMPILABLE_EXT_RE, ".js");
};

const SERVER_ALLOWED_IMPORT_SET: ReadonlySet<string> = new Set(SLATE_SERVER_ALLOWED_IMPORTS);

/** Reports external imports in a compiled server.ts that are not server packs. */
export function serverImportIssues(
  source: string,
  filePath = "server.ts",
): SlateValidationIssue[] {
  let imports: ReturnType<typeof parseModule>[0];
  try {
    [imports] = parseModule(source, filePath);
  } catch {
    return [];
  }
  const issues: SlateValidationIssue[] = [];
  const allowed = SLATE_SERVER_ALLOWED_IMPORTS.join(", ");
  for (const entry of imports) {
    if (entry.t === 3) continue;
    const specifier = entry.n;
    const location = lineColumnAt(source, entry.ss);
    const issue = (message: string, fix: string): void => {
      issues.push({
        severity: "error",
        rule: "imports/disallowed",
        path: filePath,
        line: location.line,
        column: location.column,
        message,
        fix,
      });
    };
    if (entry.d >= 0) {
      issue(
        `Dynamic imports are not allowed in server.ts. Allowed server packages: ${allowed}.`,
        `Replace the dynamic import with a static import from one of: ${allowed}.`,
      );
      continue;
    }
    if (specifier === undefined) {
      issue(
        `Imports in server.ts must use a static string specifier. Allowed server packages: ${allowed}.`,
        `Import one of: ${allowed}.`,
      );
      continue;
    }
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      issue(
        `Relative import "${specifier}" is not allowed in server.ts. server.ts must be self-contained; inline helper modules or use allowed server packs (valibot, defu, es-toolkit, ufo).`,
        "Inline the helper code directly in server.ts, or replace the relative import with an allowed server pack: valibot, defu, es-toolkit, ufo.",
      );
      continue;
    }
    if (SERVER_ALLOWED_IMPORT_SET.has(specifier)) continue;
    issue(
      `Import "${specifier}" is not allowed in server.ts. Allowed server packages: ${allowed}.`,
      `Remove the "${specifier}" import or replace it with one of: ${allowed}. Use env.sql, env.fetch, env.secret, env.router(), and env.url for runtime APIs.`,
    );
  }
  return issues;
}

function resolveSpecifierPath(fromPath: string, specifier: string): string | null {
  const parts = fromPath.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

function relativeOutputPath(fromPath: string, toPath: string): string {
  const fromParts = fromPath.split("/").slice(0, -1);
  const toParts = toPath.split("/");
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1;
  const up = "../".repeat(fromParts.length - common);
  const rest = toParts.slice(common).join("/");
  const joined = `${up}${rest}`;
  return joined.startsWith(".") ? joined : `./${joined}`;
}

function rewriteRelativeSpecifier(
  files: Readonly<Record<string, string>>,
  fromPath: string,
  specifier: string,
): string {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return specifier;
  const suffixIndex = specifier.search(/[?#]/);
  const suffix = suffixIndex === -1 ? "" : specifier.slice(suffixIndex);
  const base = suffixIndex === -1 ? specifier : specifier.slice(0, suffixIndex);
  const resolved = resolveSpecifierPath(fromPath, base.replace(/\/+$/, ""));
  if (!resolved) return specifier;

  if (/\.(?:tsx?|jsx)$/i.test(base)) {
    if (own(files, resolved)) return `${relativeOutputPath(fromPath, outputPathFor(resolved))}${suffix}`;
    return `${base.replace(/\.(?:tsx?|jsx)$/i, ".js")}${suffix}`;
  }
  if (/\.css$/i.test(base)) return `${relativeOutputPath(fromPath, `${resolved}.js`)}${suffix}`;
  if (KNOWN_EXT_RE.test(base)) {
    if (/\.(?:js|mjs)$/i.test(base) && own(files, resolved)) {
      return `${relativeOutputPath(fromPath, outputPathFor(resolved))}${suffix}`;
    }
    return specifier;
  }

  for (const ext of INDEX_FALLBACKS) {
    if (own(files, `${resolved}/index${ext}`)) {
      return `${relativeOutputPath(fromPath, outputPathFor(`${resolved}/index${ext}`))}${suffix}`;
    }
  }
  if (own(files, `${resolved}/index.css`)) {
    return `${relativeOutputPath(fromPath, `${resolved}/index.css.js`)}${suffix}`;
  }
  for (const ext of INDEX_FALLBACKS) {
    if (own(files, `${resolved}${ext}`)) {
      return `${relativeOutputPath(fromPath, outputPathFor(`${resolved}${ext}`))}${suffix}`;
    }
  }
  if (own(files, `${resolved}.css`)) {
    return `${relativeOutputPath(fromPath, `${resolved}.css.js`)}${suffix}`;
  }
  return specifier;
}

function rewriteImports(
  code: string,
  fromPath: string,
  files: Readonly<Record<string, string>>,
): string {
  let imports: ReturnType<typeof parseModule>[0];
  try {
    [imports] = parseModule(code, fromPath);
  } catch {
    return code;
  }
  const replacements: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  for (const entry of imports) {
    if (entry.n === undefined || entry.t === 3) continue;
    const next = rewriteRelativeSpecifier(files, fromPath, entry.n);
    if (next !== entry.n) {
      replacements.push({ start: entry.s, end: entry.e, text: next.replace(/'/g, "\\'") });
    }
  }
  if (replacements.length === 0) return code;
  let output = code;
  for (let index = replacements.length - 1; index >= 0; index -= 1) {
    const replacement = replacements[index]!;
    output = `${output.slice(0, replacement.start)}${replacement.text}${output.slice(replacement.end)}`;
  }
  return output;
}

function sucraseLocation(error: unknown): { readonly line?: number; readonly column?: number } {
  if (typeof error !== "object" || error === null) return {};
  const candidate = error as {
    readonly loc?: { readonly line?: unknown; readonly column?: unknown };
    readonly message?: unknown;
  };
  const line = candidate.loc?.line;
  const column = candidate.loc?.column;
  if (typeof line === "number" && typeof column === "number") return { line, column };
  if (typeof candidate.message === "string") {
    const match = /\((\d+):(\d+)\)\s*$/.exec(candidate.message);
    if (match !== null) return { line: Number(match[1]), column: Number(match[2]) };
  }
  return {};
}

/** Builds a validation issue from a Sucrase syntax error with its exact parser location. */
export function syntaxIssue(filePath: string, error: unknown): SlateValidationIssue {
  const location = sucraseLocation(error);
  const message = error instanceof Error ? error.message : String(error);
  return {
    severity: "error",
    rule: "syntax",
    path: filePath,
    ...(location.line !== undefined ? { line: location.line } : {}),
    ...(location.column !== undefined ? { column: location.column } : {}),
    message,
    fix: "Fix the TypeScript/JSX syntax error and publish again.",
  };
}

/** Transforms one server.ts source into the JavaScript string that Djs executes. */
export function compileServerSource(source: string, filePath = "server.ts"): string {
  return transform(source, { transforms: ["typescript"], filePath }).code;
}

/**
 * Compiles every `.ts`/`.tsx`/`.jsx` source file into browser-ready ESM `.js`,
 * rewrites relative import specifiers to the emitted `.js` paths, and passes
 * other files through unchanged. On a Sucrase syntax error it returns the exact
 * line and column from the parser instead of emitting partial output.
 */
export function compileSlateFiles(files: Readonly<Record<string, string>>): SlateCompileResult {
  const started = performance.now();
  const issues: SlateValidationIssue[] = [];
  const compiledFiles: Record<string, string> = {};

  for (const path of Object.keys(files).sort()) {
    const source = files[path] ?? "";
    try {
      if (path === "server.ts") {
        const code = compileServerSource(source, path);
        const importIssues = serverImportIssues(code, path);
        if (importIssues.length > 0) {
          issues.push(...importIssues);
          continue;
        }
        compiledFiles[outputPathFor(path)] = rewriteImports(code, path, files);
      } else if (COMPILABLE_EXT_RE.test(path) && !path.endsWith(".d.ts")) {
        const code = transform(source, {
          transforms: ["typescript", "jsx"],
          jsxRuntime: "automatic",
          production: true,
          filePath: path,
        }).code;
        compiledFiles[outputPathFor(path)] = rewriteImports(code, path, files);
      } else if (JS_EXT_RE.test(path)) {
        compiledFiles[outputPathFor(path)] = rewriteImports(source, path, files);
      } else if (/\.css$/i.test(path)) {
        compiledFiles[path] = source;
        compiledFiles[path + ".js"] =
          "const style=document.createElement('style');style.textContent=" +
          JSON.stringify(source) +
          ";document.head.appendChild(style);\nexport default '';\n";
      } else {
        compiledFiles[path] = source;
      }
    } catch (error) {
      issues.push(syntaxIssue(path, error));
    }
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, compiledFiles, durationMs: Math.max(0, performance.now() - started) };
}
