import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const runtime = join(root, "apps/web/public/slate-runtime/v2");
const modules: Record<string, string> = {
  "@tempoxyz/ds": "tds.js",
  "@tempoxyz/ds/icons": "tds-icons.js",
  "@tempoxyz/ds/admin": "tds-admin.js",
};
const names: Record<string, string[]> = {};
for (const [specifier, file] of Object.entries(modules)) {
  const source = readFileSync(join(runtime, file), "utf8");
  const found = new Set<string>();
  for (const match of source.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of match[1]!.split(",")) {
      const name = part.trim().split(" as ").at(-1)?.trim() ?? "";
      if (/^[A-Za-z_$][\w$]*$/.test(name)) found.add(name);
    }
  }
  names[specifier] = [...found].sort();
}
const lines = [
  "// Generated from the built Slate v2 runtime exports by scripts/tds-catalog.ts",
  "export const tdsExports: Record<string, readonly string[]> = {",
  ...Object.entries(names).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`),
  "};",
  "",
];
const file = join(import.meta.dir, "../src/tds.generated.ts");
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8") !== lines.join("\n"))
    throw Error("Run bun scripts/tds-catalog.ts to refresh TDS exports.");
} else writeFileSync(file, lines.join("\n"));
