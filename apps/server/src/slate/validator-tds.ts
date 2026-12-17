import type { SlateValidationIssue } from "@kiko/protocol/slate";
import { UI_SDK_MODULE_IDS } from "./validator-runtime-exports.js";
import { parse as parseModule } from "es-module-lexer/minimal/js";
import {
  lineColumnAt,
  scanBalancedBraces,
  skipJsComment,
  skipJsString,
  skipJsTemplate,
} from "./compiler.js";

function resolveCompiledRelative(
  fromPath: string,
  specifier: string,
  compiledFiles: Readonly<Record<string, string>>,
): string | null {
  const clean = specifier.split(/[?#]/)[0] ?? "";
  const parts = fromPath.split("/").slice(0, -1);
  for (const segment of clean.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (parts.length === 0) return null;
  const base = parts.join("/");
  const candidate = (() => {
    if (Object.prototype.hasOwnProperty.call(compiledFiles, base)) return base;
    for (const ext of [".js", ".mjs", ".css", ".json"]) {
      if (Object.prototype.hasOwnProperty.call(compiledFiles, `${base}${ext}`)) return `${base}${ext}`;
    }
    for (const ext of [".js", ".mjs", ".tsx", ".ts", ".jsx"]) {
      if (Object.prototype.hasOwnProperty.call(compiledFiles, `${base}/index${ext}`)) return `${base}/index${ext}`;
    }
    return null;
  })();
  return candidate;
}

const SLATE_LAZY_PACK_SPECIFIERS = [
  "@tanstack/react-virtual",
  "@tanstack/react-table",
  "@tanstack/react-query",
  "dayjs",
  "@dnd-kit/core",
  "@dnd-kit/sortable",
  "@dnd-kit/utilities",
  "zod",
  "marked",
  "dompurify",
  "minisearch",
  "d3-dsv",
  "swr",
  "idb-keyval",
  "zustand",
  "immer",
  "fractional-indexing",
  "es-toolkit",
  "nanoid",
  "motion/mini",
  "react-resizable-panels",
  "cmdk",
  "react-hook-form",
  "hotkeys-js",
  "fflate",
  "diff",
] as const;

const TDS_ALLOWED_IMPORTS: ReadonlySet<string> = new Set([
  "react",
  "react-dom/client",
  "react/jsx-runtime",
  "@tempoxyz/ds",
  "@tempoxyz/ds/admin",
  "@tempoxyz/ds/icons",
  "recharts",
  "@kiko/ui",
  "@kiko/ui/headless",
  "@kiko/behaviors",
  "@kiko/amicro",
  "@bklitui/ui/charts",
  "sonner",
  "vaul",
  ...SLATE_LAZY_PACK_SPECIFIERS,
]);
export const DEFAULT_EXCLUDED_EXPORTS: ReadonlySet<string> = new Set([
  "AddressCard", "Amount", "AmountInput", "AssetChip", "BadgedLogo", "Hex", "Identicon", "NetworkLogo",
  "Token", "TokenLogo", "TempoLogo", "AgentLogo", "GetStartedVisual", "HeroVisual", "SuccessHero",
]);

export function makeIssue(
  source: string,
  path: string,
  rule: string,
  offset: number,
  message: string,
  fix?: string,
): SlateValidationIssue {
  const { line, column } = lineColumnAt(source, offset);
  return { severity: "error", rule, path, line, column, message, ...(fix !== undefined ? { fix } : {}) };
}

interface ParsedImportClause {
  readonly defaultName?: string;
  readonly namespace?: string;
  readonly named: Array<{ readonly imported: string; readonly local: string }>;
  readonly star: boolean;
}

function parseImportClause(statement: string): ParsedImportClause {
  const body = statement.trim().replace(/^(?:import|export)\s+/, "");
  const fromMatch = /\s+from\s+["']/.exec(body);
  const clause = (fromMatch ? body.slice(0, fromMatch.index) : body).trim();
  const named: Array<{ imported: string; local: string }> = [];
  if (clause === "*" || clause.startsWith("* ")) {
    const ns = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause);
    return { named, namespace: ns?.[1], star: clause === "*" };
  }
  let defaultName: string | undefined;
  const braceStart = clause.indexOf("{");
  const braceEnd = braceStart === -1 ? -1 : clause.indexOf("}", braceStart + 1);
  if (braceStart !== -1 && braceEnd !== -1) {
    for (const raw of clause.slice(braceStart + 1, braceEnd).split(",")) {
      const item = raw.trim();
      if (!item || item.startsWith("type ")) continue;
      const match = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(item);
      if (match) named.push({ imported: match[1]!, local: match[2] ?? match[1]! });
    }
  }
  const before = (braceStart === -1 ? clause : clause.slice(0, braceStart)).replace(/,\s*$/, "").trim();
  if (before && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(before)) defaultName = before;
  return { named, defaultName, star: false };
}

export interface DsBinding {
  readonly imported: string | undefined;
  readonly module?: string;
  readonly namespaceOnly?: boolean;
}

const STUDIO_COMPOUND_ROOTS = new Set([
  "Accordion", "Checkbox", "Combobox", "Dialog", "Drawer", "Menu", "NumberField", "Popover",
  "Progress", "RadioGroup", "Select", "Slider", "Switch", "Tabs", "Tooltip",
]);

export interface JsxAttribute {
  readonly name: string;
  readonly start: number;
  readonly valueStart?: number;
  readonly stringValue?: string;
  readonly expr?: string;
  readonly exprStart?: number;
}

export interface JsxElement {
  readonly tag: string;
  readonly start: number;
  readonly end: number;
  readonly selfClosing: boolean;
  readonly attrs: readonly JsxAttribute[];
  readonly parent: number;
  readonly insideSvg: boolean;
}

function previousTokenAllowsJsx(source: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /\s/.test(source[i]!)) i -= 1;
  if (i < 0) return true;
  const prev = source[i]!;
  if ("(,=:[!&|?{};>".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = i;
    while (start >= 0 && /[A-Za-z0-9_$]/.test(source[start]!)) start -= 1;
    const word = source.slice(start + 1, i + 1);
    return ["return", "yield", "await", "case", "else", "do", "in", "of", "typeof", "void", "delete", "throw"].includes(word);
  }
  return false;
}

export function scanJsx(source: string): JsxElement[] {
  const elements: JsxElement[] = [];
  type Mode = { readonly kind: "js"; readonly braceDepth: number | null } | { readonly kind: "jsx"; readonly elementIndex: number };
  const modes: Mode[] = [{ kind: "js", braceDepth: null }];
  const elementStack: number[] = [];
  let i = 0;

  const parseOpening = (start: number): { readonly element: JsxElement; readonly next: number } | null => {
    const nameMatch = /^[A-Za-z_$][A-Za-z0-9_$.:-]*/.exec(source.slice(start + 1));
    const tag = nameMatch?.[0] ?? "";
    if (tag === "" && source[start + 1] !== ">") return null;
    let cursor = start + 1 + tag.length;
    const attrs: JsxAttribute[] = [];
    while (cursor < source.length) {
      while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
      if (source[cursor] === ">") {
        cursor += 1;
        return finishOpening(start, tag, attrs, false, cursor);
      }
      if (source[cursor] === "/" && source[cursor + 1] === ">") {
        cursor += 2;
        return finishOpening(start, tag, attrs, true, cursor);
      }
      if (source[cursor] === "{") {
        const end = scanBalancedBraces(source, cursor);
        attrs.push({ name: "__spread__", start: cursor });
        cursor = end;
        continue;
      }
      const attrMatch = /^[A-Za-z_$][A-Za-z0-9_$:.-]*/.exec(source.slice(cursor));
      if (attrMatch === null) {
        cursor += 1;
        continue;
      }
      const attrName = attrMatch[0];
      const attrStart = cursor;
      cursor += attrName.length;
      while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
      if (source[cursor] === "=") {
        cursor += 1;
        while (cursor < source.length && /\s/.test(source[cursor]!)) cursor += 1;
        const valueStart = cursor;
        if (source[cursor] === '"' || source[cursor] === "'") {
          const quote = source[cursor]!;
          const close = source.indexOf(quote, cursor + 1);
          const end = close === -1 ? source.length : close + 1;
          attrs.push({ name: attrName, start: attrStart, valueStart, stringValue: source.slice(cursor + 1, close === -1 ? source.length : close) });
          cursor = end;
        } else if (source[cursor] === "{") {
          const end = scanBalancedBraces(source, cursor);
          attrs.push({
            name: attrName,
            start: attrStart,
            valueStart,
            expr: source.slice(cursor + 1, Math.max(cursor + 1, end - 1)),
            exprStart: cursor + 1,
          });
          cursor = end;
        } else {
          const word = /^[^\s>]+/.exec(source.slice(cursor))?.[0] ?? "";
          attrs.push({ name: attrName, start: attrStart, valueStart, stringValue: word });
          cursor += word.length;
        }
      } else {
        attrs.push({ name: attrName, start: attrStart });
      }
    }
    return finishOpening(start, tag, attrs, false, cursor);

    function finishOpening(
      openStart: number,
      elementTag: string,
      parsedAttrs: readonly JsxAttribute[],
      selfClosing: boolean,
      end: number,
    ): { readonly element: JsxElement; readonly next: number } {
      const parent = elementStack.at(-1) ?? -1;
      const parentElement = parent >= 0 ? elements[parent] : undefined;
      const insideSvg = parentElement !== undefined && (parentElement.insideSvg || parentElement.tag === "svg" || parentElement.tag === "canvas") || elementTag === "svg" || elementTag === "canvas";
      const element: JsxElement = { tag: elementTag, start: openStart, end, selfClosing, attrs: parsedAttrs, parent, insideSvg };
      return { element, next: end };
    }
  };

  while (i < source.length) {
    const mode = modes[modes.length - 1]!;
    const ch = source[i]!;
    if (mode.kind === "jsx") {
      if (ch === "{") {
        modes.push({ kind: "js", braceDepth: 0 });
        i += 1;
        continue;
      }
      if (ch === "<") {
        if (source[i + 1] === "/") {
          const close = source.indexOf(">", i + 2);
          const end = close === -1 ? source.length : close + 1;
          const elementIndex = mode.elementIndex;
          const element = elements[elementIndex];
          if (element) elements[elementIndex] = { ...element, end };
          modes.pop();
          elementStack.pop();
          i = end;
          continue;
        }
        const opening = parseOpening(i);
        if (opening !== null) {
          const index = elements.length;
          elements.push(opening.element);
          if (!opening.element.selfClosing) {
            elementStack.push(index);
            modes.push({ kind: "jsx", elementIndex: index });
          }
          i = opening.next;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') { i = skipJsString(source, i); continue; }
    if (ch === "`") { i = skipJsTemplate(source, i); continue; }
    const comment = skipJsComment(source, i);
    if (comment !== null) { i = comment; continue; }
    if (mode.braceDepth !== null) {
      if (ch === "{") { mode.braceDepth; modes[modes.length - 1] = { kind: "js", braceDepth: (mode.braceDepth ?? 0) + 1 }; i += 1; continue; }
      if (ch === "}") {
        if (mode.braceDepth === 0) { modes.pop(); i += 1; continue; }
        modes[modes.length - 1] = { kind: "js", braceDepth: mode.braceDepth - 1 };
        i += 1;
        continue;
      }
    }
    if (ch === "<" && previousTokenAllowsJsx(source, i) && (source[i + 1] === ">" || /[A-Za-z_$]/.test(source[i + 1] ?? ""))) {
      const opening = parseOpening(i);
      if (opening !== null) {
        const index = elements.length;
        elements.push(opening.element);
        if (!opening.element.selfClosing) {
          elementStack.push(index);
          modes.push({ kind: "jsx", elementIndex: index });
        }
        i = opening.next;
        continue;
      }
    }
    i += 1;
  }
  return elements;
}

export function attributeOf(element: JsxElement, name: string): JsxAttribute | undefined {
  return element.attrs.find((attr) => attr.name === name);
}

export function staticStringAttribute(attribute: JsxAttribute | undefined): string | undefined {
  if (!attribute) return undefined;
  if (attribute.stringValue !== undefined) return attribute.stringValue;
  if (attribute.expr !== undefined) {
    const trimmed = attribute.expr.trim();
    if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
      return trimmed.slice(1, -1);
    }
    if (trimmed.startsWith("`") && trimmed.endsWith("`") && !trimmed.includes("${")) return trimmed.slice(1, -1);
  }
  return undefined;
}

export function isAccessiblyNamed(element: JsxElement): boolean {
  if (element.attrs.some((attr) => attr.name === "__spread__")) return true;
  for (const name of ["aria-label", "aria-labelledby"]) {
    const attr = attributeOf(element, name);
    if (!attr) continue;
    if (attr.stringValue === "") continue;
    if (attr.expr !== undefined && staticStringAttribute(attr) === "") continue;
    return true;
  }
  return false;
}

export function kebabCase(name: string): string {
  return name.replace(/(?<=[\da-z])(?=[A-Z])/g, "-").toLowerCase();
}

export const PREFER_COMPONENT_ELEMENTS: Readonly<Record<string, string>> = {
  button: "Button", details: "Accordion", dialog: "Dialog", fieldset: "Fieldset",
  hr: "Separator", kbd: "Kbd", meter: "Gauge", progress: "Progress", select: "Select",
  table: "Table", textarea: "Textarea",
};
export const PREFER_COMPONENT_INPUTS: Readonly<Record<string, string>> = {
  button: "Button", checkbox: "Checkbox", date: "DatePicker", email: "TextInput", number: "NumberField",
  password: "TextInput", radio: "RadioGroup", range: "Slider", reset: "Button", search: "TextInput",
  submit: "Button", tel: "TextInput", text: "TextInput", url: "TextInput",
};
/** Plain namespace objects in @tempoxyz/ds and @tempoxyz/ds/admin that crash React (#130) if rendered directly in JSX. */
export const TDS_COMPOUND_PARTS: Readonly<Record<string, readonly string[]>> = {
  Accordion: ["Item", "Panel", "Root", "Trigger"],
  AdminShell: ["PageHeader", "Panel", "Root", "TableRegion", "Toolbar"],
  AlertDialog: ["Body", "Close", "Description", "Header", "Popup", "Root", "Title", "Trigger"],
  AmountInput: ["Control", "Root"],
  AppShell: ["Header", "Main", "Root", "Sidebar", "SidebarBody", "SidebarFooter", "SidebarHeader", "Title", "Trigger"],
  Autocomplete: ["Clear", "Collection", "Empty", "Group", "GroupLabel", "Input", "InputGroup", "Item", "List", "Popup", "Root", "Separator"],
  BadgedLogo: ["Badge", "Root", "Tile"],
  ChoiceGroup: ["Item", "ItemIcon", "Root"],
  Choicebox: ["Button", "ButtonGroup", "Checkbox", "CheckboxGroup", "Description", "Icon", "Radio", "RadioGroup", "Title"],
  Combobox: ["Chip", "ChipRemove", "Chips", "Clear", "Collection", "Empty", "Group", "GroupLabel", "Input", "InputGroup", "Item", "ItemPrefix", "ItemSuffix", "ItemText", "List", "Popup", "Prefix", "Root", "Separator", "Trigger", "Value"],
  DatePicker: ["Calendar", "Popup", "Root", "Trigger"],
  Dialog: ["Back", "Body", "Close", "Description", "Header", "Nav", "Popup", "Root", "Title", "Trigger"],
  Drawer: ["Close", "Content", "Description", "Popup", "Root", "Title", "Trigger"],
  Empty: ["Actions", "Art", "Description", "Icon", "Root", "Title"],
  Field: ["Description", "Error", "Item", "Label", "Root", "SecondaryLabel"],
  Fieldset: ["Legend", "Root"],
  Menu: ["CheckboxItem", "Group", "GroupLabel", "Item", "LinkItem", "Popup", "RadioGroup", "RadioItem", "Root", "Separator", "Shortcut", "SubmenuRoot", "SubmenuTrigger", "Trigger"],
  NumberField: ["Decrement", "Group", "Increment", "Input", "Root"],
  OtpField: ["Input", "Root"],
  Popover: ["Arrow", "Close", "Description", "Popup", "Root", "Title", "Trigger"],
  Progress: ["Indicator", "Label", "Root", "Track", "Value"],
  RadioGroup: ["Item", "Root"],
  Select: ["Group", "GroupLabel", "Icon", "Item", "ItemPrefix", "ItemSuffix", "ItemText", "Popup", "Prefix", "Root", "Separator", "Trigger", "Value"],
  SidebarMenu: ["Account", "AccountRow", "Group", "GroupLabel", "Item", "Logo", "Mark", "Promo", "Root", "Submenu", "SubmenuPanel", "SubmenuTrigger"],
  Slider: ["Control", "Indicator", "Root", "Thumb", "Track", "Value"],
  SplitButton: ["Action", "Root", "Trigger"],
  Stepper: ["Root"],
  Tabs: ["Indicator", "List", "Panel", "Root", "Tab"],
  TextInput: ["Clear", "Control", "Group", "Prefix", "Suffix"],
  Toast: ["Item", "Provider", "Viewport", "useToast"],
  Tooltip: ["Popup", "Provider", "Root", "Trigger"],
  VerificationCode: ["Label", "Root", "Value"],
};
const COMPOUND_USAGE_OVERRIDES: Readonly<Record<string, string>> = {
  TextInput: "<TextInput.Group><TextInput.Control placeholder=\"...\" /></TextInput.Group>",
  Tabs: "<Tabs.Root><Tabs.List><Tabs.Tab value=\"a\">Tab</Tabs.Tab></Tabs.List><Tabs.Panel value=\"a\">...</Tabs.Panel></Tabs.Root>",
  Select: "<Select.Root><Select.Trigger><Select.Value /></Select.Trigger><Select.Popup><Select.Item value=\"a\">A</Select.Item></Select.Popup></Select.Root>",
  Progress: "<Progress.Root value={50}><Progress.Track><Progress.Indicator /></Progress.Track></Progress.Root>",
};
export function compoundUsageHint(name: string): string {
  const parts = TDS_COMPOUND_PARTS[name];
  if (!parts) return `<${name} />`;
  const custom = COMPOUND_USAGE_OVERRIDES[name];
  if (custom) return `${custom} (parts: ${parts.join(", ")})`;
  const primary = parts.includes("Root") ? `${name}.Root` : `${name}.${parts[0]}`;
  return `<${primary}>...</${primary}> (parts: ${parts.join(", ")})`;
}
export const RAW_COLOR_RE = /#[\da-f]{3,8}\b|\b(?:color|hsla?|hwb|lab|lch|oklab|oklch|rgba?)\(/i;
export const RAW_LENGTH_RE = /(?:^|[\s(,])-?(?:\d*\.)?\d+(?:em|pt|px|rem)\b/i;
export const RAW_LENGTH_PROP_RE = /^(?:bottom|columnGap|end|flexBasis|fontSize|gap|height|inset\w*|left|margin\w*|maxHeight|maxWidth|minHeight|minWidth|padding\w*|right|rowGap|start|top|width|\w*Radius|\w*Width)$/;

export interface StyleEntry {
  readonly property: string;
  readonly valueRaw: string;
  readonly valueStart: number;
  readonly stringValue?: string;
  readonly numberValue?: number;
}

export function parseStyleEntries(expr: string, baseOffset: number): StyleEntry[] {
  const entries: StyleEntry[] = [];
  const skipWs = (start: number): number => {
    let i = start;
    while (i < expr.length && /\s/.test(expr[i]!)) i += 1;
    return i;
  };
  const scanObject = (open: number): number => {
    let i = open + 1;
    while (i < expr.length) {
      i = skipWs(i);
      if (i >= expr.length) return i;
      if (expr[i] === "}") return i + 1;
      if (expr[i] === ",") { i += 1; continue; }
      if (expr.startsWith("...", i)) {
        let depth = 0;
        i += 3;
        while (i < expr.length) {
          const c = expr[i]!;
          if (c === "'" || c === '"') { i = skipJsString(expr, i); continue; }
          if (c === "`") { i = skipJsTemplate(expr, i); continue; }
          if (c === "{" || c === "[" || c === "(") depth += 1;
          else if (c === "}" || c === "]" || c === ")") {
            if (c === "}" && depth === 0) break;
            depth = Math.max(0, depth - 1);
          }
          if (c === "," && depth === 0) break;
          i += 1;
        }
        continue;
      }
      let key: string | undefined;
      if (expr[i] === '"' || expr[i] === "'") {
        const end = skipJsString(expr, i);
        key = expr.slice(i + 1, end - 1);
        i = end;
      } else {
        const match = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|\d+)/.exec(expr.slice(i));
        if (match) { key = match[0]; i += key.length; } else { i += 1; continue; }
      }
      i = skipWs(i);
      if (expr[i] !== ":") {
        while (i < expr.length && expr[i] !== "," && expr[i] !== "}") i += 1;
        continue;
      }
      i += 1;
      i = skipWs(i);
      const valueStart = i;
      if (expr[i] === "'" || expr[i] === '"') {
        const end = skipJsString(expr, i);
        const raw = expr.slice(valueStart, end);
        const stringValue = raw.slice(1, -1).replace(/\\(['"\\])/g, "$1");
        entries.push({ property: key, valueRaw: raw, valueStart: baseOffset + valueStart, stringValue });
        i = end;
      } else if (expr[i] === "`") {
        const end = skipJsTemplate(expr, i);
        const raw = expr.slice(valueStart, end);
        const content = raw.slice(1, -1);
        entries.push({
          property: key,
          valueRaw: raw,
          valueStart: baseOffset + valueStart,
          ...(!content.includes("${") ? { stringValue: content } : {}),
        });
        i = end;
      } else {
        const numberMatch = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(i));
        if (numberMatch && !/[A-Za-z_$]/.test(expr[i + numberMatch[0].length] ?? "")) {
          const raw = numberMatch[0];
          entries.push({ property: key, valueRaw: raw, valueStart: baseOffset + valueStart, numberValue: Number(raw) });
          i += raw.length;
        } else {
          let depth = 0;
          while (i < expr.length) {
            const c = expr[i]!;
            if (c === "'" || c === '"') { i = skipJsString(expr, i); continue; }
            if (c === "`") { i = skipJsTemplate(expr, i); continue; }
            if (c === "{" || c === "[" || c === "(") depth += 1;
            else if (c === "}" || c === "]" || c === ")") {
              if (c === "}" && depth === 0) break;
              depth = Math.max(0, depth - 1);
            }
            if (c === "," && depth === 0) break;
            i += 1;
          }
        }
      }
      i = skipWs(i);
      if (expr[i] === ",") i += 1;
      else if (expr[i] === "}") return i + 1;
    }
    return i;
  };
  const scanExpression = (start: number): void => {
    let i = skipWs(start);
    if (i >= expr.length) return;
    if (expr[i] === "{") {
      scanObject(i);
      return;
    }
    if (expr[i] === "[") {
      i += 1;
      while (i < expr.length) {
        i = skipWs(i);
        if (expr[i] === "]") return;
        if (expr[i] === ",") { i += 1; continue; }
        if (expr[i] === "{") {
          i = scanObject(i);
          continue;
        }
        let depth = 0;
        while (i < expr.length) {
          const c = expr[i]!;
          if (c === "'" || c === '"') { i = skipJsString(expr, i); continue; }
          if (c === "`") { i = skipJsTemplate(expr, i); continue; }
          if (c === "{" || c === "[" || c === "(") depth += 1;
          else if (c === "}" || c === "]" || c === ")") {
            if (c === "]" && depth === 0) break;
            depth = Math.max(0, depth - 1);
          }
          if (c === "," && depth === 0) break;
          i += 1;
        }
      }
    }
  };
  scanExpression(0);
  return entries;
}

const COMMON_EXPORT_HINTS: Readonly<Record<string, string>> = {
  Card: "Surface",
  Input: "TextInput (<TextInput.Group><TextInput.Control /></TextInput.Group>)",
  Modal: "Dialog (<Dialog.Root>...)",
  Heading: "style({ typography: 'heading.h2' })",
  Text: "style({ typography: 'body.b2' })",
  Box: "Surface or <div {...style(...)}>",
  Flex: "Stack or Inline",
  Divider: "Separator",
  Dropdown: "Menu or Select",
  Chip: "Badge or StatusChip",
  Tag: "Badge",
};

function suggestExport(name: string, allowed: ReadonlySet<string>): string | undefined {
  const mapped = COMMON_EXPORT_HINTS[name];
  if (mapped) return `Use ${mapped} instead.`;
  const stripped = name.replace(/Icon$/, "");
  if (stripped !== name && allowed.has(stripped)) {
    return `Use "${stripped}" (icons do not use an "Icon" suffix).`;
  }
  const lower = stripped.toLowerCase();
  const matches = [...allowed]
    .filter((entry) => entry.toLowerCase().includes(lower) || lower.includes(entry.toLowerCase()))
    .slice(0, 5);
  return matches.length > 0 ? `Closest exports: ${matches.join(", ")}.` : undefined;
}

export function checkProductImports(
  compiledPath: string,
  sourcePath: string,
  compiledSource: string,
  compiledFiles: Readonly<Record<string, string>>,
  allowedExports: Readonly<Record<string, ReadonlySet<string>>> | undefined,
  excludedExports: ReadonlySet<string>,
): { readonly issues: SlateValidationIssue[]; readonly bindings: Map<string, DsBinding> } {
  const issues: SlateValidationIssue[] = [];
  const bindings = new Map<string, DsBinding>();
  let imports: ReturnType<typeof parseModule>[0];
  try {
    [imports] = parseModule(compiledSource, compiledPath);
  } catch {
    return { issues, bindings };
  }
  for (const entry of imports) {
    if (entry.t === 3) continue;
    const specifier = entry.n;
    if (specifier === undefined) {
      issues.push(makeIssue(compiledSource, sourcePath, "imports/disallowed", entry.ss, "Imports must use a static string specifier."));
      continue;
    }
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (relative) {
      if (resolveCompiledRelative(compiledPath, specifier, compiledFiles) === null) {
        issues.push(makeIssue(compiledSource, sourcePath, "imports/unresolved", entry.ss, `Cannot resolve relative import "${specifier}" to a file in this app.`));
      }
    } else {
      const uiSdkModule =
        specifier.startsWith("@ui-sdk/react/")
          ? specifier.slice("@ui-sdk/react/".length)
          : null;
      const allowedUiSdk = uiSdkModule !== null && UI_SDK_MODULE_IDS.includes(uiSdkModule);
      if (!TDS_ALLOWED_IMPORTS.has(specifier) && !allowedUiSdk) {
        issues.push(makeIssue(
          compiledSource, sourcePath, "imports/disallowed", entry.ss,
          `Import "${specifier}" is not allowed. Allowed packages: ${[...TDS_ALLOWED_IMPORTS].join(", ")}, @ui-sdk/react/<module>.`,
        ));
        continue;
      }
      if (entry.d >= 0) {
        issues.push(makeIssue(compiledSource, sourcePath, "imports/disallowed", entry.ss, "Dynamic imports of runtime packages are not allowed; use static imports."));
        continue;
      }
    }
    if (entry.d >= 0) continue; // dynamic relative import
    const statement = compiledSource.slice(entry.ss, entry.se);
    if (/^\s*import\s+type\b/.test(statement)) continue;
    const parsed = parseImportClause(statement);
    if (parsed.named.length > 0 || parsed.star) {
      if (relative && specifier.endsWith(".css.js")) {
        issues.push(makeIssue(
          compiledSource, sourcePath, "imports/disallowed-export", entry.ss,
          "CSS modules only support a side-effect import; use `import \"./styles.css\"`.",
        ));
      }
    }
    if (specifier === "@tempoxyz/ds" || specifier === "@tempoxyz/ds/admin" || specifier === "@kiko/ui") {
      if (parsed.namespace) bindings.set(parsed.namespace, { imported: undefined, module: specifier });
      for (const item of parsed.named) bindings.set(item.local, { imported: item.imported, module: specifier });
    } else if (specifier === "@kiko/ui/headless" || specifier === "vaul") {
      for (const item of parsed.named) {
        if (!STUDIO_COMPOUND_ROOTS.has(item.imported)) continue;
        bindings.set(item.local, { imported: item.imported, module: specifier, namespaceOnly: true });
      }
    }
    const allowed = allowedExports?.[specifier];
    if (parsed.star) {
      if ((allowed !== undefined) || (specifier === "@tempoxyz/ds" && excludedExports.size > 0)) {
        issues.push(makeIssue(compiledSource, sourcePath, "tds/excluded-export", entry.ss, `Re-exporting * from "${specifier}" is not allowed.`));
      }
    }
    const checkName = (name: string, offset: number): void => {
      if (excludedExports.has(name)) {
        issues.push(makeIssue(compiledSource, sourcePath, "tds/excluded-export", offset, `Export "${name}" from "${specifier}" is excluded from the Slate runtime.`));
      } else if (allowed !== undefined && !allowed.has(name)) {
        const hint = suggestExport(name, allowed);
        issues.push(makeIssue(
          compiledSource,
          sourcePath,
          "imports/disallowed-export",
          offset,
          `Export "${name}" from "${specifier}" does not exist in this runtime.${hint ? ` ${hint}` : ""}`,
          hint,
        ));
      }
    };
    if (parsed.defaultName !== undefined) checkName("default", entry.ss);
    for (const item of parsed.named) checkName(item.imported, entry.ss);
    if (parsed.namespace) {
      const pattern = new RegExp(`\\b${parsed.namespace}\\s*\\.\\s*([A-Za-z_$][A-Za-z0-9_$]*)`, "g");
      for (const match of compiledSource.matchAll(pattern)) {
        const name = match[1]!;
        if (excludedExports.has(name) || (allowed !== undefined && !allowed.has(name))) {
          checkName(name, match.index);
        }
      }
    }
  }
  return { issues, bindings };
}
