import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build, type Plugin } from "esbuild";
import { zyzz } from "zyzz/esbuild";
import { TDS_EXCLUDED_EXPORTS } from "../src/excluded";
import { SLATE_LAZY_PACKS } from "../src/lazy-packs";
import { SLATE_PROBE_FILENAME } from "../src/probe";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");
const OUT_DIR = resolve(REPO_ROOT, "apps/web/public/slate-runtime/v2");
const TEMP_ENTRIES = resolve(PACKAGE_ROOT, "scripts/.build-entries");
const MANIFEST_PATH = resolve(PACKAGE_ROOT, "src/generated-manifest.json");

const DS_ENTRY = fileURLToPath(import.meta.resolve("@tempoxyz/ds"));
const DS_ROOT = dirname(dirname(dirname(DS_ENTRY)));
const DS_DIST = join(DS_ROOT, "dist");
const DS_PACKAGE = JSON.parse(readFileSync(join(DS_ROOT, "package.json"), "utf8")) as {
  version: string;
};
const DS_VERSION = DS_PACKAGE.version;

const EXCLUDED = new Set(TDS_EXCLUDED_EXPORTS);
const RUNTIME_UTILITY_EXPORTS = new Set(["style", "variants", "vars", "variables"]);

const HEADLESS_EXPORTS: Readonly<Record<string, string>> = {
  Button: "button",
  Input: "input",
  Dialog: "dialog",
  Drawer: "drawer",
  Menu: "menu",
  Popover: "popover",
  Tooltip: "tooltip",
  Select: "select",
  Combobox: "combobox",
  Switch: "switch",
  Checkbox: "checkbox",
  Slider: "slider",
  NumberField: "number-field",
  Tabs: "tabs",
  Accordion: "accordion",
  Progress: "progress",
  Toggle: "toggle",
  RadioGroup: "radio-group",
  Radio: "radio",
};
const STUDIO_VENDOR_DIR = resolve(PACKAGE_ROOT, "vendor");
const UI_SDK_ROOT = join(PACKAGE_ROOT, "node_modules/@ui-sdk/react");
const STUDIO_CSS_FILES = ["bklit.css", "charts-theme.css", "amicro.css", "NOTICE"] as const;

function readExportNames(entry: string): string[] {
  const source = readFileSync(entry, "utf8");
  const names = new Set<string>();
  for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const specifier of match[1]!.split(",")) {
      const trimmed = specifier.trim();
      if (!trimmed) continue;
      const exported = trimmed
        .split(/\s+as\s+/)
        .pop()!
        .trim();
      if (exported) names.add(exported);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function buildManifest() {
  const rawWeb = readExportNames(join(DS_DIST, "web/index.js"));
  const admin = readExportNames(join(DS_DIST, "web/admin/index.js"));
  const icons = readExportNames(join(DS_DIST, "web/icons/index.js"));
  const web = [
    ...new Set([
      ...rawWeb.filter((name) => !EXCLUDED.has(name) && !RUNTIME_UTILITY_EXPORTS.has(name)),
      "style",
    ]),
  ].sort((a, b) => a.localeCompare(b));
  return {
    version: DS_VERSION,
    web,
    admin,
    icons: icons.filter((name) => !EXCLUDED.has(name)),
  };
}

function copyDirectory(source: string, target: string, filter?: (name: string) => boolean): void {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (filter && !filter(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) copyDirectory(from, to, filter);
    else writeFileSync(to, readFileSync(from));
  }
}

function fontHashMap(fontsDir: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const name of readdirSync(fontsDir)) {
    if (!name.endsWith(".woff2")) continue;
    const file = join(fontsDir, name);
    const real = realpathSync(file);
    const content = readFileSync(file);
    const hash = createHash("sha256")
      .update(real + "\0" + content.toString("base64"))
      .digest("hex")
      .slice(0, 16);
    map.set(hash, name);
  }
  return map;
}

const REACT_SHARED = "__SLATE_REACT_SHARED__";

