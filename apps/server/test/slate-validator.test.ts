import { describe, expect, it } from "vitest";
import { compileServerSource, compileSlateFiles } from "../src/slate/compiler.js";
import { extractServerMeta } from "../src/slate/server-meta.js";
import { validateSlateBundle } from "../src/slate/validator.js";

const validDocument = `<!doctype html>
<html lang="en"><head><title>Brief</title></head><body>
<article class="doc" data-template="brief">
  <h1>Decision</h1><p class="dek">Summary.</p>
  <figure><img src="/diagram.svg" alt="Diagram" /><figcaption>Takeaway.</figcaption></figure>
  <figure class="chart l-page" data-series="2">
    <ul class="chart-key"><li><span class="swatch" aria-hidden="true"></span>One</li></ul>
    <div class="chart-scroll" role="region" tabindex="0" aria-label="Trend">
      <div class="chart-plot"><svg role="img" aria-label="Trend"><rect class="fill-ink" /></svg></div>
    </div>
    <figcaption>Trend caption.</figcaption>
  </figure>
  <pre><code class="language-ts">const x = 1</code></pre>
</article></body></html>`;

const validProductFiles = {
  "app.tsx": `import { createRoot } from "react-dom/client";\nimport { Button, Stack } from "@tempoxyz/ds";\nimport { Card } from "./components/Card";\nexport default function App() {\n  return <Stack gap="16"><Card /><Button>Continue</Button></Stack>;\n}\ncreateRoot(document.getElementById("root")!).render(<App />);\n`,
  "components/Card.tsx": `export function Card() {\n  return <div className="card">Card</div>;\n}\n`,
};

function rulesOf(issues: readonly { readonly rule: string }[]): string[] {
  return issues.map((issue) => issue.rule);
}

function issuesOf(result: ReturnType<typeof validateSlateBundle>): string[] {
  return rulesOf(result.issues);
}

