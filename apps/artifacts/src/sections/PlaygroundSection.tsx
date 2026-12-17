import { libraries } from "../libraries";
import { sdk } from "../registry";
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  ChoiceGroup,
  Grid,
  Inline,
  Stack,
  StatusChip,
  Surface,
  Textarea,
  style,
} from "@tempoxyz/ds";
import { SLATE_LAZY_PACKS } from "@kiko/slate-runtime/lazy-packs";
import { SectionIntro } from "../components/DemoBlock";

type SurfaceMode = "product" | "document";
type ViewportMode = "desktop" | "tablet" | "mobile";
type SchemeMode = "light" | "dark";

const editorStyle = style({
  fontFamily: "mono",
  typography: "mono.m1",
});

const PRODUCT_PRESETS: Readonly<Record<string, { readonly label: string; readonly code: string }>> =
  {
    dashboard: {
      label: "Editorial Dashboard",
      code: `import { useState } from "react";
import {
  Badge, Button, Container, Grid, Inline, Inset,
  Progress, Separator, Stack, StatusChip, Surface, TextInput, style
} from "@tempoxyz/ds";

import { BarChart, Bar, BarXAxis, Grid as ChartGrid } from "@bklitui/ui/charts";
const heading = style({ typography: "heading.h1", color: "content.primary", margin: "0" });

const METRICS = [
  { day: "Mon", runs: 18, cached: 14 },
  { day: "Tue", runs: 26, cached: 22 },
  { day: "Wed", runs: 31, cached: 27 },
  { day: "Thu", runs: 24, cached: 20 },
  { day: "Fri", runs: 42, cached: 38 },
];

export default function App() {
  const [tasks, setTasks] = useState([
    { id: 1, title: "Verify Container wide layout", done: true },
    { id: 2, title: "Test mobile 390px reflow", done: false },
    { id: 3, title: "Inspect Light / Dark tokens", done: false },
  ]);
  const [draft, setDraft] = useState("");
  const doneCount = tasks.filter((t) => t.done).length;
  const pct = tasks.length ? Math.round((doneCount / tasks.length) * 100) : 0;

  const add = () => {
    const title = draft.trim();
    if (!title) return;
    setTasks((prev) => [{ id: Date.now(), title, done: false }, ...prev]);
    setDraft("");
  };

  return (
    <Container render={<main />} size="wide">
      <Inset block="24">
        <Stack gap="24">
          <Inline render={<header />} align="center" justify="between" gap="16" wrap>
            <Stack gap="4">
              <Inline align="center" gap="8">
                <h1 {...heading()}>Daily Momentum</h1>
                <StatusChip intent="positive" size="small">Live</StatusChip>
              </Inline>
              <span>Pure @tempoxyz/ds primitives — zero custom page wrapper CSS.</span>
            </Stack>
            <Badge variant="outlined">{doneCount}/{tasks.length} complete</Badge>
          </Inline>
          <Separator />
          <Grid fit="large" gap="24">
            <Stack gap="16">
              <Progress.Root value={pct}>
                <Progress.Label>Sprint progress</Progress.Label>
                <Progress.Value />
                <Progress.Track><Progress.Indicator /></Progress.Track>
              </Progress.Root>
              <Inline gap="8">
                <div style={{ flex: 1 }}>
                  <TextInput.Group>
                    <TextInput.Control
                      aria-label="New task"
                      placeholder="Add a task..."
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && add()}
                    />
                  </TextInput.Group>
                </div>
                <Button onClick={add}>Add</Button>
              </Inline>
              <Stack gap="8">
                {tasks.map((task) => (
                  <Surface key={task.id} size="small">
                    <Inline align="center" justify="between" gap="12">
                      <span style={{ textDecoration: task.done ? "line-through" : undefined }}>
                        {task.title}
                      </span>
                      <Button
                        size="small"
                        variant={task.done ? "tertiary" : "secondary"}
                        onClick={() =>
                          setTasks((prev) =>
                            prev.map((t) => (t.id === task.id ? { ...t, done: !t.done } : t))
                          )
                        }
                      >
                        {task.done ? "Undo" : "Done"}
                      </Button>
                    </Inline>
                  </Surface>
                ))}
              </Stack>
            </Stack>
            <Surface size="medium">
              <Stack gap="12">
                <Surface.Title>Weekly throughput</Surface.Title>
                <BarChart data={METRICS} xDataKey="day">
                  <ChartGrid/><Bar dataKey="runs" fill="#e55330"/><Bar dataKey="cached" fill="#7765d3"/><BarXAxis/>
                </BarChart>
              </Stack>
            </Surface>
          </Grid>
        </Stack>
      </Inset>
    </Container>
  );
}
`,
    },
    minimal: {
      label: "Minimal Starter",
      code: `import { useState } from "react";
import { Button, Container, Inline, Inset, Separator, Stack } from "@tempoxyz/ds";

export default function App() {
  const [count, setCount] = useState(0);
  return (
    <Container render={<main />} size="wide">
      <Inset block="24">
        <Stack gap="24">
          <Inline align="center" justify="between">
            <h1 style={{ margin: 0 }}>Minimal TDS Starter</h1>
            <Button onClick={() => setCount((c) => c + 1)}>Clicked {count}</Button>
          </Inline>
          <Separator />
          <p>Edit this file and hit Run to preview live against /slate-runtime/v2.</p>
        </Stack>
      </Inset>
    </Container>
  );
}
`,
    },
  };

