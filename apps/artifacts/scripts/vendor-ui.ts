// Run with two extracted upstream snapshots. Exact revisions are in vendor/NOTICE.
import { build } from "esbuild";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { compile } from "tailwindcss";
import { resolve } from "node:path";
const bk = resolve(process.argv[2]!, "packages/ui/src"),
  am = resolve(process.argv[3]!, "registry/ui");
const files = readdirSync(am, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".tsx"))
  .sort();
for (const [name, contents] of Object.entries({
  bklit: 'export * from "' + bk + '/charts/index.ts"',
  amicro: files.map((f) => 'export * from "' + am + "/" + f + '"').join(";"),
})) {
  const out = await build({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    packages: "external",
    plugins: [
      {
        name: "utils",
        setup(b) {
          b.onResolve({ filter: /^@\/lib\/utils$/ }, () => ({ path: bk + "/lib/utils.ts" }));
        },
      },
    ],
  });
  const code = out.outputFiles[0]!.text.replace(
    "      style: { scaleX },\n      className:",
    "      className:",
  )
    .replaceAll('from "framer-motion"', 'from "motion/react"')
    .replaceAll(bk, "bklit")
    .replaceAll(am, "amicro")
    .replace(/^(\/\/ )(?:\.\.\/)+\.\./gm, "$1");
  writeFileSync("../../packages/slate-runtime/vendor/" + name + ".js", code);
  const tw = await compile(
    readFileSync("node_modules/tailwindcss/theme.css", "utf8") + "\n@tailwind utilities;",
  );
  const css = tw.build([
    ...new Set(code.split(/[\s"'\x60,;{}()]+/).filter((s) => s.length > 1 && s.length < 90)),
  ]);
  writeFileSync("../../packages/slate-runtime/vendor/" + name + ".css", css);
}
const vars = JSON.parse(readFileSync(resolve(bk, "../registry.json"), "utf8")).items.find(
  (v: { name: string }) => v.name === "chart-context",
).cssVars;
const rule = (selector: string, group: Record<string, string>) =>
  selector +
  "{" +
  Object.entries(group)
    .map(([k, v]) => "--" + k + ":" + v + ";")
    .join("") +
  "}\n";
writeFileSync(
  "../../packages/slate-runtime/vendor/charts-theme.css",
  rule(":root", {
    popover: "Canvas",
    "popover-foreground": "CanvasText",
    ...vars.theme,
    ...vars.light,
  }) + rule(".dark,.z_scheme-dark", vars.dark),
);
const amicro = await import(resolve("../../packages/slate-runtime/vendor/amicro.js")),
  charts = await import(resolve("../../packages/slate-runtime/vendor/bklit.js"));
writeFileSync(
  "src/kit.generated.ts",
  "export const kitExports=" +
    JSON.stringify({
      "@kiko/amicro": Object.keys(amicro),
      "@bklitui/ui/charts": Object.keys(charts),
    }) +
    " as const;\n",
);
