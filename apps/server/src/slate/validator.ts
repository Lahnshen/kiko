import type {
  SlateServerMetadata,
  SlateSurface,
  SlateValidationIssue,
} from "@kiko/protocol/slate";
import { normalizeSlatePath, SLATE_LIMITS } from "@kiko/protocol/slate";
import { parse as parseModule } from "es-module-lexer/minimal/js";
import {
  compileServerSource,
  compileSlateFiles,
  scanBalancedBraces,
  skipJsComment,
  serverImportIssues,
  skipJsString,
  skipJsTemplate,
  syntaxIssue,
} from "./compiler.js";
import { extractServerMeta } from "./server-meta.js";
import { lintDocumentHtml } from "./validator-document.js";
import { cssHasExternalUrl, normalizeCssForPolicy } from "./validator-css.js";
import { DEFAULT_TDS_ALLOWED_EXPORTS } from "./validator-tds-exports.js";
import {
  STUDIO_RUNTIME_EXPORTS_JSON,
  UI_SDK_MODULE_EXPORTS_JSON,
} from "./validator-runtime-exports.js";
import {
  checkProductImports,
  compoundUsageHint,
  DEFAULT_EXCLUDED_EXPORTS,
  attributeOf,
  isAccessiblyNamed,
  kebabCase,
  makeIssue,
  parseStyleEntries,
  PREFER_COMPONENT_ELEMENTS,
  PREFER_COMPONENT_INPUTS,
  RAW_COLOR_RE,
  RAW_LENGTH_PROP_RE,
  RAW_LENGTH_RE,
  scanJsx,
  staticStringAttribute,
  TDS_COMPOUND_PARTS,
  type DsBinding,
  type JsxElement,
} from "./validator-tds.js";

let runtimeAllowedCache: Readonly<Record<string, ReadonlySet<string>>> | undefined;
function runtimeAllowedExports(): Readonly<Record<string, ReadonlySet<string>>> {
  if (runtimeAllowedCache) return runtimeAllowedCache;
  const map: Record<string, ReadonlySet<string>> = {
    ...DEFAULT_TDS_ALLOWED_EXPORTS,
    "@kiko/ui": DEFAULT_TDS_ALLOWED_EXPORTS["@tempoxyz/ds"]!,
  };
  const studio = JSON.parse(STUDIO_RUNTIME_EXPORTS_JSON) as Record<string, readonly string[]>;
  for (const [specifier, names] of Object.entries(studio)) {
    map[specifier] = new Set(names);
  }
  const sdk = JSON.parse(UI_SDK_MODULE_EXPORTS_JSON) as Record<string, readonly string[]>;
  for (const [id, names] of Object.entries(sdk)) {
    map["@ui-sdk/react/" + id] = new Set(names);
  }
  runtimeAllowedCache = map;
  return map;
}

export interface ValidateSlateBundleInput {
  readonly surface: SlateSurface;
  readonly files: Readonly<Record<string, string>>;
  readonly allowedExports?: Readonly<Record<string, ReadonlySet<string>>> | undefined;
  readonly excludedExports?: ReadonlySet<string> | undefined;
}

export interface SlateBundleValidationResult {
  readonly ok: boolean;
  readonly issues: SlateValidationIssue[];
  readonly compiledFiles: Record<string, string>;
  readonly serverMeta: SlateServerMetadata | null;
  readonly durationMs: number;
}