describe("compileSlateFiles", () => {
  it("compiles TSX and rewrites relative and extensionless imports to .js", () => {
    const result = compileSlateFiles({
      "app.tsx": `import { Row } from "./components/Row.tsx";\nimport { util } from "./utils";\nexport default function App() { return <Row value={util()} />; }\n`,
      "components/Row.tsx": `export function Row({ value }: { value: number }) { return <div>{value}</div>; }\n`,
      "utils.ts": `export const util = (): number => 1;\n`,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.compiledFiles["app.js"]).toContain('from "./components/Row.js"');
    expect(result.compiledFiles["app.js"]).toContain('from "./utils.js"');
    expect(result.compiledFiles["app.js"]).toContain('from "react/jsx-runtime"');
    expect(result.compiledFiles["utils.js"]).toBe("export const util = () => 1;\n");
  });

  it("compiles server.ts with the TypeScript transform only", () => {
    const source = `import type { X } from "./x";\nexport const config = { hosts: ["api.example.com"] };\nexport default { fetch(): number { return 1; } };\n`;
    const js = compileServerSource(source);
    expect(js).not.toContain("import type");
    expect(js).toContain("export const config");
    expect(js).toContain("fetch()");
  });

  it("rewrites directory index imports and leaves bare packages intact", () => {
    const result = compileSlateFiles({
      "app.tsx": `import { Card } from "./components";\nimport { Button } from "@tempoxyz/ds";\nexport default function App() { return <Button>{Card()}</Button>; }\n`,
      "components/index.tsx": `export function Card() { return <div />; }\n`,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.compiledFiles["app.js"]).toContain('from "./components/index.js"');
    expect(result.compiledFiles["app.js"]).toContain('from "@tempoxyz/ds"');
  });

  it("returns exact Sucrase line and column on a syntax error", () => {
    const result = compileSlateFiles({ "app.tsx": "const a = 1;\nconst broken = <div>;\n" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]?.rule).toBe("syntax");
    expect(result.issues[0]?.path).toBe("app.tsx");
    expect(result.issues[0]?.line).toBe(2);
    expect(result.issues[0]?.column).toBeGreaterThan(0);
  });
});

describe("document validation", () => {
  it("accepts a clean document with templates, figures, charts, and code blocks", () => {
    const result = validateSlateBundle({ surface: "document", files: { "index.html": validDocument } });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("requires index.html", () => {
    const result = validateSlateBundle({ surface: "document", files: { "page.html": validDocument } });
    expect(result.ok).toBe(false);
    expect(issuesOf(result)).toContain("document/missing-index");
  });

  it("reports TDS document lint rules verbatim", () => {
    const html = `<article class="doc">
      <h4>Too deep</h4>
      <details><summary>Hidden</summary></details>
      <div class="card shadow custom-class" role="tab" data-template="nope"></div>
      <figure><img src="/a.png" alt="a" /></figure>
      <figure class="chart l-screen" data-series="3"><figcaption>Bad chart</figcaption></figure>
      <div class="chart-scroll"></div>
      <pre><code class="language-cobol">x</code></pre>
    </article>`;
    const result = validateSlateBundle({ surface: "document", files: { "index.html": html } });
    expect(result.ok).toBe(false);
    const rules = issuesOf(result);
    for (const rule of [
      "heading-depth",
      "no-disclosure",
      "no-ui",
      "unknown-class",
      "template",
      "figure-caption",
      "chart-width",
      "chart-key",
      "chart-scroll",
      "code-language",
    ]) {
      expect(rules).toContain(rule);
    }
    expect(result.issues.every((issue) => issue.path === "index.html" && issue.line !== undefined)).toBe(true);
  });

  it("rejects banned class prefixes and markup inside scripts/comments is ignored", () => {
    const html = `<article class="doc" data-template="post">
      <!-- <div class="card"><h5>Hidden</h5></div> -->
      <script>const x = "<h4 class='chip'>";</script>
      <div class="badge-new"></div>
    </article>`;
    const result = validateSlateBundle({ surface: "document", files: { "index.html": html } });
    expect(issuesOf(result)).toEqual(["forbidden-tag", "no-ui"]);
  });
});

describe("file limits", () => {
  it("rejects invalid paths, too many files, oversized files, and oversized totals", () => {
    const invalid = validateSlateBundle({ surface: "document", files: { "../index.html": validDocument } });
    expect(issuesOf(invalid)).toContain("files/invalid-path");

    const tooMany: Record<string, string> = { "index.html": validDocument };
    for (let i = 0; i < 32; i += 1) tooMany[`f${i}.txt`] = "x";
    expect(issuesOf(validateSlateBundle({ surface: "document", files: tooMany }))).toContain("files/limit");

    const big = validateSlateBundle({ surface: "document", files: { "index.html": validDocument, "big.txt": "x".repeat(512 * 1024 + 1) } });
    expect(issuesOf(big)).toContain("files/size");

    const total = validateSlateBundle({
      surface: "document",
      files: { "index.html": validDocument, "a.txt": "x".repeat(500 * 1024), "b.txt": "x".repeat(500 * 1024), "c.txt": "x".repeat(500 * 1024), "d.txt": "x".repeat(500 * 1024), "e.txt": "x".repeat(200 * 1024) },
    });
    expect(issuesOf(total)).toContain("files/total-size");
  });
});

describe("product validation", () => {
  it("accepts a clean product app and compiles the bundle", () => {
    const result = validateSlateBundle({ surface: "product", files: validProductFiles });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.compiledFiles["app.js"]).toContain("./components/Card.js");
    expect(result.compiledFiles["components/Card.js"]).toContain("_jsx");
  });

  it("requires an entry file with a default export", () => {
    expect(issuesOf(validateSlateBundle({ surface: "product", files: { "index.ts": "export default 1" } }))).toContain("product/missing-entry");
    expect(issuesOf(validateSlateBundle({ surface: "product", files: { "app.tsx": "export const App = () => <div />" } }))).toContain("product/default-export");
  });

  it("rejects non-pinned packages and unresolved relative imports", () => {
    const files = {
      "app.tsx": `import { Dialog } from "@radix-ui/react-dialog";\nimport "tailwindcss";\nimport { X } from "lucide-react";\nimport { Button } from "@base-ui/react";\nimport { Missing } from "./missing";\nexport default function App() { return <div>{String(Dialog)}{X}{Button}{Missing}</div>; }\n`,
    };
    const result = validateSlateBundle({ surface: "product", files });
    expect(result.ok).toBe(false);
    const disallowed = result.issues.filter((issue) => issue.rule === "imports/disallowed");
    expect(disallowed.length).toBe(4);
    expect(issuesOf(result)).toContain("imports/unresolved");
  });

  it("rejects excluded crypto/Tempo exports and respects allowedExports", () => {
    const excluded = validateSlateBundle({
      surface: "product",
      files: { "app.tsx": `import { TempoLogo, Button } from "@tempoxyz/ds";\nexport default function App() { return <Button>{String(TempoLogo)}</Button>; }\n` },
    });
    expect(excluded.ok).toBe(false);
    expect(issuesOf(excluded)).toContain("tds/excluded-export");

    const namespace = validateSlateBundle({
      surface: "product",
      files: { "app.tsx": `import * as ds from "@tempoxyz/ds";\nexport default function App() { return <div>{String(ds.Token)}</div>; }\n` },
    });
    expect(issuesOf(namespace)).toContain("tds/excluded-export");

    const allowed = validateSlateBundle({
      surface: "product",
      files: { "app.tsx": `import { Select } from "@tempoxyz/ds";\nexport default function App() { return <div>{String(Select)}</div>; }\n` },
      allowedExports: { "@tempoxyz/ds": new Set(["Button"]) },
    });
    expect(issuesOf(allowed)).toContain("imports/disallowed-export");
  });

  it("lints native controls while skipping elements inside render props", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import { Button, Select } from "@tempoxyz/ds";\nexport default function App() {\n  return (\n    <div>\n      <button>Raw</button>\n      <input type="checkbox" />\n      <input type="file" />\n      <Select render={<button>Pick</button>} />\n      <Dialog.Trigger asChild><Button>Open</Button></Dialog.Trigger>\n    </div>\n  );\n}\n`,
      },
    });
    const rules = issuesOf(result);
    expect(rules.filter((rule) => rule === "tds/prefer-component")).toHaveLength(2);
    expect(rules).toContain("tds/no-as-child");
  });

  it("lints raw inline styles outside svg/canvas and allows token values", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `export default function App() {\n  return (\n    <div>\n      <section style={{ color: "#000", padding: 16 }} />\n      <section style={{ color: "var(--token)", padding: 0 }} />\n      <svg><rect style={{ fill: "#fff", strokeWidth: 2 }} /></svg>\n    </div>\n  );\n}\n`,
      },
    });
    const raw = result.issues.filter((issue) => issue.rule === "tds/no-raw-values");
    expect(raw).toHaveLength(2);
    expect(raw.map((issue) => issue.message).join(" ")).toContain("'color' sets the raw value \"#000\"");
    expect(raw.map((issue) => issue.message).join(" ")).toContain("'padding' sets the raw value 16");
  });

  it("lints style tags, accessible names, and missing map keys", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import { Button, Gauge } from "@tempoxyz/ds";\nconst items = ["a", "b"];\nexport default function App() {\n  return (\n    <div>\n      <style>{"div { color: red }"}</style>\n      <Button shape="icon"><span /></Button>\n      <Button shape="icon" aria-label="Copy"><span /></Button>\n      <Gauge value={1} />\n      <ul>{items.map((item) => <li>{item}</li>)}</ul>\n      <ol>{items.map((item) => <li key={item}>{item}</li>)}</ol>\n    </div>\n  );\n}\n`,
      },
    });
    const rules = issuesOf(result);
    expect(rules).toContain("tds/no-style-tag");
    expect(rules.filter((rule) => rule === "tds/require-accessible-name")).toHaveLength(2);
    expect(rules.filter((rule) => rule === "react/missing-key")).toHaveLength(1);
  });

  it("reports missing keys in nested maps and skips canvas styles", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `const groups = [{ items: ["a"] }];\nexport default function App() {\n  return (\n    <div>\n      <canvas><div style={{ color: "#000" }} /></canvas>\n      <ul>{groups.map((group) => <li>{group.items.map((item) => <span>{item}</span>)}</li>)}</ul>\n    </div>\n  );\n}\n`,
      },
    });
    expect(result.issues.filter((issue) => issue.rule === "react/missing-key").length).toBe(2);
    expect(result.issues.filter((issue) => issue.rule === "tds/no-raw-values")).toHaveLength(0);
  });

  it("returns exact Sucrase syntax location for broken product TSX", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: { "app.tsx": "export default function App() {\n  return <div>;\n}\n" },
    });
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.rule === "syntax" && issue.path === "app.tsx" && issue.line === 2)).toBe(true);
  });
});