const DOCUMENT_PRESET = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Playground Brief</title>
  <link rel="stylesheet" href="/slate-runtime/v2/document/document.css">
  <script defer src="/slate-runtime/v2/document/script.js"></script>
</head>
<body>
<div class="brief">
  <header>
    <h1>Live Document Playground</h1>
    <p class="dek">Edit semantic HTML on the left to test TDS Document Mode and Document.lint in real time.</p>
    <p class="byline">Playground · 17 December 2026</p>
  </header>
  <article class="doc" data-template="brief">
    <h2>Key metrics</h2>
    <dl class="figures">
      <div><dt>Runtime</dt><dd>v2</dd><dd><b>TDS</b> Document</dd></div>
      <div><dt>Dependencies</dt><dd>0</dd><dd><b>Pure</b> HTML</dd></div>
    </dl>
    <h2>Status</h2>
    <p>Ready for inspection. <span class="status">Verified</span></p>
  </article>
  <aside class="summary">
    <h2>Summary</h2>
    <ul>
      <li>Live Document.lint feedback on every run.</li>
      <li>Zero external links required.</li>
    </ul>
  </aside>
</div>
</body>
</html>`;

export function buildPlaygroundImportMap(origin: string): Record<string, string> {
  const imports: Record<string, string> = {
    "@kiko/ui": `${origin}/slate-runtime/v2/tds.js`,
    "@kiko/ui/headless": `${origin}/slate-runtime/v2/studio-headless.js`,
    "@kiko/behaviors": `${origin}/slate-runtime/v2/studio-behaviors.js`,
    ...Object.fromEntries(
      Object.keys(sdk).map((id) => [
        "@ui-sdk/react/" + id,
        `${origin}/slate-runtime/v2/studio-sdk-${id}.js?v=beta25-split1`,
      ]),
    ),
    react: `${origin}/slate-runtime/v2/react.js`,
    "react-dom/client": `${origin}/slate-runtime/v2/react-dom-client.js`,
    "react-dom": `${origin}/slate-runtime/v2/react-dom-client.js`,
    "react/jsx-runtime": `${origin}/slate-runtime/v2/react-jsx-runtime.js`,
    "react/jsx-dev-runtime": `${origin}/slate-runtime/v2/react-jsx-runtime.js`,
    "@tempoxyz/ds": `${origin}/slate-runtime/v2/tds.js`,
    "@tempoxyz/ds/admin": `${origin}/slate-runtime/v2/tds-admin.js`,
    "@tempoxyz/ds/icons": `${origin}/slate-runtime/v2/tds-icons.js`,
    ...Object.fromEntries(
      Object.entries(libraries).map(([id, file]) => [
        id,
        `${origin}/slate-runtime/v2/studio-${file}.js`,
      ]),
    ),
    recharts: `${origin}/slate-runtime/v2/recharts.js`,
  };
  for (const pack of SLATE_LAZY_PACKS) {
    imports[pack.specifier] = `${origin}/slate-runtime/v2/${pack.file}`;
  }
  return imports;
}

function buildProductPreviewDoc(compiledJs: string, scheme: SchemeMode): string {
  const origin = window.location.origin;
  const importMap = JSON.stringify({ imports: buildPlaygroundImportMap(origin) })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const encodedSource = JSON.stringify(compiledJs)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  const themeColor = scheme === "dark" ? "#141414" : "#ffffff";
  return `<!doctype html>
