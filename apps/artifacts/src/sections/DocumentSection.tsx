import { useEffect, useState } from "react";
import { Badge, ChoiceGroup, Inline, ListGroup, Stack, StatusChip, Surface } from "@tempoxyz/ds";
import { DemoCard, SectionIntro } from "../components/DemoBlock";

type TemplateKey = "brief" | "essay" | "post";
type ViewportKey = "desktop" | "mobile";

const TEMPLATES: Readonly<Record<TemplateKey, { readonly label: string; readonly html: string }>> = {
  brief: {
    label: "Executive Brief",
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Q4 Launch Readiness Brief</title>
  <link rel="stylesheet" href="/slate-runtime/v2/document/document.css">
  <script defer src="/slate-runtime/v2/document/script.js"></script>
</head>
<body>
<div class="brief">
  <header>
    <h1>Q4 Launch Readiness Brief</h1>
    <p class="dek">Slate v2 surfaces are verified across desktop and mobile with zero external dependencies.</p>
    <p class="byline">Platform Engineering · 17 December 2026 · 3 min read</p>
  </header>
  <article class="doc" data-template="brief">
    <h2>Key figures</h2>
    <p>Edge caching eliminates cold wakes for public briefs while preserving instant republication.<span class="sn"><small>Measured across 20 runs on Cloudflare Workers + R2.</small></span></p>
    <dl class="figures">
      <div><dt>Edge TTFB</dt><dd>14 ms</dd><dd><b>p50</b> cached</dd></div>
      <div><dt>Cold DO wake</dt><dd>0</dd><dd><b>Public</b> hits</dd></div>
      <div><dt>Lint errors</dt><dd>0</dd><dd><b>Strict</b> gate</dd></div>
    </dl>
    <h2>Decision requested</h2>
    <p>Approve rollout to all workspaces. <span class="status">Ready</span></p>
    <table class="kv">
      <tbody>
        <tr><th scope="row">Owner</th><td>Artifacts Platform</td></tr>
        <tr><th scope="row">Host</th><td>a-&lt;slug&gt;.kiko.works</td></tr>
        <tr><th scope="row">Rollback</th><td>Instant version pin restore</td></tr>
      </tbody>
    </table>
    <p class="note">Document Mode uses semantic HTML only — zero React, zero custom CSS.</p>
  </article>
  <aside class="summary">
    <h2>Summary</h2>
    <ul>
      <li>Three official templates: brief, essay, post.</li>
      <li>Built-in syntax highlighting, sidenotes, and SVG chart classes.</li>
      <li>Validated strictly with Document.lint before publish.</li>
    </ul>
  </aside>
</div>
</body>
</html>`,
  },
  essay: {
    label: "Long-form Essay",
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Liquid Software on the Edge</title>
  <link rel="stylesheet" href="/slate-runtime/v2/document/document.css">
  <script defer src="/slate-runtime/v2/document/script.js"></script>
</head>
<body>
<article class="doc" data-template="essay">
  <header>
    <h1>Liquid Software on the Edge</h1>
    <p class="dek">Why moving auth, storage, design system, and MCP into the runtime turns agent output into durable internal tools.</p>
    <p class="byline">Design Systems · 17 December 2026</p>
  </header>
  <h2>The solid shell</h2>
  <p>When every app inherits a shared design system, isolated SQLite storage, and a clean URL, authors focus exclusively on domain logic.<span class="sn"><small>TDS Document Mode automatically positions sidenotes in the right margin on desktop and inline on mobile.</small></span></p>
  <blockquote><p>Move auth, storage, UI, and agent access into the runtime so the app itself stays small and disposable.</p></blockquote>
  <h2>Implementation sketch</h2>
  <pre><code class="language-ts">const r = env.router();
r.get("/api/items", async () =&gt; env.sql\`SELECT * FROM items ORDER BY id DESC\`);
export default { fetch: (req, env, user) =&gt; r.handle(req, env, user) };</code></pre>
</article>
</body>
</html>`,
  },
  post: {
    label: "Update Post",
    html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Changelog: Direct Artifact Origins</title>
  <link rel="stylesheet" href="/slate-runtime/v2/document/document.css">
  <script defer src="/slate-runtime/v2/document/script.js"></script>
</head>
<body>
<article class="doc" data-template="post">
  <header>
    <h1>Direct Artifact Origins Are Live</h1>
    <p class="dek">Published artifacts now open full-screen on a-&lt;slug&gt;.kiko.works with automatic D1 sync.</p>
    <p class="byline">Release 0.3.24 · 17 December 2026</p>
  </header>
  <h2>Timeline</h2>
  <ol class="chronology">
    <li><span class="phase">Phase 1</span> — Isolated TDS runtime and 26 lazy packs.</li>
    <li><span class="phase">Phase 2</span> — Per-app TockActorDO SQLite, WebSockets, SSE, webhooks, and cron.</li>
    <li><span class="phase">Phase 3</span> — Standalone artifacts.kiko.works workbench.</li>
  </ol>
</article>
</body>
</html>`,
  },
};

interface LintDiag {
  readonly rule?: string;
  readonly message?: string;
}

export function DocumentSection() {
  const [template, setTemplate] = useState<TemplateKey>("brief");
  const [viewport, setViewport] = useState<ViewportKey>("desktop");
  const [diagnostics, setDiagnostics] = useState<readonly LintDiag[] | null>(null);

  const active = TEMPLATES[template];

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const mod = (await import("@kiko/slate-runtime/document-lint")) as {
          lint: (html: string, opts?: { page?: boolean }) => readonly LintDiag[];
        };
        const result = mod.lint(active.html, { page: true });
        if (!cancelled) setDiagnostics(result);
      } catch {
        if (!cancelled) setDiagnostics([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active.html]);

  return (
    <Stack gap="24">
      <SectionIntro
        title="Document Mode"
        badge="essay · brief · post + Document.lint"
        description="Zero-React, zero-custom-CSS semantic HTML reports styled by /slate-runtime/v2/document/document.css and enhanced by script.js."
      />

      <Inline align="center" justify="between" gap="12" wrap>
        <ChoiceGroup.Root
          aria-label="Document template"
          value={template}
          onValueChange={(v) => {
            if (v === "brief" || v === "essay" || v === "post") setTemplate(v);
          }}
        >
          <ChoiceGroup.Item value="brief">Brief</ChoiceGroup.Item>
          <ChoiceGroup.Item value="essay">Essay</ChoiceGroup.Item>
          <ChoiceGroup.Item value="post">Post</ChoiceGroup.Item>
        </ChoiceGroup.Root>

        <Inline gap="12" align="center" wrap>
          <ChoiceGroup.Root
            aria-label="Preview width"
            value={viewport}
            onValueChange={(v) => {
              if (v === "desktop" || v === "mobile") setViewport(v);
            }}
          >
            <ChoiceGroup.Item value="desktop">Desktop</ChoiceGroup.Item>
            <ChoiceGroup.Item value="mobile">Mobile (390px)</ChoiceGroup.Item>
          </ChoiceGroup.Root>

          <StatusChip
            intent={diagnostics && diagnostics.length === 0 ? "positive" : "warning"}
            size="small"
          >
            {diagnostics === null
              ? "Linting..."
              : `Document.lint: ${diagnostics.length} issues`}
          </StatusChip>
        </Inline>
      </Inline>

      <DemoCard
        title={`Live Preview: ${active.label}`}
        tag={`data-template="${template}"`}
      >
        <div
          style={{
            width: viewport === "mobile" ? 390 : "100%",
            marginInline: "auto",
            border: "1px solid var(--z-tds_2f_web-color-line-secondary)",
            borderRadius: 8,
            overflow: "hidden",
            background: "#ffffff",
          }}
        >
          <iframe
            title={`Document preview (${template})`}
            srcDoc={active.html}
            style={{ width: "100%", height: 640, border: 0, display: "block" }}
          />
        </div>
      </DemoCard>

      <Surface size="medium">
        <Stack gap="12">
          <Inline align="center" justify="between">
            <Surface.Title>Document Mode Rules</Surface.Title>
            <Badge size="small" variant="outlined">
              Enforced at save time
            </Badge>
          </Inline>
          <ListGroup variant="boxed">
            <ListGroup.Row>
              <ListGroup.Label>Headings</ListGroup.Label>
              h1 (title), h2 (sections), h3 (subsections) only — no h4–h6
            </ListGroup.Row>
            <ListGroup.Row>
              <ListGroup.Label>Semantic blocks</ListGroup.Label>
              dl.figures, table.kv, figure.chart, ol.chronology, ol.axis, p.note, span.sn, span.status
            </ListGroup.Row>
            <ListGroup.Row>
              <ListGroup.Label>No UI chrome</ListGroup.Label>
              No tabs, cards, disclosures, badges, or external stylesheets/scripts
            </ListGroup.Row>
          </ListGroup>
        </Stack>
      </Surface>
    </Stack>
  );
}
