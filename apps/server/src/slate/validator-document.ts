import { parse } from "parse5";

const DOCUMENT_CLASSES = [
  "brief", "byline", "chart", "chart-key", "chart-plot", "chart-scroll", "axis", "chronology",
  "dek", "doc", "facts", "figures", "fill-ink", "fill-line", "fill-quiet", "input", "kv",
  "l-body", "l-outset", "l-page", "l-screen", "minor", "n", "note", "outcome", "phase",
  "results", "sn", "status", "steps", "summary", "swatch",
] as const;
const SVG_CLASSES = ["fill-ink", "fill-line", "fill-quiet", "hair", "ink", "label", "meta"] as const;
const DOCUMENT_TEMPLATES = ["brief", "essay", "post"] as const;
const DOCUMENT_LANGUAGES = [
  "bash", "diff", "javascript", "js", "json", "jsx", "rs", "rust", "sh", "shell", "text", "ts", "tsx", "typescript",
] as const;
const BANNED_CLASS_RE = /^(?:badge|badges|callout|card|cards|chip|chips|pill|pills|tab|tabs|tag|tags)$/;
const PREFER_COMPONENT_RE = /^(?:badge|card|chip|pill|tab)-/;
const FORBIDDEN_DOCUMENT_TAGS = new Set([
  "script", "style", "form", "iframe", "frame", "frameset", "portal", "input", "button", "select",
  "textarea", "video", "audio", "source", "track", "object", "embed", "base", "picture", "noscript",
  "animate", "animatemotion", "animatetransform", "set", "discard",
]);

export interface DocumentDiagnostic {
  readonly line: number;
  readonly message: string;
  readonly rule: string;
}

interface ParsedNode {
  readonly nodeName?: string;
  readonly tagName?: string;
  readonly attrs?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly childNodes?: ReadonlyArray<ParsedNode>;
  readonly content?: ParsedNode;
  readonly value?: string;
  readonly sourceCodeLocation?: { readonly startLine?: number };
}

const URL_ATTRIBUTES = new Set([
  "href", "xlink:href", "src", "srcset", "poster", "background", "data", "action", "formaction", "cite",
]);
const RESOURCE_ATTRIBUTES = new Set(["src", "srcset", "poster", "background", "data"]);

function normalizedUrl(value: string): string {
  return value.replace(/[\u0000-\u0020\u007f]+/g, "").replace(/\\/g, "/").toLowerCase();
}

function hasUnsafeScheme(value: string): boolean {
  const normalized = normalizedUrl(value);
  return /^(?:javascript|vbscript|data|file):/.test(normalized);
}

function hasExternalResource(value: string): boolean {
  const normalized = normalizedUrl(value);
  return /^(?:https?:)?\/\//.test(normalized);
}

function splitSrcset(value: string): string[] {
  return value
    .split(",")
    .map((candidate) => candidate.trim().split(/\s+/, 1)[0] ?? "")
    .filter(Boolean);
}