<html lang="en" style="color-scheme: ${scheme}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="${scheme}">
  <meta name="theme-color" content="${themeColor}">
  <link rel="stylesheet" href="${origin}/slate-runtime/v2/tds.css">
  <link rel="stylesheet" href="${origin}/slate-runtime/v2/charts-theme.css">
  <link rel="stylesheet" href="${origin}/slate-runtime/v2/bklit.css">
  <style>body{margin:0}</style>
  <script type="importmap">${importMap}</script>
</head>
<body class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables">
  <div id="root"></div>
  <script type="module">
    import * as React from "react";
    import { createRoot } from "react-dom/client";
    const sendError = (msg) => window.parent.postMessage({ type: "playground:error", message: String(msg) }, "*");
    window.addEventListener("error", (e) => sendError(e.message || "Runtime error"));
    window.addEventListener("unhandledrejection", (e) => sendError(e.reason?.message || String(e.reason)));
    class Boundary extends React.Component {
      constructor(p) { super(p); this.state = { error: null }; }
      static getDerivedStateFromError(error) { return { error }; }
      componentDidCatch(error) { sendError(error?.message || String(error)); }
      render() {
        if (this.state.error) {
          return React.createElement("div", { role: "alert" },
            React.createElement("h2", null, "Render error"),
            React.createElement("pre", null, String(this.state.error?.message || this.state.error))
          );
        }
        return this.props.children;
      }
    }
    const blob = new Blob([${encodedSource}], { type: "text/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    import(blobUrl).then((mod) => {
      const rootEl = document.getElementById("root");
      if (!rootEl) return;
      const mounted = rootEl.childElementCount > 0 || Object.keys(rootEl).some((k) => k.startsWith("__reactContainer$"));
      if (!mounted && typeof mod?.default === "function") {
        createRoot(rootEl).render(React.createElement(Boundary, null, React.createElement(mod.default)));
      }
      window.parent.postMessage({ type: "playground:ready" }, "*");
    }).catch((err) => sendError(err?.message || String(err)))
      .finally(() => URL.revokeObjectURL(blobUrl));
  </script>