describe("studio runtime validation", () => {
  it("accepts studio modules and compiles CSS imports into style modules", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css";
import { Button } from "@kiko/ui/headless";
import { FadeUp } from "@kiko/amicro";
import { BarChart, Bar, BarXAxis } from "@bklitui/ui/charts";
import { Toaster, toast } from "sonner";
import { Drawer } from "vaul";
import { useDebounce } from "@kiko/behaviors";
import { Rating, RatingItem } from "@ui-sdk/react/rating";
export default function App(){const q=useDebounce("x");return <main><FadeUp><Button onClick={()=>toast.success(q)}>Save</Button></FadeUp><BarChart data={[{name:"A",value:1}]} xDataKey="name"><Bar dataKey="value" /><BarXAxis /></BarChart><Drawer.Root><Drawer.Trigger>Open</Drawer.Trigger></Drawer.Root><Rating aria-label="Rating" defaultValue={3}><RatingItem>★</RatingItem></Rating><Toaster /></main>}`,
        "styles.css": ".app { background: #101010; padding: 24px; }",
      },
    });
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.compiledFiles["app.js"]).toContain("./styles.css.js");
    expect(result.compiledFiles["styles.css.js"]).toContain("document.createElement('style')");
    expect(result.compiledFiles["styles.css.js"]).toContain("#101010");
  });

  it("rejects unknown studio exports and unsafe CSS", () => {
    const badExport = validateSlateBundle({
      surface: "product",
      files: { "app.tsx": `import { Nope } from "@kiko/ui/headless";\nexport default function App(){return <main>{String(Nope)}</main>;}` },
    });
    expect(issuesOf(badExport)).toContain("imports/disallowed-export");
    const badCss = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css";\nexport default function App(){return <main />;}`,
        "styles.css": "@import url(https://evil.example/x.css); .a { background: url(https://evil.example/a.png); }",
      },
    });
    expect(issuesOf(badCss)).toContain("css/external-import");
    expect(issuesOf(badCss)).toContain("css/external-url");
  });

  it("accepts App.tsx as an entry alias and compiles it to app.js", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: { "App.tsx": `export default function App(){return <main>Hello</main>;}` },
    });
    expect(result.ok).toBe(true);
    expect(result.compiledFiles["app.js"]).toContain("Hello");
  });

  it("rejects scripts, forms, and inline events in documents", () => {
    const result = validateSlateBundle({
      surface: "document",
      files: {
        "index.html": `<article class="doc" data-template="post"><h1>Title</h1><form><button onclick="x()">Go</button></form></article>`,
      },
    });
    const rules = issuesOf(result);
    expect(rules).toContain("forbidden-tag");
    expect(rules).toContain("inline-event");
  });
});