export function lintDocumentHtml(html: string): DocumentDiagnostic[] {
  const diagnostics: DocumentDiagnostic[] = [];
  const report = (line: number, rule: string, message: string): void => {
    diagnostics.push({ line, message, rule });
  };
  const figures: { caption: boolean; chart: boolean; line: number; key: boolean; series: number }[] = [];
  let pre = 0;
  let svg = 0;

  const visit = (node: ParsedNode): void => {
    const tagName = node.tagName?.toLowerCase();
    if (!tagName) {
      for (const child of node.childNodes ?? []) visit(child);
      if (node.content) visit(node.content);
      return;
    }
    const line = node.sourceCodeLocation?.startLine ?? 1;
    const attributes = new Map<string, string>();
    for (const attr of node.attrs ?? []) attributes.set(attr.name.toLowerCase(), attr.value);
    const className = attributes.get("class") ?? "";
    const names = className.split(/\s+/).filter(Boolean);
    const inSvg = svg > 0 || tagName === "svg";

    const canonicalScriptSrc = attributes.get("src") ?? "";
    const scriptBody = (node.childNodes ?? [])
      .map((child) => (typeof child.value === "string" ? child.value : ""))
      .join("");
    const allowedRuntimeScript =
      tagName === "script" &&
      /^(?:https:\/\/cdn\.jsdelivr\.net\/npm\/@tempoxyz\/ds@[^/]+\/dist\/document\/script\.js|\/slate-runtime\/v2\/document\/script\.js)$/i.test(canonicalScriptSrc) &&
      scriptBody.trim().length === 0 &&
      [...attributes.keys()].every((name) => name === "src" || name === "defer" || name === "async");
    if (FORBIDDEN_DOCUMENT_TAGS.has(tagName) && !allowedRuntimeScript) {
      report(line, "forbidden-tag", `<${tagName}> is not allowed in a document.`);
    }
    if (tagName === "meta") {
      const name = (attributes.get("name") ?? "").toLowerCase();
      const allowedMeta = attributes.has("charset") || (name === "viewport" && attributes.has("content") && !attributes.has("http-equiv"));
      if (!allowedMeta) report(line, "forbidden-tag", "<meta> is only allowed for charset or viewport; omit http-equiv and other meta tags.");
    }
    if (tagName === "link") {
      const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const href = attributes.get("href") ?? "";
      const allowedLink = rel.length === 1 && rel[0] === "stylesheet" && /(?:^|\/)document\/document\.css(?:[?#]|$)/i.test(href);
      if (!allowedLink) report(line, "forbidden-tag", "<link> is only allowed for the runtime document.css stylesheet.");
    }
    for (const [name, value] of attributes) {
      if (/^on[a-z]+$/i.test(name)) {
        report(line, "inline-event", "Inline event handlers are not allowed in a document.");
        continue;
      }
      if (name === "style") {
        report(line, "inline-style", "Inline styles are not allowed in a document; use the document classes.");
        continue;
      }
      if (!URL_ATTRIBUTES.has(name)) continue;
      const values = name === "srcset" ? splitSrcset(value) : [value];
      for (const candidate of values) {
        if (hasUnsafeScheme(candidate)) {
          report(line, "unsafe-url", `Unsafe URL scheme in ${name}. Use http(s) links or relative paths.`);
          break;
        }
        if (!allowedRuntimeScript && (RESOURCE_ATTRIBUTES.has(name) || ((tagName === "image" || tagName === "use") && (name === "href" || name === "xlink:href"))) && hasExternalResource(candidate)) {
          report(line, "external-asset", `External ${name} assets are not allowed in a document.`);
          break;
        }
      }
    }
    if (/^h[4-6]$/.test(tagName)) report(line, "heading-depth", `<${tagName}> is not allowed. Use h2 for sections and h3 below them.`);
    if (tagName === "details") report(line, "no-disclosure", `<${tagName}> is not allowed. A document shows everything it says.`);
    const role = attributes.get("role");
    if (role === "tab" || role === "tablist") report(line, "no-ui", `role="${role}" is not allowed. A document has no tabs.`);
    for (const name of names) {
      if (tagName === "code" && name.startsWith("language-")) {
        if (pre === 0) report(line, "code-language", `.${name} highlights only a code block. Put the code in a <pre>, or drop the class from inline code.`);
        else if (!(DOCUMENT_LANGUAGES as readonly string[]).includes(name.slice(9).toLowerCase())) {
          report(line, "code-language", `.${name} is not a language document mode knows. Name one of ${DOCUMENT_LANGUAGES.join(", ")}.`);
        }
      } else if (BANNED_CLASS_RE.test(name) || PREFER_COMPONENT_RE.test(name)) {
        report(line, "no-ui", `.${name} reads as UI. Write it as text, a table, or a list.`);
      } else {
        const allowedClasses: readonly string[] = inSvg ? SVG_CLASSES : DOCUMENT_CLASSES;
        if (!allowedClasses.includes(name)) report(line, "unknown-class", `.${name} is not in the document mode contract.`);
      }
    }
    if (tagName === "article" && names.includes("doc")) {
      const template = attributes.get("data-template");
      if (!(DOCUMENT_TEMPLATES as readonly string[]).includes(template ?? "")) {
        report(line, "template", 'An article.doc needs data-template="essay", "brief", or "post".');
      }
    }

    let figure: (typeof figures)[number] | undefined;
    if (tagName === "figure") {
      const chart = names.includes("chart");
      if (chart && names.includes("l-screen")) report(line, "chart-width", "A chart stays inside the page. Use l-body, l-outset, or l-page.");
      figure = {
        caption: false,
        chart,
        line,
        key: false,
        series: Number(attributes.get("data-series") ?? 1),
      };
      figures.push(figure);
    }
    const currentFigure = figures.at(-1);
    if (currentFigure && tagName === "figcaption") currentFigure.caption = true;
    if (currentFigure && names.includes("chart-key")) currentFigure.key = true;
    if (names.includes("chart-scroll")) {
      const named = attributes.get("aria-label") ?? attributes.get("aria-labelledby");
      if (attributes.get("role") !== "region" || attributes.get("tabindex") !== "0" || !named) {
        report(line, "chart-scroll", '.chart-scroll needs role="region", tabindex="0", and an accessible name.');
      }
    }

    if (tagName === "pre") pre += 1;
    if (tagName === "svg") svg += 1;
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content);
    if (tagName === "svg") svg = Math.max(0, svg - 1);
    if (tagName === "pre") pre = Math.max(0, pre - 1);
    if (tagName === "figure" && figure) {
      figures.pop();
      if (!figure.caption) report(figure.line, "figure-caption", "A <figure> needs a <figcaption> that states its takeaway.");
      if (figure.chart && figure.series > 1 && !figure.key) report(figure.line, "chart-key", "A chart with more than one series needs a ul.chart-key.");
    }
  };

  visit(parse(html, { sourceCodeLocationInfo: true, scriptingEnabled: false }) as unknown as ParsedNode);
  return diagnostics.sort((a, b) => a.line - b.line);
}