</body>
</html>`;
}

export function PlaygroundSection() {
  const [mode, setMode] = useState<SurfaceMode>("product");
  const [viewport, setViewport] = useState<ViewportMode>("desktop");
  const [scheme, setScheme] = useState<SchemeMode>("light");
  const [productCode, setProductCode] = useState(PRODUCT_PRESETS.dashboard!.code);
  const [documentCode, setDocumentCode] = useState(DOCUMENT_PRESET);
  const [srcDoc, setSrcDoc] = useState("");
  const [status, setStatus] = useState<"idle" | "ready" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lintCount, setLintCount] = useState<number | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; message?: string } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "playground:error") {
        setStatus("error");
        setErrorMsg(data.message ?? "Runtime error");
      } else if (data.type === "playground:ready") {
        setStatus("ready");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const compileAndRun = useCallback(async () => {
    setErrorMsg(null);
    if (mode === "document") {
      try {
        const mod = (await import("@kiko/slate-runtime/document-lint")) as {
          lint: (
            html: string,
            opts?: { page?: boolean },
          ) => readonly { rule?: string; message?: string }[];
        };
        const diags = mod.lint(documentCode, { page: true });
        setLintCount(diags.length);
        if (diags.length > 0) {
          setErrorMsg(diags.map((d) => `${d.rule ?? "lint"}: ${d.message ?? ""}`).join("\n"));
        }
      } catch {
        setLintCount(null);
      }
      setSrcDoc(documentCode);
      setStatus("ready");
      return;
    }

    setLintCount(null);
    try {
      const sucrase = await import("sucrase");
      const out = sucrase.transform(productCode, {
        transforms: ["typescript", "jsx"],
        jsxRuntime: "automatic",
        production: true,
      });
      setSrcDoc(buildProductPreviewDoc(out.code, scheme));
    } catch (err) {
      setStatus("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [documentCode, mode, productCode, scheme]);

  useEffect(() => {
    void compileAndRun();
  }, [compileAndRun]);

  const frameWidth = viewport === "mobile" ? 390 : viewport === "tablet" ? 768 : "100%";

  return (
    <Stack gap="24">
      <SectionIntro
        title="Live Playground"
        badge="In-browser Sucrase + Document.lint"
        description="Edit Product Mode TSX or Document Mode HTML and render live against /slate-runtime/v2/* — zero Kiko/Tock backend involved."
      />

      <Inline align="center" justify="between" gap="12" wrap>
        <Inline gap="8" align="center" wrap>
          <ChoiceGroup.Root
            aria-label="Surface mode"
            value={mode}
            onValueChange={(v) => {
              if (v === "product" || v === "document") setMode(v);
            }}
          >
            <ChoiceGroup.Item value="product">Product (app.tsx)</ChoiceGroup.Item>
            <ChoiceGroup.Item value="document">Document (index.html)</ChoiceGroup.Item>
          </ChoiceGroup.Root>

          {mode === "product" ? (
            <Inline gap="8">
              <Button
                size="small"
                variant="secondary"
                onClick={() => setProductCode(PRODUCT_PRESETS.dashboard!.code)}
              >
                Dashboard preset
              </Button>
              <Button
                size="small"
                variant="secondary"
                onClick={() => setProductCode(PRODUCT_PRESETS.minimal!.code)}
              >
                Minimal preset
              </Button>
            </Inline>
          ) : null}
        </Inline>

        <Inline gap="8" align="center" wrap>
          <ChoiceGroup.Root
            aria-label="Viewport size"
            value={viewport}
            onValueChange={(v) => {
              if (v === "desktop" || v === "tablet" || v === "mobile") setViewport(v);
            }}
          >
            <ChoiceGroup.Item value="desktop">Desktop</ChoiceGroup.Item>
            <ChoiceGroup.Item value="tablet">768px</ChoiceGroup.Item>
            <ChoiceGroup.Item value="mobile">390px</ChoiceGroup.Item>
          </ChoiceGroup.Root>

          {mode === "product" ? (
            <ChoiceGroup.Root
              aria-label="Preview color scheme"
              value={scheme}
              onValueChange={(v) => {
                if (v === "light" || v === "dark") setScheme(v);
              }}
            >
              <ChoiceGroup.Item value="light">Light</ChoiceGroup.Item>
              <ChoiceGroup.Item value="dark">Dark</ChoiceGroup.Item>
            </ChoiceGroup.Root>
          ) : null}

          <Button size="small" onClick={() => void compileAndRun()}>
            Run
          </Button>
        </Inline>
      </Inline>

      {errorMsg ? (
        <Alert intent="negative">
          <Alert.Icon />
          <Alert.Content>
            <Alert.Title>
              {mode === "document" ? "Document.lint diagnostics" : "Compile / Runtime error"}
            </Alert.Title>
            <pre style={{ margin: 0, whiteSpace: "pre-wrap" }}>{errorMsg}</pre>
          </Alert.Content>
        </Alert>
      ) : null}

      <Grid fit="large" gap="16">
        <Surface size="small">
          <Stack gap="8">
            <Inline justify="between" align="center">
              <Surface.Title>{mode === "product" ? "app.tsx" : "index.html"}</Surface.Title>
              <Badge size="small" variant="outlined">
                {mode === "product" ? "Sucrase TSX" : "Semantic HTML"}
              </Badge>
            </Inline>
            <Textarea
              aria-label="Playground source editor"
              rows={24}
              value={mode === "product" ? productCode : documentCode}
              onChange={(e) =>
                mode === "product"
                  ? setProductCode(e.target.value)
                  : setDocumentCode(e.target.value)
              }
              {...editorStyle()}
            />
          </Stack>
        </Surface>

        <Surface size="small">
          <Stack gap="8">
            <Inline justify="between" align="center">
              <Surface.Title>Live Output</Surface.Title>
              <StatusChip intent={status === "error" ? "negative" : "positive"} size="small">
                {mode === "document" && lintCount !== null
                  ? `Lint: ${lintCount} issues`
                  : status === "error"
                    ? "Error"
                    : "Rendered"}
              </StatusChip>
            </Inline>
            <div
              style={{
                width: frameWidth,
                marginInline: "auto",
                border: "1px solid var(--z-tds_2f_web-color-line-secondary)",
                borderRadius: 8,
                overflow: "hidden",
              }}
            >
              <iframe
                title="Playground live preview"
                sandbox="allow-scripts"
                srcDoc={srcDoc}
                style={{ width: "100%", height: 560, border: 0, display: "block" }}
              />
            </div>
          </Stack>
        </Surface>
      </Grid>
    </Stack>
  );
}
