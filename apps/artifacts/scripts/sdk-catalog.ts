import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const root = join(import.meta.dir, "../node_modules/@ui-sdk/react");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lines = [
  "// Generated from @ui-sdk/react " + pkg.version + " by scripts/sdk-catalog.ts",
  "export const sdk: Record<string,string> = {",
];
const components: string[] = [];
for (const key of Object.keys(pkg.exports).sort()) {
  if (key === "./package.json") continue;
  const id = key.slice(2);
  const names = Object.keys(await import("@ui-sdk/react/" + id)).sort();
  const doc = join(root, "docs/components", id + ".md");
  if (existsSync(doc)) components.push(id);
  const main =
    names.find((n) => n.toLowerCase() === id.replaceAll("-", "")) ??
    names.find((n) => /^[A-Z]/.test(n)) ??
    names[0];
  if (!main) throw Error(id);
  lines.push(
    JSON.stringify(id) +
      ": " +
      JSON.stringify([main, ...names.filter((n) => n !== main)].join(" ")) +
      ",",
  );
}
lines.push("};", "export const sdkComponents=new Set(" + JSON.stringify(components) + ");", "");
const file = join(import.meta.dir, "../src/sdk.generated.ts");
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8") !== lines.join("\n"))
    throw Error("Run bun scripts/sdk-catalog.ts to refresh UI SDK exports.");
} else writeFileSync(file, lines.join("\n"));
