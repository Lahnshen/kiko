import type { PackageManifest, PackageValidationIssue } from "@kiko/protocol/packages";
import type { ImportMetaType, ImportSpecifier } from "es-module-lexer/minimal/js";

export const IMPORT_TYPE_META: ImportMetaType = 3;

const JS_EXTS = ["", ".js", ".mjs", "/index.js", "/index.mjs"] as const;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_ESCAPE_RE = /\\/;
const CSS_IMPORT_RE = /@import\b/i;
const CSS_URL_RE = /\burl\s*\(/i;
const CSS_IMAGE_SET_RE = /(?:^|[^a-z0-9_-])(?:-webkit-)?image-set\s*\(/i;
const CSS_EXPRESSION_RE = /\bexpression\s*\(/i;
const CSS_DANGEROUS_RE = /(?:\bjavascript\s*:|-moz-binding\s*:|\bbehavior\s*:)/i;

export function normalizeRelativeBundlePath(raw: string): string | null {
  if (!raw || raw.includes("\u0000") || raw.startsWith("/") || raw.startsWith("\\")) {
    return null;
  }
  let cleaned = raw.trim().replace(/\\/g, "/");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  if (!cleaned || cleaned.endsWith("/")) return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.join("/");
}

export function resolveBundleRelativeImport(
  fromPath: string,
  specifier: string,
  files: Readonly<Record<string, string>>,
): string | null {
  const dirParts = fromPath.split("/").slice(0, -1);
  const resolved = [...dirParts];
  for (const seg of specifier.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  const base = resolved.join("/");
  for (const suffix of JS_EXTS) {
    const candidate = normalizeRelativeBundlePath(`${base}${suffix}`);
    if (candidate && Object.prototype.hasOwnProperty.call(files, candidate)) {
      return candidate;
    }
  }
  return null;
}

function blankPreserveLines(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

export function stripEsmForDryRun(source: string, imports: readonly ImportSpecifier[]): string {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  for (const imp of imports) {
    if (imp.d === -1 && imp.t !== IMPORT_TYPE_META) {
      let end = imp.se;
      while (end < source.length && (source[end] === " " || source[end] === "\t")) {
        end += 1;
      }
      if (source[end] === ";") end += 1;
      ranges.push({ start: imp.ss, end });
    }
  }

  let out = source;
  if (ranges.length > 0) {
    ranges.sort((a, b) => a.start - b.start);
    const parts: string[] = [];
    let cursor = 0;
    for (const range of ranges) {
      if (range.start < cursor) continue;
      parts.push(source.slice(cursor, range.start));
      parts.push(blankPreserveLines(source.slice(range.start, range.end)));
      cursor = range.end;
    }
    parts.push(source.slice(cursor));
    out = parts.join("");
  }

  return out
    .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, (m) => blankPreserveLines(m))
    .replace(
      /^(\s*)export\s+default\s+(?=(?:(?:async\s+)?function(?:\s*\*)?|class)\s+[A-Za-z_$])/gm,
      "$1",
    )
    .replace(/^(\s*)export\s+default\s+/gm, "$1const __tock_default_export__ = ")
    .replace(/^(\s*)export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, "$1")
    .replace(/\bimport\.meta\b/g, '({ url: "tock://package" })');
}

export function auditCssSkin(path: string, cssSource: string, issues: PackageValidationIssue[]): void {
  const withoutComments = cssSource.replace(CSS_COMMENT_RE, "");
  if (CSS_ESCAPE_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_escape",
      path,
      message: `Declarative CSS "${path}" must not contain backslash escape sequences.`,
    });
  }
  if (CSS_IMPORT_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_import",
      path,
      message: `Declarative CSS "${path}" must not use @import.`,
    });
  }
  if (CSS_URL_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_url",
      path,
      message: `Declarative CSS "${path}" must not use url(...).`,
    });
  }
  if (CSS_IMAGE_SET_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_image_set",
      path,
      message: `Declarative CSS "${path}" must not use image-set(...).`,
    });
  }
  if (CSS_EXPRESSION_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_expression",
      path,
      message: `Declarative CSS "${path}" must not use expression(...).`,
    });
  }
  if (CSS_DANGEROUS_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_directive",
      path,
      message: `Declarative CSS "${path}" contains a disallowed legacy directive.`,
    });
  }
}

export function collectDeclaredBackendExports(manifest: PackageManifest): Array<{
  readonly kind: "tool" | "hook" | "promptContext" | "agentLoop";
  readonly label: string;
  readonly exportName: string;
}> {
  const backend = manifest.tock.backend;
  if (!backend) return [];
  const required: Array<{
    readonly kind: "tool" | "hook" | "promptContext" | "agentLoop";
    readonly label: string;
    readonly exportName: string;
  }> = [];

  for (const tool of backend.tools ?? []) {
    required.push({
      kind: "tool",
      label: `tool "${tool.name}"`,
      exportName: tool.export ?? tool.name,
    });
  }
  for (const hook of backend.hooks ?? []) {
    required.push({
      kind: "hook",
      label: `hook "${hook.id}"`,
      exportName: hook.export,
    });
  }
  if (backend.promptContext) {
    required.push({
      kind: "promptContext",
      label: "promptContext",
      exportName: backend.promptContext.export,
    });
  }
  if (backend.agentLoop) {
    required.push({
      kind: "agentLoop",
      label: "agentLoop",
      exportName: backend.agentLoop.export,
    });
  }
  return required;
}
