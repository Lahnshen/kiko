import { parse } from "@babel/parser";
import type * as BabelTypes from "@babel/types";
import { lint } from "@kiko/slate-runtime/document-lint";
import { SLATE_LAZY_PACKS } from "@kiko/slate-runtime/lazy-packs";
import { kitExports } from "./kit.generated";
import { base, hooks, sdk } from "./registry";
import { docType, normalize, unpack, type Files } from "./source";
import { tdsExports } from "./tds.generated";

export type Validation = {
  source: string;
  mode: "app" | "document";
  files: string[];
};

const DOCUMENT_TEMPLATES = ["brief", "essay", "post"] as const;
const external = new Set([
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@kiko/ui",
  "@kiko/ui/headless",
  "@kiko/behaviors",
  "vaul",
  "sonner",
  ...SLATE_LAZY_PACKS.map((pack) => pack.specifier),
  ...Object.keys(kitExports),
  ...Object.keys(tdsExports),
]);
const checkedExports: Record<string, readonly string[]> = {
  "@tempoxyz/ds": tdsExports["@tempoxyz/ds"]!,
  "@tempoxyz/ds/icons": tdsExports["@tempoxyz/ds/icons"]!,
  "@tempoxyz/ds/admin": tdsExports["@tempoxyz/ds/admin"]!,
  "@kiko/ui": tdsExports["@tempoxyz/ds"]!,
  "@kiko/ui/headless": Object.keys(base),
  "@kiko/behaviors": Object.keys(hooks),
  ...kitExports,
};
const bannedGlobals = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "eval",
  "Function",
]);

function resolveRelative(importer: string, specifier: string, files: Files) {
  const target = new URL(specifier, "https://project.invalid/" + importer).pathname.slice(1);
  for (const suffix of [
    "",
    ".tsx",
    ".ts",
    ".jsx",
    ".js",
    ".css",
    ".json",
    ".webp",
    "/index.tsx",
    "/index.ts",
  ])
    if (Object.hasOwn(files, target + suffix)) return target + suffix;
  throw Error("Missing file " + specifier + " in " + importer);
}

function exportNames(path: string): readonly string[] | null {
  if (Object.hasOwn(checkedExports, path)) return checkedExports[path]!;
  if (path.startsWith("@ui-sdk/react/")) {
    const id = path.slice("@ui-sdk/react/".length);
    if (!Object.hasOwn(sdk, id)) throw Error("Unknown UI SDK module " + path + ".");
    return sdk[id]!.split(" ");
  }
  return null;
}

function validateModule(path: string, code: string, files: Files) {
  const tree = parse(code, { sourceType: "module", plugins: ["jsx", "typescript"] });
  const problems: string[] = [];
  const at = (node: BabelTypes.Node, message: string) => {
    problems.push((path ? path + ":" : "") + (node.loc?.start.line ?? 1) + ": " + message);
  };
  function visit(node: BabelTypes.Node) {
    if (node.type === "ImportDeclaration") {
      const specifier = node.source.value;
      if (specifier.startsWith(".")) {
        resolveRelative(path, specifier, files);
      } else if (!external.has(specifier) && !specifier.startsWith("@ui-sdk/react/")) {
        at(node, "Unsupported import " + specifier + ".");
      } else {
        const names = exportNames(specifier);
        if (names) {
          const allowed = new Set(names);
          for (const part of node.specifiers) {
            if (part.type === "ImportDefaultSpecifier")
              at(part, specifier + " has no default export. Use named imports.");
            else if (
              part.type === "ImportSpecifier" &&
              part.importKind !== "type" &&
              part.imported.type === "Identifier" &&
              !allowed.has(part.imported.name)
            )
              at(
                part,
                specifier +
                  " does not export " +
                  part.imported.name +
                  ". Available: " +
                  names.slice(0, 18).join(", ") +
                  (names.length > 18 ? ", …" : ""),
              );
          }
        }
      }
    }
    if (
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration"
    ) {
      if (node.source?.value.startsWith(".")) resolveRelative(path, node.source.value, files);
      else if (node.source && !external.has(node.source.value))
        at(node, "Unsupported re-export " + node.source.value + ".");
    }
    if (node.type === "CallExpression") {
      if (node.callee.type === "Import" || node.callee.type === "ImportExpression")
        at(node, "Dynamic import is not available in artifacts.");
      if (node.callee.type === "Identifier" && node.callee.name === "fetch")
        at(node, "External network requests are not allowed in artifacts.");
    }
    if (
      node.type === "NewExpression" &&
      node.callee.type === "Identifier" &&
      bannedGlobals.has(node.callee.name)
    )
      at(node, node.callee.name + " is not available in artifacts.");
    if (
      node.type === "Identifier" &&
      ["localStorage", "sessionStorage", "indexedDB"].includes(node.name)
    )
      at(node, node.name + " is not available in artifacts; keep state in React.");
    if (
      node.type === "MemberExpression" &&
      node.object.type === "Identifier" &&
      node.object.name === "document" &&
      node.property.type === "Identifier" &&
      node.property.name === "cookie"
    )
      at(node, "document.cookie is not available in artifacts.");
    if (
      node.type === "JSXAttribute" &&
      node.name.type === "JSXIdentifier" &&
      node.name.name === "src" &&
      node.value?.type === "StringLiteral" &&
      /^(?:https?:)?\/\//i.test(node.value.value)
    )
      at(node, "Use inline SVG, CSS artwork or canvas; external image URLs are not allowed.");
    for (const value of Object.values(node)) {
      const children = Array.isArray(value) ? value : [value];
      for (const child of children)
        if (child && typeof child === "object" && typeof (child as BabelTypes.Node).type === "string")
          visit(child as BabelTypes.Node);
    }
  }
  visit(tree.program);
  if (path === "App.tsx") {
    const hasDefault = tree.program.body.some(
      (node) =>
        node.type === "ExportDefaultDeclaration" ||
        (node.type === "ExportNamedDeclaration" &&
          node.specifiers.some(
            (spec) => spec.exported.type === "Identifier" && spec.exported.name === "default",
          )),
    );
    if (!hasDefault) problems.push("App.tsx: missing export default component.");
  }
  if (problems.length) throw Error(problems.slice(0, 8).join("\n"));
}

