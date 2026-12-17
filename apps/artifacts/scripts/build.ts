import { base, sdk } from "../src/registry";
import { zyzz } from "zyzz/esbuild";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { SLATE_LAZY_PACKS } from "@kiko/slate-runtime/lazy-packs";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(APP_ROOT, "../..");
const RUNTIME_SRC = resolve(REPO_ROOT, "apps/web/public/slate-runtime/v2");
const DIST = resolve(APP_ROOT, "dist");
const VENDOR = resolve(REPO_ROOT, "packages/slate-runtime/vendor");
const ASSETS_DIR = join(DIST, "assets");

/** Official `@tempoxyz/ds/dist/zyzz.js` pre-paint color-scheme initializer. */
const ZYZZ_INIT_SCRIPT =
  '(()=>{try{const value=JSON.parse(localStorage.getItem("zyzz")||"null");if(!value||typeof value!=="object"||Array.isArray(value))return;const root=document.documentElement;const catalog=new Map([]);if(Object.hasOwn(value,"set")&&typeof value.set==="string"&&catalog.has(value.set)){root.classList.remove(...catalog.values());root.classList.add(catalog.get(value.set))}const schemes=new Map([["dark","z_scheme-dark"],["light","z_scheme-light"],["light dark","z_scheme-light-dark"]]);if(Object.hasOwn(value,"colorScheme")){if(value.colorScheme===null){root.classList.remove(...schemes.values());root.style.removeProperty("color-scheme")}else if(schemes.has(value.colorScheme)){root.classList.remove(...schemes.values());root.classList.add(schemes.get(value.colorScheme));root.style.colorScheme=value.colorScheme}}}catch{}})();';

function buildImportMap(): Record<string, string> {
  const imports: Record<string, string> = {
    react: "/slate-runtime/v2/react.js",
    "react-dom/client": "/slate-runtime/v2/react-dom-client.js",
    "react-dom": "/slate-runtime/v2/react-dom-client.js",
    "react/jsx-runtime": "/slate-runtime/v2/react-jsx-runtime.js",
    "react/jsx-dev-runtime": "/slate-runtime/v2/react-jsx-runtime.js",
    "@tempoxyz/ds": "/slate-runtime/v2/tds.js",
    "@tempoxyz/ds/admin": "/slate-runtime/v2/tds-admin.js",
    "@tempoxyz/ds/icons": "/slate-runtime/v2/tds-icons.js",
    "@bklitui/ui/charts": "/slate-runtime/v2/studio-bklit.js",
    sucrase: "/assets/sucrase.js",
    "@kiko/slate-runtime/document-lint": "/assets/document-lint.js",
  };
  for (const pack of SLATE_LAZY_PACKS) {
    imports[pack.specifier] = `/slate-runtime/v2/${pack.file}`;
  }
  return imports;
}

const EXTERNAL_IMPORTS = Object.keys(buildImportMap());