function reactCjsPlugin(): Plugin {
  return {
    name: "slate-react-cjs",
    setup(api) {
      api.onLoad({ filter: /\.[cm]?js$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        if (!source.includes('require("react")') && !source.includes("require('react')")) {
          return undefined;
        }
        return {
          contents: source.replace(/require\((["'])react\1\)/g, REACT_SHARED),
          loader: "js",
        };
      });
    },
  };
}

function rewriteZyzzFonts(css: string, fonts: Map<string, string>): string {
  return css.replace(/zyzz-assets\/([a-f0-9]{16})\.woff2/g, (_match, hash: string) => {
    const original = fonts.get(hash);
    if (!original) throw new Error(`Zyzz emitted unknown font asset hash ${hash}`);
    return `fonts/${original}`;
  });
}

async function buildZyzzEntry(
  entryName: string,
  tempDir: string,
  moduleSource: string,
): Promise<{ js: string; css: string; sharedCss: string }> {
  const entryFile = join(TEMP_ENTRIES, `${entryName}.ts`);
  const outDir = join(tempDir, entryName);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(entryFile, moduleSource ?? "");
  const result = await build({
    absWorkingDir: PACKAGE_ROOT,
    entryPoints: [entryFile],
    outdir: outDir,
    entryNames: entryName,
    bundle: true,
    format: "esm",
    splitting: false,
    minify: true,
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    jsxImportSource: "react",
    define: { "process.env.NODE_ENV": '"production"' },
    banner: { js: `import * as ${REACT_SHARED} from "react";` },
    external: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
    ],
    logLevel: "warning",
    plugins: [reactCjsPlugin(), zyzz({ root: TEMP_ENTRIES })],
  });
  if (result.errors.length > 0) {
    throw new Error(
      `esbuild failed for ${entryName}: ${result.errors.map((error) => error.text).join("\n")}`,
    );
  }
  const js = readFileSync(join(outDir, `${entryName}.js`), "utf8");
  const cssPath = join(outDir, `${entryName}.css`);
  const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
  const sharedPath = join(outDir, "zyzz.css");
  const sharedCss = existsSync(sharedPath) ? readFileSync(sharedPath, "utf8") : "";
  return { js, css, sharedCss };
}

async function buildSimpleEntry(
  entryFile: string,
  outfile: string,
  options: { external?: readonly string[]; resolveDir?: string; source?: string } = {},
): Promise<void> {
  const needsReactShim = options.external?.includes("react") ?? false;
  const result = await build({
    absWorkingDir: PACKAGE_ROOT,
    ...(options.source !== undefined
      ? {
          stdin: {
            contents: options.source,
            resolveDir: options.resolveDir ?? PACKAGE_ROOT,
            sourcefile: "entry.ts",
            loader: "ts" as const,
          },
        }
      : { entryPoints: [entryFile] }),
    outfile,
    bundle: true,
    format: "esm",
    splitting: false,
    minify: true,
    platform: "browser",
    target: ["es2022"],
    jsx: "automatic",
    jsxImportSource: "react",
    define: { "process.env.NODE_ENV": '"production"' },
    ...(needsReactShim ? { banner: { js: `import * as ${REACT_SHARED} from "react";` } } : {}),
    external: options.external ? [...options.external] : undefined,
    plugins: needsReactShim ? [reactCjsPlugin()] : undefined,
    logLevel: "warning",
  });
  if (result.errors.length > 0) {
    throw new Error(
      `esbuild failed for ${relative(REPO_ROOT, outfile)}: ${result.errors.map((error) => error.text).join("\n")}`,
    );
  }
}

function writeEntryModule(name: string, source: string): string {
  const file = join(TEMP_ENTRIES, name);
  writeFileSync(file, source);
  return file;
}

function exportListSource(moduleName: string, names: readonly string[]): string {
  const lines = [`export {`];
  for (const name of names) lines.push(`  ${name},`);
  lines.push(`} from "${moduleName}";`);
  return lines.join("\n");
}

function runtimeExportNames(specifier: string): string[] {
  const requireFromPackage = createRequire(resolve(PACKAGE_ROOT, "package.json"));
  const loaded = requireFromPackage(specifier) as Record<string, unknown>;
  return Object.keys(loaded)
    .filter(
      (name) =>
        name !== "default" && name !== "__esModule" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name),
    )
    .sort((a, b) => a.localeCompare(b));
}

function listFiles(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function printSizes(): void {
  const rows = listFiles(OUT_DIR).map((file) => {
    const data = readFileSync(file);
    const raw = data.byteLength;
    const gzip = gzipSync(data).byteLength;
    return { file: relative(OUT_DIR, file), raw, gzip };
  });
  let totalRaw = 0;
  let totalGzip = 0;
  for (const row of rows) {
    totalRaw += row.raw;
    totalGzip += row.gzip;
    console.log(
      `  ${row.file.padEnd(40)} raw=${String(row.raw).padStart(9)} B (${(row.raw / 1024).toFixed(2).padStart(8)} KB)  gzip=${String(row.gzip).padStart(8)} B (${(row.gzip / 1024).toFixed(2).padStart(7)} KB)`,
    );
  }
  console.log(`Generated ${rows.length} files in ${relative(REPO_ROOT, OUT_DIR)}`);
  console.log(
    `Total raw=${totalRaw} B (${(totalRaw / 1024).toFixed(2)} KB) gzip=${totalGzip} B (${(totalGzip / 1024).toFixed(2)} KB)`,
  );
}

async function main(): Promise<void> {
  rmSync(TEMP_ENTRIES, { recursive: true, force: true });
  mkdirSync(TEMP_ENTRIES, { recursive: true });
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  const tempBuild = join(TEMP_ENTRIES, "output");
  mkdirSync(tempBuild, { recursive: true });

  const manifest = buildManifest();
  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);

  const serverExportsPath = resolve(REPO_ROOT, "apps/server/src/slate/validator-tds-exports.ts");
  const serverExportsSource = [
    "/** Generated by packages/slate-runtime/scripts/build-runtime.ts — do not edit by hand. */",
    `export const TDS_WEB_EXPORTS: ReadonlySet<string> = new Set(${JSON.stringify(manifest.web)});`,
    `export const TDS_ADMIN_EXPORTS: ReadonlySet<string> = new Set(${JSON.stringify(manifest.admin)});`,
    `export const TDS_ICON_EXPORTS: ReadonlySet<string> = new Set(${JSON.stringify(manifest.icons)});`,
    "export const DEFAULT_TDS_ALLOWED_EXPORTS: Readonly<Record<string, ReadonlySet<string>>> = {",
    '  "@tempoxyz/ds": TDS_WEB_EXPORTS,',
    '  "@tempoxyz/ds/admin": TDS_ADMIN_EXPORTS,',
    '  "@tempoxyz/ds/icons": TDS_ICON_EXPORTS,',
    "};",
    "",
  ].join("\n");
  writeFileSync(serverExportsPath, serverExportsSource);

  copyDirectory(join(DS_DIST, "document"), join(OUT_DIR, "document"), (name) =>
    ["document.css", "script.js", "highlight.js"].includes(name),
  );
  const fonts = fontHashMap(join(DS_DIST, "fonts"));

  const styleShimSource = readFileSync(resolve(PACKAGE_ROOT, "src/style-shim.ts"), "utf8");
  writeFileSync(join(TEMP_ENTRIES, "style-shim.ts"), styleShimSource);

  const tdsEntry = [
    exportListSource(
      "@tempoxyz/ds",
      manifest.web.filter((name) => name !== "style"),
    ),
    'export { style } from "./style-shim.ts";',
  ].join("\n");
  const tds = await buildZyzzEntry("tds", tempBuild, tdsEntry);

  const adminEntry = exportListSource("@tempoxyz/ds/admin", manifest.admin);
  const admin = await buildZyzzEntry("tds-admin", tempBuild, adminEntry);

  const iconsEntry = exportListSource("@tempoxyz/ds/icons", manifest.icons);
  const icons = await buildZyzzEntry("tds-icons", tempBuild, iconsEntry);

  const sharedCss = rewriteZyzzFonts(tds.sharedCss || admin.sharedCss || icons.sharedCss, fonts);
  const combinedCss = `${sharedCss}\n${tds.css}\n${admin.css}\n`.trimStart();
  writeFileSync(join(OUT_DIR, "tds.css"), combinedCss);
  writeFileSync(join(OUT_DIR, "tds.js"), tds.js);
  writeFileSync(join(OUT_DIR, "tds-admin.js"), admin.js);
  writeFileSync(join(OUT_DIR, "tds-icons.js"), icons.js);

  const referencedFonts = new Set<string>();
  for (const cssFile of [join(OUT_DIR, "document", "document.css"), join(OUT_DIR, "tds.css")]) {
    const css = readFileSync(cssFile, "utf8");
    for (const match of css.matchAll(/fonts\/([A-Za-z0-9._-]+\.woff2)/g)) {
      referencedFonts.add(match[1]!);
    }
  }
  for (const font of referencedFonts) {
    if (!existsSync(join(DS_DIST, "fonts", font))) {
      throw new Error(`Stylesheets reference missing font ${font}`);
    }
  }
  copyDirectory(join(DS_DIST, "fonts"), join(OUT_DIR, "fonts"), (name) =>
    referencedFonts.has(name),
  );

  await buildSimpleEntry(
    resolve(PACKAGE_ROOT, "src/style-shim.ts"),
    join(OUT_DIR, "style-shim.js"),
  );

  const reactEntry = writeEntryModule(
    "react.ts",
    `import React from "react";\nexport default React;\n${exportListSource("react", runtimeExportNames("react"))}\n`,
  );
  await buildSimpleEntry(reactEntry, join(OUT_DIR, "react.js"));

  const clientExports = runtimeExportNames("react-dom/client");
  const domExports = runtimeExportNames("react-dom").filter(
    (name) => !clientExports.includes(name),
  );
  const reactDomEntry = writeEntryModule(
    "react-dom-client.ts",
    `import * as ReactDOM from "react-dom";\nimport * as ReactDOMClient from "react-dom/client";\nexport default Object.assign({}, ReactDOM, ReactDOMClient);\n${exportListSource("react-dom", domExports)}\n${exportListSource("react-dom/client", clientExports)}\n`,
  );
  await buildSimpleEntry(reactDomEntry, join(OUT_DIR, "react-dom-client.js"), {
    external: ["react"],
  });

  const jsxRuntimeEntry = writeEntryModule(
    "react-jsx-runtime.ts",
    `import * as JsxRuntime from "react/jsx-runtime";\nexport default JsxRuntime;\n${exportListSource("react/jsx-runtime", runtimeExportNames("react/jsx-runtime"))}\n`,
  );
  await buildSimpleEntry(jsxRuntimeEntry, join(OUT_DIR, "react-jsx-runtime.js"));

  const modernScreenshotEntry = writeEntryModule(
    "modern-screenshot.ts",
    `import * as ModernScreenshot from "modern-screenshot";\nexport default ModernScreenshot;\nexport * from "modern-screenshot";\n`,
  );
  await buildSimpleEntry(modernScreenshotEntry, join(OUT_DIR, "modern-screenshot.js"));

  const probeEntry = resolve(PACKAGE_ROOT, "src/probe.ts");
  await buildSimpleEntry(probeEntry, join(OUT_DIR, SLATE_PROBE_FILENAME));

  await buildSimpleEntry("", join(OUT_DIR, "recharts.js"), {
    resolveDir: DS_ROOT,
    source: `import * as Recharts from "recharts";\nexport default Recharts;\nexport * from "recharts";\n`,
    external: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
    ],
  });

  const lazyPackReactExternals = [
    "react",
    "react-dom",
    "react-dom/client",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
  ];
  const lazyPackReactSpecifiers = new Set([
    "@tanstack/react-virtual",
    "@tanstack/react-table",
    "@tanstack/react-query",
    "@dnd-kit/core",
    "@dnd-kit/sortable",
    "@dnd-kit/utilities",
    "swr",
    "zustand",
    "react-resizable-panels",
    "cmdk",
    "react-hook-form",
  ]);
  const lazyPackPeerExternals: Readonly<Record<string, readonly string[]>> = {
    "@dnd-kit/core": ["@dnd-kit/utilities"],
    "@dnd-kit/sortable": ["@dnd-kit/core", "@dnd-kit/utilities"],
  };
  mkdirSync(join(OUT_DIR, "packs"), { recursive: true });
  for (const pack of SLATE_LAZY_PACKS) {
    const source = pack.defaultExport
      ? `export { default } from "${pack.specifier}";\nexport * from "${pack.specifier}";\n`
      : `export * from "${pack.specifier}";\n`;
    await buildSimpleEntry("", join(OUT_DIR, pack.file), {
      resolveDir: PACKAGE_ROOT,
      source,
      external: [
        ...(lazyPackReactSpecifiers.has(pack.specifier) ? lazyPackReactExternals : []),
        ...(lazyPackPeerExternals[pack.specifier] ?? []),
      ],
    });
  }



  for (const file of STUDIO_CSS_FILES) {
    copyFileSync(join(STUDIO_VENDOR_DIR, file), join(OUT_DIR, file));
  }
  copyFileSync(
    import.meta.resolveSync("@ui-sdk/core/layer.css").replace("file://", ""),
    join(OUT_DIR, "studio-layer.css"),
  );
  const studioReactExternals = [
    "react",
    "react-dom",
    "react-dom/client",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
  ];
  const uiSdkPackage = JSON.parse(readFileSync(join(UI_SDK_ROOT, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  const sdkIds = Object.keys(uiSdkPackage.exports)
    .filter((key) => key.startsWith("./") && key !== "./package.json")
    .map((key) => key.slice(2))
    .sort();
  const headlessSource = Object.entries(HEADLESS_EXPORTS)
    .map(([name, pkg]) => `export { ${name} } from "@base-ui/react/${pkg}";`)
    .join("\n");
  await build({
    entryPoints: Object.fromEntries(
      sdkIds.map((id) => [
        "studio-sdk-" + id,
        import.meta.resolveSync("@ui-sdk/react/" + id).replace("file://", ""),
      ]),
    ),
    outdir: OUT_DIR,
    chunkNames: "sdk/[name]-[hash]",
    splitting: true,
    bundle: true,
    platform: "browser",
    format: "esm",
    minify: true,
    external: studioReactExternals,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const studioEntries: Readonly<Record<string, { source: string; resolveDir?: string }>> = {
    headless: { source: headlessSource },
    bklit: { source: `export * from "${join(STUDIO_VENDOR_DIR, "bklit.js")}";` },
    amicro: { source: `export * from "${join(STUDIO_VENDOR_DIR, "amicro.js")}";` },
    vaul: { source: 'export { Drawer } from "vaul";' },
    sonner: { source: 'export { Toaster, toast } from "sonner";' },
    behaviors: { source: 'export * from "./src/behaviors";' },
  };
  for (const [name, entry] of Object.entries(studioEntries)) {
    await build({
      stdin: { contents: entry.source, resolveDir: entry.resolveDir ?? PACKAGE_ROOT },
      outfile: join(OUT_DIR, "studio-" + name + ".js"),
      bundle: true,
      banner: {
        js: 'import * as sharedReact from "react"; const require=(id)=>{if(id==="react")return sharedReact;throw Error("Unsupported dependency: "+id)};',
      },
      platform: "browser",
      format: "esm",
      minify: true,
      external: studioReactExternals,
      define: { "process.env.NODE_ENV": '"production"' },
    });
  }

  const sdkExports: Record<string, string[]> = {};
  for (const id of sdkIds) {
    const loaded = (await import("@ui-sdk/react/" + id)) as Record<string, unknown>;
    sdkExports[id] = Object.keys(loaded)
      .filter((name) => name !== "default" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name))
      .sort();
  }
  const amicroExports = readExportNames(join(STUDIO_VENDOR_DIR, "amicro.js"));
  const bklitExports = readExportNames(join(STUDIO_VENDOR_DIR, "bklit.js"));
  const behaviorsExports = ["useCountdown", "useDebounce", "useUndoRedo"];
  const headlessExports = Object.keys(HEADLESS_EXPORTS).sort();
  const studioRuntimeExports = {
    "@kiko/ui/headless": headlessExports,
    "@kiko/behaviors": behaviorsExports,
    "@kiko/amicro": amicroExports,
    "@bklitui/ui/charts": bklitExports,
    sonner: ["Toaster", "toast"],
    vaul: ["Drawer"],
  };
  const studioExportsSource = [
    "/** Generated by packages/slate-runtime/scripts/build-runtime.ts — do not edit by hand. */",
    `export const STUDIO_RUNTIME_EXPORTS_JSON = ${JSON.stringify(JSON.stringify(studioRuntimeExports))};`,
    `export const UI_SDK_MODULE_IDS: readonly string[] = ${JSON.stringify(sdkIds)};`,
    `export const UI_SDK_MODULE_EXPORTS_JSON = ${JSON.stringify(JSON.stringify(sdkExports))};`,
    "",
  ].join("\n");
  writeFileSync(
    resolve(REPO_ROOT, "apps/server/src/slate/validator-runtime-exports.ts"),
    studioExportsSource,
  );
  const authoringSource = readFileSync(resolve(PACKAGE_ROOT, "src/slate-authoring.md"), "utf8");
  const authoringTs = [
    "/** Generated from packages/slate-runtime/src/slate-authoring.md by scripts/build-runtime.ts — do not edit by hand. */",
    `export const SLATE_AUTHORING_GUIDE = ${JSON.stringify(authoringSource)};`,
    "",
  ].join("\n");
  writeFileSync(resolve(PACKAGE_ROOT, "src/slate-authoring.generated.ts"), authoringTs);
  writeFileSync(resolve(REPO_ROOT, "apps/server/src/slate/slate-authoring.generated.ts"), authoringTs);
  writeFileSync(
    resolve(PACKAGE_ROOT, "src/studio-sdk-ids.generated.ts"),
    [
      "/** Generated by packages/slate-runtime/scripts/build-runtime.ts — do not edit by hand. */",
      `export const STUDIO_SDK_IDS: readonly string[] = ${JSON.stringify(sdkIds)};`,
      "",
    ].join("\n"),
  );

  printSizes();
}

try {
  await main();
} finally {
  rmSync(TEMP_ENTRIES, { recursive: true, force: true });
}
