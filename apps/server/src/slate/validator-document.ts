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
  "script", "style", "form", "iframe", "input", "button", "select", "textarea",
  "video", "audio", "source", "object", "embed",
]);


export interface DocumentDiagnostic {
  readonly line: number;
  readonly message: string;
  readonly rule: string;
}

function documentAttribute(attributes: string, name: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|\\s)${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+)))?(?=\\s|$)`,
    "i",
  );
  const match = pattern.exec(attributes);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

function* documentTags(html: string) {
  const pattern =
    /<!--[\s\S]*?-->|<(script|style|textarea)\b((?:[^>"']|"[^"]*"|'[^']*')*)>[\s\S]*?<\/\1\s*>|<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  for (const match of html.matchAll(pattern)) {
    if (match[0].startsWith("<!--")) continue;
    const attributes = (match[1] ? match[2] : match[5])?.trim() ?? "";
    yield {
      attributes: attributes.replace(/\/$/, ""),
      closing: match[3] === "/",
      index: match.index,
      name: (match[1] ?? match[4] ?? "").toLowerCase(),
      selfClosing: attributes.endsWith("/"),
    };
  }
}

export function lintDocumentHtml(html: string): DocumentDiagnostic[] {
  const diagnostics: DocumentDiagnostic[] = [];
  const report = (index: number, rule: string, message: string): void => {
    diagnostics.push({ line: html.slice(0, index).split("\n").length, message, rule });
  };
  const figures: { caption: boolean; chart: boolean; index: number; key: boolean; series: number }[] = [];
  let pre = 0;
  let svg = 0;
  for (const tag of documentTags(html)) {
    if (tag.name === "pre" && !tag.selfClosing) pre = Math.max(0, pre + (tag.closing ? -1 : 1));
    if (tag.name === "svg" && !tag.selfClosing) svg += tag.closing ? -1 : 1;
    if (tag.closing) {
      if (tag.name !== "figure") continue;
      const figure = figures.pop();
      if (!figure) continue;
      if (!figure.caption) report(figure.index, "figure-caption", "A <figure> needs a <figcaption> that states its takeaway.");
      if (figure.chart && figure.series > 1 && !figure.key) report(figure.index, "chart-key", "A chart with more than one series needs a ul.chart-key.");
      continue;
    }
    const names = (documentAttribute(tag.attributes, "class") ?? "").split(/\s+/).filter(Boolean);
    const inSvg = svg > 0 || tag.name === "svg";
    if (!tag.closing && FORBIDDEN_DOCUMENT_TAGS.has(tag.name)) {
      report(tag.index, "forbidden-tag", `<${tag.name}> is not allowed in a document.`);
    }
    if (/(?:^|\s)on[a-z]+\s*=/i.test(tag.attributes)) {
      report(tag.index, "inline-event", "Inline event handlers are not allowed in a document.");
    }
    if (/^h[4-6]$/.test(tag.name)) report(tag.index, "heading-depth", `<${tag.name}> is not allowed. Use h2 for sections and h3 below them.`);
    if (tag.name === "details") report(tag.index, "no-disclosure", `<${tag.name}> is not allowed. A document shows everything it says.`);
    const role = documentAttribute(tag.attributes, "role");
    if (role === "tab" || role === "tablist") report(tag.index, "no-ui", `role="${role}" is not allowed. A document has no tabs.`);
    for (const name of names) {
      if (tag.name === "code" && name.startsWith("language-")) {
        if (pre === 0) report(tag.index, "code-language", `.${name} highlights only a code block. Put the code in a <pre>, or drop the class from inline code.`);
        else if (!(DOCUMENT_LANGUAGES as readonly string[]).includes(name.slice(9).toLowerCase())) {
          report(tag.index, "code-language", `.${name} is not a language document mode knows. Name one of ${DOCUMENT_LANGUAGES.join(", ")}.`);
        }
      } else if (BANNED_CLASS_RE.test(name) || PREFER_COMPONENT_RE.test(name)) {
        report(tag.index, "no-ui", `.${name} reads as UI. Write it as text, a table, or a list.`);
      } else {
        const allowedClasses: readonly string[] = inSvg ? SVG_CLASSES : DOCUMENT_CLASSES;
        if (!allowedClasses.includes(name)) report(tag.index, "unknown-class", `.${name} is not in the document mode contract.`);
      }
    }
    if (tag.name === "article" && names.includes("doc")) {
      const template = documentAttribute(tag.attributes, "data-template");
      if (!(DOCUMENT_TEMPLATES as readonly string[]).includes(template ?? "")) {
        report(tag.index, "template", 'An article.doc needs data-template="essay", "brief", or "post".');
      }
    }
    if (tag.name === "figure") {
      const chart = names.includes("chart");
      if (chart && names.includes("l-screen")) report(tag.index, "chart-width", "A chart stays inside the page. Use l-body, l-outset, or l-page.");
      figures.push({
        caption: false,
        chart,
        index: tag.index,
        key: false,
        series: Number(documentAttribute(tag.attributes, "data-series") ?? 1),
      });
    }
    const figure = figures.at(-1);
    if (figure && tag.name === "figcaption") figure.caption = true;
    if (figure && names.includes("chart-key")) figure.key = true;
    if (names.includes("chart-scroll")) {
      const named = documentAttribute(tag.attributes, "aria-label") ?? documentAttribute(tag.attributes, "aria-labelledby");
      if (documentAttribute(tag.attributes, "role") !== "region" || documentAttribute(tag.attributes, "tabindex") !== "0" || !named) {
        report(tag.index, "chart-scroll", '.chart-scroll needs role="region", tabindex="0", and an accessible name.');
      }
    }
  }
  return diagnostics.sort((a, b) => a.line - b.line);
}