function normalizeBundlePath(path: string): string | null {
  if (typeof path !== "string" || path.length === 0) return null;
  if (/[\s?#%]/.test(path)) return null;
  if (path === "__proto__" || path === "constructor" || path === "prototype") return null;
  const normalized = normalizeSlatePath(path);
  return normalized === path ? normalized : null;
}

function findMapCallbacks(source: string): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') { i = skipJsString(source, i); continue; }
    if (ch === "`") { i = skipJsTemplate(source, i); continue; }
    const comment = skipJsComment(source, i);
    if (comment !== null) { i = comment; continue; }
    if (ch === ".") {
      const match = /^\.(?:flatMap|map)\s*\(/.exec(source.slice(i));
      if (match) {
        const open = i + match[0].length - 1;
        let depth = 1;
        let j = open + 1;
        while (j < source.length && depth > 0) {
          const c = source[j]!;
          if (c === "'" || c === '"') { j = skipJsString(source, j); continue; }
          if (c === "`") { j = skipJsTemplate(source, j); continue; }
          const cm = skipJsComment(source, j);
          if (cm !== null) { j = cm; continue; }
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
          j += 1;
        }
        ranges.push({ start: open + 1, end: depth === 0 ? j - 1 : source.length });
        i = i + 1;
        continue;
      }
    }
    i += 1;
  }
  return ranges;
}

function mapRootOffsets(source: string, callbackStart: number, callbackEnd: number): number[] {
  const offsets: number[] = [];
  const skipTrivia = (start: number): number => {
    let i = start;
    while (i < callbackEnd) {
      if (/\s/.test(source[i]!)) { i += 1; continue; }
      const cm = skipJsComment(source, i);
      if (cm !== null) { i = cm; continue; }
      break;
    }
    return i;
  };
  const findTopLevel = (start: number, end: number, needle: string): number => {
    let depth = 0;
    let i = start;
    while (i < end) {
      const c = source[i]!;
      if (c === "'" || c === '"') { i = skipJsString(source, i); continue; }
      if (c === "`") { i = skipJsTemplate(source, i); continue; }
      const cm = skipJsComment(source, i);
      if (cm !== null) { i = cm; continue; }
      if (depth === 0 && source.startsWith(needle, i)) return i;
      if (c === "{" || c === "(" || c === "[") depth += 1;
      else if (c === "}" || c === ")" || c === "]") depth = Math.max(0, depth - 1);
      i += 1;
    }
    return -1;
  };
  const checkRoot = (start: number, end: number): void => {
    let i = skipTrivia(start);
    while (i < end && source[i] === "(") {
      let depth = 1;
      let j = i + 1;
      while (j < end && depth > 0) {
        const c = source[j]!;
        if (c === "'" || c === '"') { j = skipJsString(source, j); continue; }
        if (c === "`") { j = skipJsTemplate(source, j); continue; }
        if (c === "(") depth += 1;
        else if (c === ")") depth -= 1;
        j += 1;
      }
      if (j >= end || skipTrivia(j) >= end) {
        i = skipTrivia(i + 1);
        end = Math.max(i, j - 1);
      } else break;
    }
    if (i >= end) return;
    if (source[i] === "<" && (source[i + 1] === ">" || /[A-Za-z_$]/.test(source[i + 1] ?? ""))) {
      offsets.push(i);
      return;
    }
    if (source[i] === "[") {
      let depth = 1;
      let segment = i + 1;
      let j = i + 1;
      while (j < end && depth > 0) {
        const c = source[j]!;
        if (c === "'" || c === '"') { j = skipJsString(source, j); continue; }
        if (c === "`") { j = skipJsTemplate(source, j); continue; }
        if (c === "[") depth += 1;
        else if (c === "]") depth -= 1;
        if ((c === "," && depth === 1) || depth === 0) {
          checkRoot(segment, j);
          segment = j + 1;
        }
        j += 1;
      }
      return;
    }
    const logical = findTopLevel(i, end, "&&");
    const logicalOr = findTopLevel(i, end, "||");
    const coalesce = findTopLevel(i, end, "??");
    const opIndex = [logical, logicalOr, coalesce].filter((v) => v >= 0).sort((a, b) => a - b)[0];
    if (opIndex !== undefined) {
      checkRoot(opIndex + 2, end);
      return;
    }
    const question = findTopLevel(i, end, "?");
    if (question >= 0 && source[question + 1] !== "." && source[question + 1] !== "?") {
      const colon = findTopLevel(question + 1, end, ":");
      if (colon >= 0) {
        checkRoot(question + 1, colon);
        checkRoot(colon + 1, end);
      }
    }
  };
  const arrow = findTopLevel(callbackStart, callbackEnd, "=>");
  if (arrow >= 0) {
    const bodyStart = skipTrivia(arrow + 2);
    if (source[bodyStart] === "{") {
      let depth = 0;
      let i = bodyStart;
      while (i < callbackEnd) {
        const c = source[i]!;
        if (c === "'" || c === '"') { i = skipJsString(source, i); continue; }
        if (c === "`") { i = skipJsTemplate(source, i); continue; }
        if (c === "{") depth += 1;
        else if (c === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        if (depth === 1 && /^return\b/.test(source.slice(i)) && !/[A-Za-z0-9_$]/.test(source[i - 1] ?? "")) {
          const expressionStart = skipTrivia(i + 6);
          const semicolon = (() => {
            let d = 0;
            let j = expressionStart;
            while (j < callbackEnd) {
              const x = source[j]!;
              if (x === "'" || x === '"') { j = skipJsString(source, j); continue; }
              if (x === "`") { j = skipJsTemplate(source, j); continue; }
              if (x === "{" || x === "(" || x === "[") d += 1;
              else if (x === "}" || x === ")" || x === "]") {
                if (d === 0) return j;
                d -= 1;
              }
              if (x === ";" && d === 0) return j;
              j += 1;
            }
            return j;
          })();
          checkRoot(expressionStart, semicolon);
          i = semicolon;
          continue;
        }
        i += 1;
      }
    } else {
      checkRoot(bodyStart, callbackEnd);
    }
    return offsets;
  }
  // function (item) { return ... }
  const bodyOpen = findTopLevel(callbackStart, callbackEnd, "{");
  if (bodyOpen >= 0) {
    let depth = 0;
    let end = callbackEnd;
    for (let i = bodyOpen; i < callbackEnd; i += 1) {
      const c = source[i]!;
      if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    for (let i = bodyOpen + 1; i < end; i += 1) {
      if (/^return\b/.test(source.slice(i)) && !/[A-Za-z0-9_$]/.test(source[i - 1] ?? "")) {
        const expressionStart = skipTrivia(i + 6);
        checkRoot(expressionStart, end);
      }
    }
  }
  return offsets;
}

function lintTdsFile(
  path: string,
  source: string,
  compiledSource: string,
  dsBindings: ReadonlyMap<string, DsBinding>,
): SlateValidationIssue[] {
  const issues: SlateValidationIssue[] = [];
  const elements = scanJsx(source);
  const renderRanges: Array<{ readonly start: number; readonly end: number; readonly owner: number }> = [];
  elements.forEach((element, index) => {
    for (const attr of element.attrs) {
      if (attr.name === "render" && attr.valueStart !== undefined) {
        const end = (() => {
          const open = source.indexOf("{", attr.valueStart);
          return open === -1 ? attr.valueStart : scanBalancedBraces(source, open);
        })();
        renderRanges.push({ start: attr.valueStart, end, owner: index });
      }
    }
  });
  const insideRender = (element: JsxElement): boolean =>
    renderRanges.some((range) => element.start > range.start && element.start < range.end);

  for (const element of elements) {
    if (element.tag === "") continue;
    if (element.tag === "style") {
      issues.push(makeIssue(source, path, "tds/no-style-tag", element.start, "Do not author <style> tags in a Slate product. Import a relative .css file or use @tempoxyz/ds tokens and style()."));
    }
    for (const attr of element.attrs) {
      if (attr.name === "asChild" || attr.name === "as-child") {
        issues.push(makeIssue(source, path, "tds/no-as-child", attr.start, "Use the `render` prop instead of `asChild`."));
      }
    }
    if (!insideRender(element)) {
      let replacement: string | undefined;
      if (element.tag === "input") {
        const typeAttr = attributeOf(element, "type");
        if (!typeAttr) replacement = PREFER_COMPONENT_INPUTS["text"];
        else if (typeAttr.stringValue !== undefined) replacement = PREFER_COMPONENT_INPUTS[typeAttr.stringValue];
      } else {
        replacement = PREFER_COMPONENT_ELEMENTS[element.tag];
      }
      if (replacement !== undefined) {
        const hint = TDS_COMPOUND_PARTS[replacement]
          ? `Use ${compoundUsageHint(replacement)} from '@tempoxyz/ds' instead of <${element.tag}>.`
          : `Use '${replacement}' from '@tempoxyz/ds' instead of <${element.tag}>.`;
        issues.push(makeIssue(
          source, path, "tds/prefer-component", element.start,
          `${hint} See https://ds.tehq.dev/product/components/${kebabCase(replacement)}`,
          TDS_COMPOUND_PARTS[replacement] ? compoundUsageHint(replacement) : undefined,
        ));
      }
    }
    if (!element.insideSvg) {
      const styleAttr = attributeOf(element, "style");
      if (styleAttr?.expr !== undefined && styleAttr.exprStart !== undefined) {
        const entries = parseStyleEntries(styleAttr.expr, styleAttr.exprStart);
        for (const entry of entries) {
          let raw = false;
          if (entry.numberValue !== undefined) raw = entry.numberValue !== 0 && RAW_LENGTH_PROP_RE.test(entry.property);
          else if (entry.stringValue !== undefined) {
            raw = !entry.stringValue.includes("var(") && (entry.property === "fontFamily" || RAW_COLOR_RE.test(entry.stringValue) || RAW_LENGTH_RE.test(entry.stringValue));
          }
          if (raw) {
            issues.push(makeIssue(
              source, path, "tds/no-raw-values", entry.valueStart,
              `'${entry.property}' sets the raw value ${entry.valueRaw}. Use a TDS token through style({...}) or a relative CSS class instead.`,
            ));
          }
        }
      }
    }
    const head = element.tag.split(".")[0] ?? "";
    const rest = element.tag.split(".").slice(1);
    const binding = dsBindings.get(head);
    if (binding) {
      const segments = [binding.imported ?? "", ...rest].filter((segment) => segment.length > 0);
      const rootName = segments[0] ?? "";
      if (binding.namespaceOnly) {
        if (segments.length === 1) {
          issues.push(makeIssue(
            source, path, "tds/compound-namespace", element.start,
            `'${rootName}' from '${binding.module ?? "the runtime"}' is a compound namespace object and cannot be rendered directly as <${element.tag}> (causes React error #130). Render a subcomponent instead.`,
            `<${rootName}.Root>...</${rootName}.Root>`,
          ));
        }
        continue;
      }
      const compoundParts = TDS_COMPOUND_PARTS[rootName];
      if (compoundParts !== undefined) {
        if (segments.length === 1) {
          const hint = compoundUsageHint(rootName);
          issues.push(makeIssue(
            source, path, "tds/compound-namespace", element.start,
            `'${rootName}' from '${binding.module ?? "@tempoxyz/ds"}' is a compound namespace object and cannot be rendered directly as <${element.tag}> (causes React error #130). Render a subcomponent instead.`,
            hint,
          ));
        } else if (!compoundParts.includes(segments[1]!)) {
          issues.push(makeIssue(
            source, path, "tds/unknown-compound-part", element.start,
            `'${rootName}' has no '${segments[1]}' part. Valid parts: ${compoundParts.join(", ")}.`,
            compoundUsageHint(rootName),
          ));
        }
      }
      const component = segments.join(".");
      const iconOnly = component === "Button" || component === "Button.Link";
      if ((iconOnly && staticStringAttribute(attributeOf(element, "shape")) === "icon") || component === "Gauge") {
        const ownerRange = renderRanges.find((range) => element.start > range.start && element.start < range.end);
        const owner = ownerRange ? elements[ownerRange.owner] : undefined;
        if (!(owner && isAccessiblyNamed(owner)) && !isAccessiblyNamed(element)) {
          issues.push(makeIssue(
            source, path, "tds/require-accessible-name", element.start,
            `'${component}' renders no text. Name it with \`aria-label\` or \`aria-labelledby\`.`,
          ));
        }
      }
    }
  }

  if (elements.length > 0 || /\.(?:flatMap|map)\s*\(/.test(source)) {
    const seen = new Set<number>();
    for (const range of findMapCallbacks(source)) {
      for (const offset of mapRootOffsets(source, range.start, range.end)) {
        if (seen.has(offset)) continue;
        seen.add(offset);
        const element = elements.find((candidate) => candidate.start === offset);
        const hasKey = element ? element.attrs.some((attr) => attr.name === "key") : /^<[^>]*\bkey\s*=/.test(source.slice(offset));
        if (!hasKey) {
          issues.push(makeIssue(
            source, path, "react/missing-key", offset,
            'Missing "key" prop for element in .map(). Add a stable key to each repeated element.',
          ));
        }
      }
    }
  }
  return issues;
}

/**
 * Decodes CSS escapes and strips comments before policy checks so obfuscated
 * `@import` or external `url()` tokens cannot bypass the validator.
 */
const slateOutputPath = (sourcePath: string): string => {
  if (sourcePath === "server.ts") return "server.js";
  if (/^App\.(?:tsx?|jsx?)$/.test(sourcePath)) return "app.js";
  return sourcePath.replace(/\.(?:tsx?|jsx)$/i, ".js");
};

/**
 * Validates a Slate bundle for the `document` or `product` surface: file limits,
 * Document.lint rules, Sucrase compilation, import allowlist, TDS design lints,
 * and the optional `server.ts` metadata contract. Pure and synchronous.
 */
export function validateSlateBundle(input: ValidateSlateBundleInput): SlateBundleValidationResult {
  const started = performance.now();
  const issues: SlateValidationIssue[] = [];
  const files = input.files;
  const paths = Object.keys(files).sort();
  const limit = (rule: string, path: string, message: string): void => {
    issues.push({ severity: "error", rule, path, message });
  };

  if (paths.length > SLATE_LIMITS.maxFiles) {
    limit("files/limit", "files", `An app can include at most ${SLATE_LIMITS.maxFiles} files.`);
  }
  let totalBytes = 0;
  const encoder = new TextEncoder();
  for (const path of paths) {
    if (normalizeBundlePath(path) === null) {
      limit("files/invalid-path", path, `Path "${path}" is not a normalized relative path.`);
    }
    const content = files[path];
    if (typeof content !== "string") {
      limit("files/invalid", path, `File "${path}" must be text.`);
      continue;
    }
    const bytes = encoder.encode(content).length;
    totalBytes += bytes;
    if (bytes > SLATE_LIMITS.maxFileBytes) {
      limit("files/size", path, `File "${path}" exceeds the ${SLATE_LIMITS.maxFileBytes}-byte limit.`);
    }
  }
  if (totalBytes > SLATE_LIMITS.maxTotalBytes) {
    limit("files/total-size", "files", `The bundle exceeds the ${SLATE_LIMITS.maxTotalBytes}-byte total limit.`);
  }
  if (issues.length > 0) {
    return { ok: false, issues, compiledFiles: {}, serverMeta: null, durationMs: Math.max(0, performance.now() - started) };
  }

  const compiledFiles: Record<string, string> = {};
  let serverMeta: SlateServerMetadata | null = null;

  if (input.surface === "document") {
    if (files["index.html"] === undefined) {
      issues.push({ severity: "error", rule: "document/missing-index", path: "index.html", message: "A document app needs an index.html file." });
    } else {
      for (const diagnostic of lintDocumentHtml(files["index.html"])) {
        issues.push({
          severity: "error",
          rule: diagnostic.rule,
          path: "index.html",
          line: diagnostic.line,
          message: diagnostic.message,
        });
      }
    }
    for (const sourcePath of paths) {
      if (sourcePath === "index.html" || sourcePath === "server.ts") continue;
      issues.push({
        severity: "error",
        rule: "document/unexpected-file",
        path: sourcePath,
        message: "A document bundle may only contain index.html and an optional server.ts.",
      });
    }
    if (files["index.html"] !== undefined) compiledFiles["index.html"] = files["index.html"];
    if (files["server.ts"] !== undefined) {
      try {
        const compiledServer = compileServerSource(files["server.ts"], "server.ts");
        delete compiledFiles["server.ts"];
        compiledFiles["server.js"] = compiledServer;
        issues.push(...serverImportIssues(compiledServer, "server.ts"));
        const result = extractServerMeta(compiledServer, "server.ts");
        serverMeta = result.meta;
        issues.push(...result.issues);
      } catch (error) {
        issues.push(syntaxIssue("server.ts", error));
      }
    }
  } else {
    if (files["index.html"] !== undefined) {
      issues.push({
        severity: "error",
        rule: "product/mixed-surface",
        path: "index.html",
        message: "A product app must not include index.html; the runtime generates the page shell.",
      });
    }
    const entryCandidates = ["app.tsx", "App.tsx", "app.ts", "App.ts", "app.jsx", "App.jsx", "app.js", "App.js"].filter(
      (candidate) => files[candidate] !== undefined,
    );
    const entryPath = entryCandidates[0];
    if (entryPath === undefined) {
      issues.push({
        severity: "error",
        rule: "product/missing-entry",
        path: "app.tsx",
        message: "A product app needs an app.tsx, App.tsx, app.ts, App.ts, app.jsx, App.jsx, app.js, or App.js entry file.",
      });
      return { ok: false, issues, compiledFiles: {}, serverMeta: null, durationMs: Math.max(0, performance.now() - started) };
    }
    if (entryCandidates.length > 1) {
      issues.push({
        severity: "error",
        rule: "product/multiple-entries",
        path: entryCandidates[1]!,
        message: "A product app must have only one root entry file.",
      });
      return { ok: false, issues, compiledFiles: {}, serverMeta: null, durationMs: Math.max(0, performance.now() - started) };
    }
    const outputOwners = new Map<string, string>();
    const claimOutput = (target: string, owner: string): void => {
      const existing = outputOwners.get(target);
      if (existing !== undefined && existing !== owner) {
        issues.push({
          severity: "error",
          rule: "files/output-collision",
          path: owner,
          message: `"${owner}" compiles to "${target}", which is already produced by "${existing}". Rename one of them.`,
        });
      } else {
        outputOwners.set(target, owner);
      }
    };
    for (const sourcePath of paths) {
      claimOutput(slateOutputPath(sourcePath), sourcePath);
      if (/\.css$/i.test(sourcePath)) claimOutput(`${sourcePath}.js`, sourcePath);
    }
    for (const sourcePath of paths) {
      if (!/\.css$/i.test(sourcePath)) continue;
      if (files[`${sourcePath}.js`] !== undefined) {
        issues.push({
          severity: "error",
          rule: "files/reserved-css-module",
          path: `${sourcePath}.js`,
          message: `Remove "${sourcePath}.js": it conflicts with the generated CSS module for "${sourcePath}".`,
        });
      }
      const css = normalizeCssForPolicy(files[sourcePath] ?? "");
      if (/@import\b/i.test(css)) {
        issues.push({
          severity: "error",
          rule: "css/external-import",
          path: sourcePath,
          message: "CSS @import is not allowed; import styles from app.tsx with a relative path instead.",
        });
      }
      if (cssHasExternalUrl(css)) {
        issues.push({
          severity: "error",
          rule: "css/external-url",
          path: sourcePath,
          message: "External CSS url() assets are not allowed. Use inline SVG, CSS artwork, or data URLs.",
        });
      }
    }
    const compileResult = compileSlateFiles(files);
    if (!compileResult.ok) {
      issues.push(...compileResult.issues);
      return { ok: false, issues, compiledFiles: {}, serverMeta: null, durationMs: Math.max(0, performance.now() - started) };
    }
    const compiledEntries = Object.entries(compileResult.compiledFiles);
    if (compiledEntries.length > SLATE_LIMITS.maxFiles) {
      issues.push({
        severity: "error",
        rule: "files/compiled-limit",
        path: "compiled",
        message: `Compiled output has ${compiledEntries.length} files; the limit is ${SLATE_LIMITS.maxFiles}.`,
      });
    }
    let compiledTotalBytes = 0;
    for (const [compiledPath, compiledContent] of compiledEntries) {
      const bytes = encoder.encode(compiledContent).length;
      compiledTotalBytes += bytes;
      if (bytes > SLATE_LIMITS.maxFileBytes) {
        issues.push({
          severity: "error",
          rule: "files/compiled-size",
          path: compiledPath,
          message: `Compiled file "${compiledPath}" exceeds the ${SLATE_LIMITS.maxFileBytes}-byte limit.`,
        });
      }
    }
    if (compiledTotalBytes > SLATE_LIMITS.maxTotalBytes) {
      issues.push({
        severity: "error",
        rule: "files/compiled-total-size",
        path: "compiled",
        message: `Compiled output exceeds the ${SLATE_LIMITS.maxTotalBytes}-byte total limit.`,
      });
    }
    Object.assign(compiledFiles, compileResult.compiledFiles);

    const entryCompiledPath = slateOutputPath(entryPath);
    const entryCompiled = compiledFiles[entryCompiledPath];
    if (entryCompiled === undefined) {
      issues.push({ severity: "error", rule: "product/default-export", path: entryPath, message: `Entry "${entryPath}" must statically export a default component.` });
    } else {
      try {
        const [, exports] = parseModule(entryCompiled, entryCompiledPath);
        if (!exports.some((entry) => entry.n === "default")) {
          issues.push({ severity: "error", rule: "product/default-export", path: entryPath, message: `Entry "${entryPath}" must statically export a default component.` });
        }
      } catch {
        issues.push({ severity: "error", rule: "product/default-export", path: entryPath, message: `Entry "${entryPath}" must statically export a default component.` });
      }
    }

    const excluded = new Set<string>(DEFAULT_EXCLUDED_EXPORTS);
    if (input.excludedExports) for (const name of input.excludedExports) excluded.add(name);
    const runtimeAllowed = runtimeAllowedExports();
    const allowedExports: Readonly<Record<string, ReadonlySet<string>>> = input.allowedExports
      ? { ...runtimeAllowed, ...input.allowedExports }
      : runtimeAllowed;
    const compiledToSource = new Map<string, string>();
    for (const sourcePath of paths) {
      compiledToSource.set(slateOutputPath(sourcePath), sourcePath);
    }
    const bindingsBySource = new Map<string, Map<string, DsBinding>>();
    for (const compiledPath of Object.keys(compiledFiles).sort()) {
      if (compiledPath === "server.js" || !/\.(?:js|mjs)$/i.test(compiledPath)) continue;
      const sourcePath = compiledToSource.get(compiledPath) ?? compiledPath;
      const compiledSource = compiledFiles[compiledPath] ?? "";
      const result = checkProductImports(compiledPath, sourcePath, compiledSource, compiledFiles, allowedExports, excluded);
      issues.push(...result.issues);
      if (result.bindings.size > 0) bindingsBySource.set(sourcePath, result.bindings);
    }
    for (const sourcePath of paths) {
      if (!/\.(?:tsx|jsx|js)$/i.test(sourcePath)) continue;
      const source = files[sourcePath] ?? "";
      const compiledPath = slateOutputPath(sourcePath);
      const compiledSource = compiledFiles[compiledPath] ?? "";
      issues.push(...lintTdsFile(sourcePath, source, compiledSource, bindingsBySource.get(sourcePath) ?? new Map()));
    }
    if (files["server.ts"] !== undefined) {
      const compiledServer = compiledFiles["server.js"] ?? "";
      try {
        const result = extractServerMeta(compiledServer, "server.ts");
        serverMeta = result.meta;
        issues.push(...result.issues);
      } catch (error) {
        issues.push(syntaxIssue("server.ts", error));
      }
    }
  }

  return {
    ok: issues.every((issue) => issue.severity !== "error"),
    issues,
    compiledFiles,
    serverMeta,
    durationMs: Math.max(0, performance.now() - started),
  };
}