function validateApp(raw: string): Validation {
  const source = normalize(raw);
  const files = unpack(source);
  for (const [path, code] of Object.entries(files)) {
    if (/\.[jt]sx?$/.test(path)) validateModule(path, code, files);
    else if (path.endsWith(".css")) {
      if (/@import\s+(?:url\()?["']?(?:https?:)?\/\//i.test(code))
        throw Error(path + ": external CSS @import is not allowed.");
      if (/url\(\s*["']?https?:/i.test(code))
        throw Error(path + ": external CSS url() is not allowed.");
    } else if (path.endsWith(".json")) {
      try {
        JSON.parse(code);
      } catch {
        throw Error(path + ": invalid JSON.");
      }
    }
  }
  return { source, mode: "app", files: Object.keys(files) };
}

function validateDocument(raw: string, expected?: string): Validation {
  const source = raw.trim();
  const opening = source.match(/^\s*<article\b[^>]*>/i)?.[0] || "";
  if (!opening) throw Error('Documents must start with <article class="doc" data-template="...">.');
  if (!/\bclass\s*=\s*["'][^"']*\bdoc\b[^"']*["']/i.test(opening))
    throw Error('The root <article> needs class="doc".');
  const template = opening.match(/data-template\s*=\s*["'](brief|essay|post)["']/i)?.[1]?.toLowerCase();
  if (!template) throw Error('The root <article> needs data-template="brief|essay|post".');
  if (expected && expected !== "app" && template !== expected)
    throw Error('Expected data-template="' + expected + '" but got "' + template + '".');
  if (expected === "app")
    throw Error("Expected a React TSX project, but received a Tempo document instead.");
  if (/<(?:script|style|form|iframe|input|button|select|textarea|img|video|audio|source|link|meta|base|object|embed)\b/i.test(source))
    throw Error("Documents cannot contain scripts, forms, controls or external media tags.");
  if (/\son[a-z]+\s*=\s*["']/i.test(source))
    throw Error("Inline event handlers are not allowed in documents.");
  if (/<figure\b[^>]*>\s*(?:<figcaption\b[\s\S]*?<\/figcaption>\s*)?<\/figure>/i.test(source))
    throw Error("Remove empty <figure> elements; every figure needs chart or media content.");
  if ((source.match(/<h1\b/gi) || []).length !== 1)
    throw Error("Documents need exactly one <h1> title.");
  const issues = lint(source, { page: false });
  if (issues.length)
    throw Error(issues.slice(0, 8).map((issue) => "Line " + issue.line + ": " + issue.message).join("\n"));
  if (!source.replace(/<[^>]+>/g, " ").trim()) throw Error("Document has no readable prose.");
  return { source, mode: "document", files: ["document.html"] };
}

export function validateSource(raw: string, expectedFormat?: string): Validation {
  const source = raw.trim();
  if (!source) throw Error("Empty source.");
  const document = docType(source);
  if (document) return validateDocument(source, expectedFormat);
  if (expectedFormat && (DOCUMENT_TEMPLATES as readonly string[]).includes(expectedFormat))
    throw Error(
      'Expected a Tempo ' + expectedFormat + ' document starting with <article class="doc" data-template="' + expectedFormat + '">.',
    );
  return validateApp(source);
}