describe("studio surface hardening", () => {
  it("accepts every product entry alias and maps App.* to app.js", () => {
    for (const entry of ["app.tsx", "App.tsx", "app.ts", "App.ts", "app.jsx", "App.jsx", "app.js", "App.js"]) {
      const source = entry.endsWith(".jsx") || entry.endsWith(".js")
        ? "export default function App(){return null;}"
        : "export default function App(){return <main>Hello</main>;}";
      const result = validateSlateBundle({ surface: "product", files: { [entry]: source } });
      expect(result.ok, entry).toBe(true);
      expect(result.compiledFiles["app.js"], entry).toBeDefined();
    }
  });

  it("rewrites extensionless CSS imports and rejects named CSS imports and collisions", () => {
    const extensionless = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles"; export default function App(){return <main />;}`,
        "styles.css": ".a { color: red; }",
      },
    });
    expect(extensionless.ok).toBe(true);
    expect(extensionless.compiledFiles["app.js"]).toContain('"./styles.css.js"');

    const named = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import { foo } from "./styles.css"; export default function App(){return <main>{foo}</main>;}`,
        "styles.css": ".a { color: red; }",
      },
    });
    expect(named.ok).toBe(false);
    expect(issuesOf(named)).toContain("imports/disallowed-export");

    const collision = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css"; export default function App(){return <main />;}`,
        "styles.css": ".a { color: red; }",
        "styles.css.js": "export const hacked = true;",
      },
    });
    expect(issuesOf(collision)).toContain("files/reserved-css-module");
  });

  it("normalizes escaped CSS and ignores comments while rejecting obfuscated external URLs", () => {
    const escaped = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css"; export default function App(){return <main />;}`,
        "styles.css": ".a { background: url(\\68 ttps://evil.example/x.png); }",
      },
    });
    expect(issuesOf(escaped)).toContain("css/external-url");

    const comment = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css"; export default function App(){return <main />;}`,
        "styles.css": "/* url(https://example.com/x) @import */ .a { color: red; }",
      },
    });
    expect(comment.ok).toBe(true);
  });

  it("rejects mixed surfaces and ambiguous inference", () => {
    const mixed = validateSlateBundle({
      surface: "product",
      files: {
        "index.html": validDocument,
        "app.tsx": "export default function App(){return <main />;}",
      },
    });
    expect(issuesOf(mixed)).toContain("product/mixed-surface");

    const extraDocument = validateSlateBundle({
      surface: "document",
      files: {
        "index.html": validDocument,
        "app.tsx": "export default function App(){return <main />;}",
      },
    });
    expect(issuesOf(extraDocument)).toContain("document/unexpected-file");
  });

  it("blocks document XSS bypasses, unsafe URLs and extra executable files", () => {
    const xss = validateSlateBundle({
      surface: "document",
      files: {
        "index.html": `<article class="doc" data-template="post"><h1>T</h1><svg/onload=alert(1)></svg><img src="x"onerror=alert(1)><a href="javascript:alert(1)">x</a><img src="https://evil.example/x.png"><link rel="stylesheet" href="https://evil.example/x.css"><p style="color:red">p</p></article>`,
      },
    });
    const rules = issuesOf(xss);
    expect(rules).toContain("inline-event");
    expect(rules).toContain("unsafe-url");
    expect(rules).toContain("external-asset");
    expect(rules).toContain("forbidden-tag");
    expect(rules).toContain("inline-style");

    const extra = validateSlateBundle({
      surface: "document",
      files: { "index.html": validDocument, "evil.svg": "<svg onload=alert(1) />" },
    });
    expect(issuesOf(extra)).toContain("document/unexpected-file");

    const benign = validateSlateBundle({
      surface: "document",
      files: {
        "index.html": `<article class="doc" data-template="post"><h1>T</h1><p title="use onclick=foo">Readable</p></article>`,
      },
    });
    expect(benign.ok).toBe(true);
  });

  it("handles CSS strings, image-set, compiled collisions, and full-page document head tags", () => {
    const imageSet = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css"; export default function App(){return <main />;}`,
        "styles.css": '.a { background: image-set(url(data:image/gif;base64,AAAA) 1x, "https://evil.example/x.png" 2x); }',
      },
    });
    expect(issuesOf(imageSet)).toContain("css/external-url");

    const stringComment = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css"; export default function App(){return <main />;}`,
        "styles.css": '.a::after { content: "/*"; background: url(https://evil.example/x.png); content: "*/"; }',
      },
    });
    expect(issuesOf(stringComment)).toContain("css/external-url");

    const literalUrlString = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import "./styles.css"; export default function App(){return <main />;}`,
        "styles.css": '.a::after { content: "url(https://example.com)"; }',
      },
    });
    expect(literalUrlString.ok).toBe(true);

    const collision = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `export default function App(){return <main />;}`,
        "foo.ts": "export const a = 1;",
        "foo.js": "export const a = 2;",
      },
    });
    expect(issuesOf(collision)).toContain("files/output-collision");

    const fullPage = validateSlateBundle({
      surface: "document",
      files: {
        "index.html": `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/slate-runtime/v2/document/document.css"><title>Brief</title></head><body><article class="doc" data-template="brief"><h1>Brief</h1></article></body></html>`,
      },
    });
    expect(fullPage.ok).toBe(true);

    const unsafeMeta = validateSlateBundle({
      surface: "document",
      files: {
        "index.html": `<html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="stylesheet" href="https://evil.example/x.css"></head><body><article class="doc" data-template="post"><h1>Bad</h1></article></body></html>`,
      },
    });
    expect(issuesOf(unsafeMeta).filter((rule) => rule === "forbidden-tag").length).toBe(2);
  });

  it("lints @kiko/ui aliases and studio compound namespace misuse", () => {
    const bad = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import { Dialog as TdsDialog } from "@kiko/ui";
import { Dialog, Button } from "@kiko/ui/headless";
import { Drawer } from "vaul";
export default function App(){return <main><TdsDialog>x</TdsDialog><Dialog>x</Dialog><Drawer>x</Drawer><Button>Ok</Button></main>;}`,
      },
    });
    expect(issuesOf(bad).filter((rule) => rule === "tds/compound-namespace")).toHaveLength(3);

    const good = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `import { Dialog, Button } from "@kiko/ui/headless";
import { Drawer } from "vaul";
export default function App(){return <main><Dialog.Root><Dialog.Trigger>Open</Dialog.Trigger></Dialog.Root><Drawer.Root><Drawer.Trigger>Open</Drawer.Trigger></Drawer.Root><Button>Ok</Button></main>;}`,
      },
    });
    expect(good.ok).toBe(true);
  });
});

describe("server.ts metadata and validation", () => {
  const validServer = `import type { SlateServerConfig } from "@kiko/protocol/slate";
export const config: SlateServerConfig = {
  hosts: ["api.example.com"],
  secrets: {
    API_KEY: { host: "api.example.com", header: "Authorization", prefix: "Bearer " },
  },
};
export const migrations = [\`CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL);\`, "CREATE INDEX idx_items_name ON items(name)"];
export const events = [{ name: "item.created", description: "An item was created." }];
export const tools = [
  { name: "list_items", description: "List items.", readOnly: true, inputSchema: { type: "object", properties: {}, additionalProperties: false } },
];
export const prompts = [{ name: "summary", description: "Summarize items." }];
export const cron = [{ name: "daily", schedule: "0 9 * * 1-5" }];
export default {
  async fetch(req: Request, env: unknown, user: unknown) {
    return new Response("ok");
  },
};
`;

  it("extracts static server metadata without evaluating the module", () => {
    const result = extractServerMeta(validServer);
    expect(result.issues).toEqual([]);
    expect(result.meta.config.hosts).toEqual(["api.example.com"]);
    expect(result.meta.config.secrets?.["API_KEY"]).toEqual({ host: "api.example.com", header: "Authorization", prefix: "Bearer " });
    expect(result.meta.migrations).toHaveLength(2);
    expect(result.meta.events).toEqual([{ name: "item.created", description: "An item was created." }]);
    expect(result.meta.tools[0]).toEqual({
      name: "list_items",
      description: "List items.",
      readOnly: true,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    });
    expect(result.meta.prompts).toEqual([{ name: "summary", description: "Summarize items." }]);
    expect(result.meta.cron).toEqual([{ name: "daily", schedule: "0 9 * * 1-5" }]);
    expect(result.meta.hasFetch).toBe(true);

    const pwn = extractServerMeta(`export default { async fetch() { (globalThis as Record<string, unknown>).__slate_pwned = true; return new Response("x"); } };\n`);
    expect(pwn.meta.hasFetch).toBe(true);
    expect((globalThis as Record<string, unknown>).__slate_pwned).toBeUndefined();
  });

  it("supports arrow fetch handlers, JSON-style keys, and flattened metadata fields", () => {
    const result = extractServerMeta(`export const tools = [{ "name": "ping", "description": "Ping", "readOnly": false }];\nexport default { fetch: async (req: Request) => new Response("ok") };\n`);
    expect(result.issues).toEqual([]);
    expect(result.hasFetch).toBe(true);
    expect(result.tools).toEqual([{ name: "ping", description: "Ping", readOnly: false }]);
  });

  it("supports export lists and missing fetch", () => {
    const result = extractServerMeta(`const config = { hosts: ["api.example.com"] };\nexport { config };\nexport default { async other() { return new Response("x"); } };\n`);
    expect(result.issues).toEqual([]);
    expect(result.meta.config.hosts).toEqual(["api.example.com"]);
    expect(result.meta.hasFetch).toBe(false);
  });

  it("validates hosts and secret bindings", () => {
    const cases = [
      ["*.example.com", "server/host"],
      ["127.0.0.1", "server/host"],
      ["10.0.0.8", "server/host"],
      ["localhost", "server/host"],
      ["http://api.example.com", "server/host"],
    ] as const;
    for (const [host, rule] of cases) {
      const result = extractServerMeta(`export const config = { hosts: [${JSON.stringify(host)}] };\n`);
      expect(rulesOf(result.issues)).toContain(rule);
    }
    const secret = extractServerMeta(`export const config = { hosts: ["api.example.com"], secrets: { KEY: { host: "other.example.com", header: "" } } };\n`);
    expect(secret.issues.map((issue) => issue.rule)).toContain("server/secret-host");
    expect(secret.issues.map((issue) => issue.rule)).toContain("server/secret-header");
  });

  it("blocks forbidden migrations and invalid SQL", () => {
    const forbidden = ["CREATE TABLE _tock_meta (id TEXT)", "CREATE TABLE slate_evil (id TEXT)", "CREATE TABLE tock_evil (id TEXT)", "CREATE TABLE sqlite_evil (id TEXT)", "ATTACH DATABASE 'x' AS x", "PRAGMA journal_mode = WAL", "not actually sql"];
    for (const sql of forbidden) {
      const result = extractServerMeta(`export const migrations = [${JSON.stringify(sql)}];\n`);
      expect(result.issues.map((issue) => issue.rule)).toContain("server/migration");
    }
    const commentsOnly = extractServerMeta(`export const migrations = ["-- nothing here"];\n`);
    expect(commentsOnly.issues.map((issue) => issue.rule)).toContain("server/migration");
  });

  it("extracts config.mcpServers and webhooks specs without evaluating run handlers", () => {
    const result = extractServerMeta(`
      export const config = { hosts: ["api.example.com"], mcpServers: ["linear", "slack"] };
      export const webhooks = [
        {
          name: "stripe",
          description: "Stripe events",
          secretName: "STRIPE_SECRET",
          run: async (payload, { env, headers, deliveryId }) => {
            const tricky = "} still a string {";
            const nested = \`template }\`;
            return { ok: true, tricky, nested, deliveryId, headers };
          },
        },
        {
          name: "github",
          description: "GitHub events",
          run: async (payload) => payload,
        },
      ];
      export default { async fetch() { return new Response("ok"); } };
    `);
    expect(result.issues).toEqual([]);
    expect(result.meta.config.mcpServers).toEqual(["linear", "slack"]);
    expect(result.meta.webhooks).toEqual([
      {
        name: "stripe",
        description: "Stripe events",
        secretName: "STRIPE_SECRET",
      },
      { name: "github", description: "GitHub events" },
    ]);
  });

  it("validates config.mcpServers and webhooks metadata shapes", () => {
    const badList = extractServerMeta(
      `export const config = { hosts: ["api.example.com"], mcpServers: "linear" };`,
    );
    expect(rulesOf(badList.issues)).toContain("server/mcp-servers");

    const badEntry = extractServerMeta(
      `export const config = { hosts: ["api.example.com"], mcpServers: ["linear", ""] };`,
    );
    expect(rulesOf(badEntry.issues)).toContain("server/mcp-servers");

    const badWebhooks = extractServerMeta(
      `export const webhooks = [{ name: "", description: 1, secretName: 2 }];`,
    );
    expect(rulesOf(badWebhooks.issues)).toContain("server/webhooks");

    const notArray = extractServerMeta(`export const webhooks = { name: "stripe" };`);
    expect(rulesOf(notArray.issues)).toContain("server/webhooks");

    const badSecret = extractServerMeta(
      `export const webhooks = [{ name: "stripe", description: "Events", secretName: 42 }];`,
    );
    expect(rulesOf(badSecret.issues)).toContain("server/webhooks");
  });

  it("extracts custom view metadata and rejects invalid view URIs", () => {
    const valid = extractServerMeta(`
      export const views = [
        {
          uri: "slate://views/notes.json",
          name: "Notes",
          description: "List notes",
          mimeType: "application/json",
          run: async ({ env, user }) => ({ env, user }),
        },
        {
          uri: "app://summary",
          name: "Summary",
          description: "Summary view",
          read: async () => "ok",
        },
      ];
    `);
    expect(valid.issues).toEqual([]);
    expect(valid.meta.views).toEqual([
      {
        uri: "slate://views/notes.json",
        name: "Notes",
        description: "List notes",
        mimeType: "application/json",
      },
      {
        uri: "app://summary",
        name: "Summary",
        description: "Summary view",
        mimeType: "application/json",
      },
    ]);
    expect(extractServerMeta(`export const config = { hosts: ["api.example.com"] };`).meta.views).toEqual([]);

    for (const uri of [
      "https://example.com/view",
      "slate://other/notes.json",
      "app://has space",
      "slate://views/bad\turi",
    ]) {
      const result = extractServerMeta(
        `export const views = [{ uri: ${JSON.stringify(uri)}, name: "Bad", description: "Bad view" }];`,
      );
      expect(rulesOf(result.issues), uri).toContain("server/views");
    }
    const missingFields = extractServerMeta(
      `export const views = [{ uri: "slate://views/ok", name: "", description: "", mimeType: 1 }];`,
    );
    expect(rulesOf(missingFields.issues)).toContain("server/views");
    const notArray = extractServerMeta(`export const views = { uri: "slate://views/ok" };`);
    expect(rulesOf(notArray.issues)).toContain("server/views");
  });

  it("validates five-field cron expressions", () => {
    for (const schedule of ["* * * * *", "*/5 0-23 * jan-mar 1,3-5", "0 9 * * 1-5"]) {
      expect(extractServerMeta(`export const cron = [{ name: "job", schedule: ${JSON.stringify(schedule)} }];\n`).issues).toEqual([]);
    }
    for (const schedule of ["* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "not cron", "*/0 * * * *"]) {
      const result = extractServerMeta(`export const cron = [{ name: "job", schedule: ${JSON.stringify(schedule)} }];\n`);
      expect(result.issues.map((issue) => issue.rule)).toContain("server/cron");
    }
  });

  it("validates server.ts through validateSlateBundle for both surfaces", () => {
    const product = validateSlateBundle({
      surface: "product",
      files: { ...validProductFiles, "server.ts": validServer },
    });
    expect(product.issues).toEqual([]);
    expect(product.ok).toBe(true);
    expect(product.compiledFiles["server.js"]).toContain("export const config");
    expect(product.serverMeta?.hasFetch).toBe(true);

    const doc = validateSlateBundle({
      surface: "document",
      files: { "index.html": validDocument, "server.ts": validServer },
    });
    expect(doc.issues).toEqual([]);
    expect(doc.ok).toBe(true);
    expect(doc.serverMeta?.config.hosts).toEqual(["api.example.com"]);
    expect(doc.compiledFiles["server.js"]).toContain("export const config");

    const bad = validateSlateBundle({
      surface: "product",
      files: { ...validProductFiles, "server.ts": `export const config = { hosts: ["localhost"] };\n` },
    });
    expect(bad.ok).toBe(false);
    expect(issuesOf(bad)).toContain("server/host");
  });

  it("catches server.ts syntax errors with exact line and column", () => {
    const result = validateSlateBundle({
      surface: "product",
      files: { ...validProductFiles, "server.ts": "export const config = {\n  hosts: [\n};\n" },
    });
    expect(result.ok).toBe(false);
    const issue = result.issues.find((candidate) => candidate.rule === "syntax" && candidate.path === "server.ts");
    expect(issue?.line).toBeGreaterThanOrEqual(1);
    expect(issue?.column).toBeGreaterThan(0);
  });

  it("rejects relative imports in server.ts at publish time", () => {
    const actionMessage =
      "server.ts must be self-contained; inline helper modules or use allowed server packs (valibot, defu, es-toolkit, ufo)";
    for (const specifier of ["./helper", "../shared/helper"]) {
      const serverSource = `import { helper } from ${JSON.stringify(specifier)};\nexport default { async fetch() { return new Response(helper()); } };\n`;
      const product = validateSlateBundle({
        surface: "product",
        files: { ...validProductFiles, "server.ts": serverSource },
      });
      expect(product.ok).toBe(false);
      const productImportIssue = product.issues.find(
        (issue) => issue.rule === "imports/disallowed" && issue.path === "server.ts",
      );
      expect(productImportIssue?.message).toContain(actionMessage);

      const document = validateSlateBundle({
        surface: "document",
        files: { "index.html": validDocument, "server.ts": serverSource },
      });
      expect(document.ok).toBe(false);
      const documentImportIssue = document.issues.find(
        (issue) => issue.rule === "imports/disallowed" && issue.path === "server.ts",
      );
      expect(documentImportIssue?.message).toContain(actionMessage);

      const compiled = compileSlateFiles({ "server.ts": serverSource });
      expect(compiled.ok).toBe(false);
      if (!compiled.ok) {
        const compileIssue = compiled.issues.find(
          (issue) => issue.rule === "imports/disallowed" && issue.path === "server.ts",
        );
        expect(compileIssue?.message).toContain(actionMessage);
      }
    }
  });

  it("rejects rendering TDS compound namespace objects directly and unknown compound parts", () => {
    const bareTextInput = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `
import { TextInput, Surface } from "@tempoxyz/ds";
export default function App() {
  return <Surface><TextInput placeholder="Task" /></Surface>;
}
`,
      },
    });
    expect(bareTextInput.ok).toBe(false);
    const bareIssue = bareTextInput.issues.find((i) => i.rule === "tds/compound-namespace");
    expect(bareIssue?.message).toContain("TextInput");
    expect(bareIssue?.fix).toContain("<TextInput.Group><TextInput.Control");

    const badPart = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `
import { TextInput, Surface } from "@tempoxyz/ds";
export default function App() {
  return <Surface><TextInput.Group><TextInput.Input placeholder="Task" /></TextInput.Group></Surface>;
}
`,
      },
    });
    expect(badPart.ok).toBe(false);
    const partIssue = badPart.issues.find((i) => i.rule === "tds/unknown-compound-part");
    expect(partIssue?.message).toContain("Input");
    expect(partIssue?.message).toContain("Control");

    const validCompound = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `
import { TextInput, Surface } from "@tempoxyz/ds";
import { AdminShell } from "@tempoxyz/ds/admin";
export default function App() {
  return (
    <AdminShell.Root>
      <Surface>
        <TextInput.Group>
          <TextInput.Control placeholder="Task" />
        </TextInput.Group>
      </Surface>
    </AdminShell.Root>
  );
}
`,
      },
    });
    expect(validCompound.ok).toBe(true);

    const bareAdminShell = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `
import { AdminShell } from "@tempoxyz/ds/admin";
export default function App() {
  return <AdminShell>Hi</AdminShell>;
}
`,
      },
    });
    expect(bareAdminShell.ok).toBe(false);
    expect(bareAdminShell.issues.some((i) => i.rule === "tds/compound-namespace")).toBe(true);
  });

  it("rejects hallucinated @tempoxyz/ds and @tempoxyz/ds/icons exports by default with suggestions", () => {
    const hallucinated = validateSlateBundle({
      surface: "product",
      files: {
        "app.tsx": `
import { Card, Input } from "@tempoxyz/ds";
import { PlusIcon } from "@tempoxyz/ds/icons";
export default function App() {
  return <Card><Input /><PlusIcon /></Card>;
}
`,
      },
    });
    expect(hallucinated.ok).toBe(false);
    const badExports = hallucinated.issues.filter((i) => i.rule === "imports/disallowed-export");
    expect(badExports.map((i) => i.message).join("\n")).toContain('"Card"');
    expect(badExports.map((i) => i.message).join("\n")).toContain("Surface");
    expect(badExports.map((i) => i.message).join("\n")).toContain('"PlusIcon"');
    expect(badExports.map((i) => i.message).join("\n")).toContain('Use "Plus"');
  });
});