async function main() {
  if (!existsSync(RUNTIME_SRC)) {
    throw new Error(`Missing Slate runtime at ${RUNTIME_SRC}. Run bun run slate:build first.`);
  }

  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(ASSETS_DIR, { recursive: true });

  cpSync(join(APP_ROOT, "examples"), join(DIST, "examples"), { recursive: true });

  // 1. Copy the exact Slate v2 runtime assets so artifacts.kiko.works runs the identical runtime.
  cpSync(RUNTIME_SRC, join(DIST, "slate-runtime/v2"), { recursive: true });

  cpSync(
    join(APP_ROOT, "node_modules/esbuild-wasm/esbuild.wasm"),
    join(ASSETS_DIR, "esbuild.wasm"),
  );
  const runtime = join(DIST, "slate-runtime/v2");
  cpSync(
    import.meta.resolveSync("@ui-sdk/core/layer.css").replace("file://", ""),
    join(runtime, "studio-layer.css"),
  );
  const entries: Record<string, string> = {
    headless: Object.keys(base)
      .map(
        (name) =>
          `export { ${name} } from "@base-ui/react/${name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}"`,
      )
      .join(";"),
    bklit: `export * from "${VENDOR}/bklit.js"`,
    amicro: `export * from "${VENDOR}/amicro.js"`,
    vaul: 'export { Drawer } from "vaul"',
    sonner: 'export { Toaster, toast } from "sonner"',
    behaviors: 'export * from "./src/behaviors"',
  };
  for (const file of ["bklit.css", "charts-theme.css", "amicro.css", "NOTICE"])
    cpSync(join(VENDOR, file), join(runtime, file));
  // Shared chunks keep contexts and overlay state consistent across SDK parts.
  await build({
    entryPoints: Object.fromEntries(
      Object.keys(sdk).map((id) => [
        "studio-sdk-" + id,
        import.meta.resolveSync("@ui-sdk/react/" + id).replace("file://", ""),
      ]),
    ),
    outdir: runtime,
    chunkNames: "sdk/[name]-[hash]",
    splitting: true,
    bundle: true,
    platform: "browser",
    format: "esm",
    minify: true,
    external: ["react", "react-dom"],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  for (const [name, contents] of Object.entries(entries)) {
    await build({
      stdin: { contents, resolveDir: APP_ROOT },
      outfile: join(runtime, "studio-" + name + ".js"),
      bundle: true,
      banner: {
        js: 'import * as sharedReact from "react"; const require=(id)=>{if(id==="react")return sharedReact;throw Error("Unsupported dependency: "+id)};',
      },
      platform: "browser",
      format: "esm",
      minify: true,
      external: ["react", "react-dom"],
      define: { "process.env.NODE_ENV": '"production"' },
    });
  }
  // 2. Bundle the workbench app, keeping all Slate runtime packages external (resolved via import map).
  await build({
    absWorkingDir: APP_ROOT,
    entryPoints: [join(APP_ROOT, "src/main.tsx")],
    plugins: [zyzz({ root: APP_ROOT })],
    outdir: ASSETS_DIR,
    entryNames: "app",
    write: true,
    bundle: true,
    format: "esm",
    minify: true,
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    jsxImportSource: "react",
    define: { "process.env.NODE_ENV": '"production"' },
    external: EXTERNAL_IMPORTS,
    logLevel: "warning",
  });

  // 3. Lazy Playground compiler (Sucrase) and Document Mode linter bundles.
  await Promise.all([
    build({
      absWorkingDir: APP_ROOT,
      stdin: {
        contents: 'export { transform } from "sucrase";',
        resolveDir: APP_ROOT,
        sourcefile: "sucrase-entry.ts",
        loader: "ts",
      },
      outfile: join(ASSETS_DIR, "sucrase.js"),
      bundle: true,
      format: "esm",
      minify: true,
      platform: "browser",
      target: ["es2022"],
      logLevel: "warning",
    }),
    build({
      absWorkingDir: APP_ROOT,
      stdin: {
        contents:
          'export { lint, classes, svgClasses, templates } from "@kiko/slate-runtime/document-lint";',
        resolveDir: APP_ROOT,
        sourcefile: "doc-lint-entry.ts",
        loader: "ts",
      },
      outfile: join(ASSETS_DIR, "document-lint.js"),
      bundle: true,
      format: "esm",
      minify: true,
      platform: "browser",
      target: ["es2022"],
      logLevel: "warning",
    }),
  ]);

  cpSync(join(APP_ROOT, "src/lab.css"), join(ASSETS_DIR, "lab.css"));
  const appHash = createHash("sha256")
    .update(readFileSync(join(ASSETS_DIR, "app.js")))
    .update(readFileSync(join(ASSETS_DIR, "lab.css")))
    .update(readFileSync(join(ASSETS_DIR, "zyzz.css")))
    .digest("hex")
    .slice(0, 10);

  const importMap = JSON.stringify({ imports: buildImportMap() });
  const html = `<!doctype html>
<html lang="en">
  <head>
    <script>${ZYZZ_INIT_SCRIPT}</script>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <meta name="theme-color" content="#ffffff">
    <title>Kiko — Artifact Design Lab</title>
    <link rel="stylesheet" href="/slate-runtime/v2/tds.css">
    <link rel="stylesheet" href="/slate-runtime/v2/charts-theme.css">
    <link rel="stylesheet" href="/assets/zyzz.css?v=${appHash}">
    <link rel="stylesheet" href="/assets/lab.css?v=${appHash}">
    <style>body{margin:0}</style>
    <script type="importmap">${importMap}</script>
  </head>
  <body class="z-theme-tds_2f_web-theme z-theme-tds_2f_web_2f_variables-variables">
    <div id="root"></div>
    <script type="module" src="/assets/app.js?v=${appHash}"></script>
  </body>
</html>
`;
  writeFileSync(join(DIST, "index.html"), html);
  console.log(`Built apps/artifacts/dist (app.js hash ${appHash})`);
}

await main();
