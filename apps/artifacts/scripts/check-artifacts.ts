import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { validateSource } from "../src/validate";

const dir = join(import.meta.dir, "../examples");
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".json"))
  .sort();
if (!files.length) throw Error("No examples found.");
let failed = 0;
for (const file of files) {
  try {
    const payload = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
      source?: string;
      format?: string;
    };
    if (typeof payload.source !== "string") throw Error("Missing source.");
    const result = validateSource(payload.source, payload.format ?? "app");
    if (result.source !== payload.source)
      throw Error("Stored source is not normalized. Run the validator write path.");
    const words = result.mode === "document"
      ? result.source.replace(/<[^>]+>/g, " ").trim().split(/\s+/).length
      : 0;
    console.log(
      "ok " +
        file.padEnd(18) +
        result.mode.padEnd(9) +
        result.files.length +
        " file(s)" +
        (words ? " · " + words + " words" : ""),
    );
  } catch (error) {
    failed++;
    console.error("FAIL " + file + "\n" + (error instanceof Error ? error.message : error));
  }
}
if (failed) process.exit(1);
console.log("All " + files.length + " artifacts passed static validation.");
