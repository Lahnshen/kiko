import { enforce } from "./policy";
export function docType(source: string) {
  if (!/^\s*<article\b/i.test(source)) return "";
  return source.match(/^\s*<article[^>]*data-template=["'](brief|essay|post)["']/i)?.[1] || "essay";
}
export type Files = Record<string, string>;
export const valid = /^(?:[\w-]+\/)*[\w-]+\.(?:tsx?|jsx?|css|json|webp)$/;
export function unpack(source: string): Files {
  const entries = source.split(/^\/\/ @file ([^\r\n]+)\r?\n/gm);
  if (entries.length === 1) return { "App.tsx": source };
  if (entries[0]?.trim()) throw Error("Start the project with // @file App.tsx");
  const files: Files = {};
  for (let i = 1; i < entries.length; i += 2) {
    const name = entries[i]!.trim();
    if (!valid.test(name) || Object.hasOwn(files, name))
      throw Error("Invalid or duplicate file: " + name);
    files[name] = entries[i + 1]!.replace(/\n$/, "");
  }
  if (!Object.hasOwn(files, "App.tsx")) throw Error("Missing App.tsx");
  if (Object.keys(files).length > 32) throw Error("Limit projects to 32 files.");
  return files;
}
export function pack(files: Files) {
  if (Object.keys(files).length === 1 && files["App.tsx"] !== undefined) return files["App.tsx"];
  return Object.entries(files)
    .map(([name, value]) => "// @file " + name + "\n" + value + "\n")
    .join("");
}
export function normalize(source: string) {
  if (docType(source)) return source;
  const files = unpack(source);
  for (const [path, code] of Object.entries(files)) {
    if (path.endsWith(".webp") && !/^data:image\/webp;base64,[a-z0-9+/=]+$/i.test(code))
      throw Error("Invalid image: " + path);
    if (/\.[jt]sx?$/.test(path))
      try {
        files[path] = enforce(code);
      } catch (e) {
        throw Error(path + ": " + String(e));
      }
  }
  return pack(files);
}
