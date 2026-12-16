import { skipJsComment, skipJsString, skipJsTemplate } from "./compiler.js";

export class StaticParseError {
  readonly offset: number;
  readonly message: string;
  constructor(offset: number, message: string) {
    this.offset = offset;
    this.message = message;
  }
}

type ParserState = { readonly source: string; readonly masked: string; index: number };

const STATIC_FUNCTION = Symbol("slate_static_function");

const WS_RE = /\s/;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*/;
const NUMBER_RE = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;

function skipTrivia(state: ParserState): void {
  const { source } = state;
  while (state.index < source.length) {
    const ch = source[state.index]!;
    if (WS_RE.test(ch)) {
      state.index += 1;
      continue;
    }
    if (ch === "/" && source[state.index + 1] === "/") {
      const newline = source.indexOf("\n", state.index + 2);
      state.index = newline === -1 ? source.length : newline + 1;
      continue;
    }
    if (ch === "/" && source[state.index + 1] === "*") {
      const end = source.indexOf("*/", state.index + 2);
      if (end === -1) throw new StaticParseError(state.index, "Unterminated block comment.");
      state.index = end + 2;
      continue;
    }
    break;
  }
}

function skipJsTriviaAt(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    if (/\s/.test(source[i]!)) {
      i += 1;
      continue;
    }
    const comment = skipJsComment(source, i);
    if (comment !== null) {
      i = comment;
      continue;
    }
    break;
  }
  return i;
}

function balancedEnd(
  masked: string,
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return masked.length;
}

function skipArrowExpressionBody(masked: string, start: number): number {
  let i = start;
  let depth = 0;
  while (i < masked.length) {
    const ch = masked[i]!;
    if (
      depth === 0 &&
      (ch === "," || ch === "}" || ch === "]" || ch === ";" || ch === ")")
    ) {
      return i;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    i += 1;
  }
  return i;
}

function startsKeyword(source: string, index: number, keyword: string): boolean {
  if (!source.startsWith(keyword, index)) return false;
  const next = source[index + keyword.length];
  return next === undefined || !/[A-Za-z0-9_$]/.test(next);
}

function arrowStartAt(source: string, masked: string, index: number): boolean {
  const ch = source[index];
  if (ch === "(") {
    const close = balancedEnd(masked, index, "(", ")");
    return source.startsWith("=>", skipJsTriviaAt(source, close));
  }
  const ident = IDENT_RE.exec(source.slice(index))?.[0];
  if (ident === undefined) return false;
  const after = skipJsTriviaAt(source, index + ident.length);
  return source.startsWith("=>", after);
}

function skipArrowFunction(state: ParserState, start: number): boolean {
  const { source, masked } = state;
  let arrowAfter: number;
  if (source[start] === "(") {
    const close = balancedEnd(masked, start, "(", ")");
    const arrow = skipJsTriviaAt(source, close);
    if (!source.startsWith("=>", arrow)) return false;
    arrowAfter = arrow + 2;
  } else {
    const ident = IDENT_RE.exec(source.slice(start))?.[0];
    if (ident === undefined) return false;
    const arrow = skipJsTriviaAt(source, start + ident.length);
    if (!source.startsWith("=>", arrow)) return false;
    arrowAfter = arrow + 2;
  }
  const bodyStart = skipJsTriviaAt(source, arrowAfter);
  state.index =
    source[bodyStart] === "{"
      ? balancedEnd(masked, bodyStart, "{", "}")
      : skipArrowExpressionBody(masked, bodyStart);
  return true;
}

function trySkipFunction(state: ParserState): boolean {
  const { source, masked } = state;
  let i = skipJsTriviaAt(source, state.index);
  if (startsKeyword(source, i, "async")) {
    const after = skipJsTriviaAt(source, i + "async".length);
    if (startsKeyword(source, after, "function")) {
      i = after;
    } else if (arrowStartAt(source, masked, after)) {
      return skipArrowFunction(state, after);
    } else {
      return false;
    }
  }
  if (startsKeyword(source, i, "function")) {
    let j = skipJsTriviaAt(source, i + "function".length);
    if (source[j] === "*") {
      j = skipJsTriviaAt(source, j + 1);
    }
    const name = IDENT_RE.exec(source.slice(j))?.[0];
    if (name !== undefined) j = skipJsTriviaAt(source, j + name.length);
    if (source[j] !== "(") return false;
    const afterParams = balancedEnd(masked, j, "(", ")");
    const bodyStart = skipJsTriviaAt(source, afterParams);
    if (source[bodyStart] !== "{") return false;
    state.index = balancedEnd(masked, bodyStart, "{", "}");
    return true;
  }
  if (arrowStartAt(source, masked, i)) {
    return skipArrowFunction(state, i);
  }
  return false;
}

function parseEscape(state: ParserState): string {
  const { source } = state;
  state.index += 1;
  const ch = source[state.index];
  if (ch === undefined) throw new StaticParseError(state.index, "Unterminated string escape.");
  state.index += 1;
  if (ch === "n") return "\n";
  if (ch === "r") return "\r";
  if (ch === "t") return "\t";
  if (ch === "b") return "\b";
  if (ch === "f") return "\f";
  if (ch === "v") return "\v";
  if (ch === "0") return "\0";
  if (ch === "\n" || ch === "\u2028" || ch === "\u2029") return "";
  if (ch === "\r") {
    if (source[state.index] === "\n") state.index += 1;
    return "";
  }
  if (ch === "x") {
    const hex = source.slice(state.index, state.index + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new StaticParseError(state.index, "Invalid hex escape.");
    state.index += 2;
    return String.fromCharCode(Number.parseInt(hex, 16));
  }
  if (ch === "u") {
    if (source[state.index] === "{") {
      const close = source.indexOf("}", state.index + 1);
      if (close === -1) throw new StaticParseError(state.index, "Invalid unicode escape.");
      const hex = source.slice(state.index + 1, close);
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw new StaticParseError(state.index, "Invalid unicode escape.");
      const code = Number.parseInt(hex, 16);
      state.index = close + 1;
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    const hex = source.slice(state.index, state.index + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new StaticParseError(state.index, "Invalid unicode escape.");
    state.index += 4;
    return String.fromCharCode(Number.parseInt(hex, 16));
  }
  return ch;
}

function parseString(state: ParserState): string {
  const { source } = state;
  const quote = source[state.index]!;
  state.index += 1;
  let value = "";
  while (state.index < source.length) {
    const ch = source[state.index]!;
    if (ch === quote) {
      state.index += 1;
      return value;
    }
    if (ch === "\n" || ch === "\r") throw new StaticParseError(state.index, "Unterminated string literal.");
    if (ch === "\\") {
      value += parseEscape(state);
      continue;
    }
    value += ch;
    state.index += 1;
  }
  throw new StaticParseError(state.index, "Unterminated string literal.");
}

function parseTemplate(state: ParserState): string {
  const { source } = state;
  state.index += 1;
  let value = "";
  while (state.index < source.length) {
    const ch = source[state.index]!;
    if (ch === "`") {
      state.index += 1;
      return value;
    }
    if (ch === "\\") {
      value += parseEscape(state);
      continue;
    }
    if (ch === "$" && source[state.index + 1] === "{") {
      throw new StaticParseError(state.index, "Template literals with interpolation are not statically analyzable.");
    }
    value += ch;
    state.index += 1;
  }
  throw new StaticParseError(state.index, "Unterminated template literal.");
}

function parseNumber(state: ParserState): number {
  const match = NUMBER_RE.exec(state.source.slice(state.index));
  if (match === null) throw new StaticParseError(state.index, "Expected a number.");
  const value = Number(match[0]);
  if (!Number.isFinite(value)) throw new StaticParseError(state.index, "Number is not finite.");
  state.index += match[0].length;
  return value;
}

function defineKey(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

function parseValue(state: ParserState): unknown {
  skipTrivia(state);
  const { source } = state;
  const start = state.index;
  const ch = source[state.index];
  if (ch === undefined) throw new StaticParseError(start, "Expected a static value.");
  if (trySkipFunction(state)) return STATIC_FUNCTION;
  if (ch === "'" || ch === '"') return parseString(state);
  if (ch === "`") return parseTemplate(state);
  if (ch === "[") {
    state.index += 1;
    const values: unknown[] = [];
    while (true) {
      skipTrivia(state);
      if (source[state.index] === "]") {
        state.index += 1;
        return values;
      }
      values.push(parseValue(state));
      skipTrivia(state);
      if (source[state.index] === ",") {
        state.index += 1;
        continue;
      }
      if (source[state.index] === "]") {
        state.index += 1;
        return values;
      }
      throw new StaticParseError(state.index, "Expected ',' or ']' in array.");
    }
  }
  if (ch === "{") {
    state.index += 1;
    const value: Record<string, unknown> = {};
    while (true) {
      skipTrivia(state);
      if (source[state.index] === "}") {
        state.index += 1;
        return value;
      }
      let key: string;
      const keyCh = source[state.index];
      if (keyCh === "'" || keyCh === '"') key = parseString(state);
      else if (keyCh !== undefined && /[0-9.]/.test(keyCh)) key = String(parseNumber(state));
      else {
        const match = IDENT_RE.exec(source.slice(state.index));
        if (match === null) throw new StaticParseError(state.index, "Expected a property name.");
        key = match[0];
        state.index += key.length;
      }
      skipTrivia(state);
      if (source[state.index] !== ":") throw new StaticParseError(state.index, "Static objects require key: value properties.");
      state.index += 1;
      const propertyValue = parseValue(state);
      defineKey(value, key, propertyValue);
      skipTrivia(state);
      if (source[state.index] === ",") {
        state.index += 1;
        continue;
      }
      if (source[state.index] === "}") {
        state.index += 1;
        return value;
      }
      throw new StaticParseError(state.index, "Expected ',' or '}' in object.");
    }
  }
  if (ch === "-") {
    state.index += 1;
    skipTrivia(state);
    return -parseNumber(state);
  }
  if (/[0-9]/.test(ch) || (ch === "." && source[state.index + 1] !== undefined && /[0-9]/.test(source[state.index + 1]!))) {
    return parseNumber(state);
  }
  const ident = IDENT_RE.exec(source.slice(state.index))?.[0];
  if (ident === "true") { state.index += 4; return true; }
  if (ident === "false") { state.index += 5; return false; }
  if (ident === "null") { state.index += 4; return null; }
  if (ident === "undefined") { state.index += 9; return undefined; }
  throw new StaticParseError(start, `Expected a static literal${ident ? `, found "${ident}"` : ""}.`);
}

export function parseStaticValue(
  source: string,
  start: number,
  masked?: string,
): unknown {
  const state: ParserState = {
    source,
    index: start,
    masked: masked ?? maskJavaScript(source),
  };
  return parseValue(state);
}

export function maskJavaScript(source: string): string {
  const chars = source.split("");
  const blank = (start: number, end: number): void => {
    for (let i = start; i < end; i += 1) {
      const ch = chars[i];
      if (ch !== "\n" && ch !== "\r") chars[i] = " ";
    }
  };
  const startAllowedBeforeRegex = (index: number): boolean => {
    let j = index - 1;
    while (j >= 0 && /\s/.test(source[j]!)) j -= 1;
    if (j < 0) return true;
    const prev = source[j]!;
    if ("(,=:[!&|?{};".includes(prev)) return true;
    if (/[A-Za-z_$]/.test(prev)) {
      let k = j;
      while (k >= 0 && /[A-Za-z0-9_$]/.test(source[k]!)) k -= 1;
      const word = source.slice(k + 1, j + 1);
      return ["return", "case", "throw", "typeof", "void", "delete", "in", "of", "new", "else", "do"].includes(word);
    }
    return false;
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const newline = source.indexOf("\n", i + 2);
      const end = newline === -1 ? source.length : newline;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? source.length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") j += 2;
        else if (source[j] === ch) { j += 1; break; }
        else if (source[j] === "\n" || source[j] === "\r") break;
        else j += 1;
      }
      blank(i, Math.min(j, source.length));
      i = j;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") j += 2;
        else if (source[j] === "`") { j += 1; break; }
        else j += 1;
      }
      blank(i, Math.min(j, source.length));
      i = j;
      continue;
    }
    if (ch === "/" && startAllowedBeforeRegex(i)) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length) {
        const c = source[j];
        if (c === "\\") j += 2;
        else if (c === "[") { inClass = true; j += 1; }
        else if (c === "]") { inClass = false; j += 1; }
        else if (c === "/" && !inClass) { j += 1; break; }
        else if (c === "\n" || c === "\r") break;
        else j += 1;
      }
      blank(i, Math.min(j, source.length));
      i = j;
      continue;
    }
    i += 1;
  }
  return chars.join("");
}

function buildDepths(masked: string): Int32Array {
  const depths = new Int32Array(masked.length + 1);
  let depth = 0;
  for (let i = 0; i < masked.length; i += 1) {
    depths[i] = depth;
    const ch = masked[i];
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
  }
  depths[masked.length] = depth;
  return depths;
}

export interface BindingInfo {
  readonly name: string;
  readonly initStart: number;
  readonly exportedDirect: boolean;
}

export interface TopLevelScan {
  readonly bindings: Map<string, BindingInfo>;
  readonly exportMap: Map<string, string>;
  readonly defaultStart: number | null;
}

export function scanTopLevel(js: string, masked: string): TopLevelScan {
  const depths = buildDepths(masked);
  const bindings = new Map<string, BindingInfo>();
  const exportMap = new Map<string, string>();
  let defaultStart: number | null = null;
  for (const match of masked.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) {
    if (depths[match.index] !== 0) continue;
    const name = match[1]!;
    const initStart = match.index + match[0].length;
    bindingSetOnce(bindings, { name, initStart, exportedDirect: /^export\b/.test(match[0]) });
  }
  for (const match of masked.matchAll(/export\s*\{([^{}]*)\}/g)) {
    if (depths[match.index] !== 0) continue;
    for (const part of (match[1] ?? "").split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const nameMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(trimmed);
      if (nameMatch === null) continue;
      const local = nameMatch[1]!;
      exportMap.set(local, nameMatch[2] ?? local);
    }
  }
  for (const match of masked.matchAll(/\bexport\s+default\b/g)) {
    if (depths[match.index] !== 0) continue;
    defaultStart = match.index + match[0].length;
    break;
  }
  return { bindings, exportMap, defaultStart };
}

function bindingSetOnce(bindings: Map<string, BindingInfo>, info: BindingInfo): void {
  if (!bindings.has(info.name)) bindings.set(info.name, info);
}

export function skipMaskedTrivia(masked: string, start: number): number {
  let i = start;
  while (i < masked.length && /\s/.test(masked[i]!)) i += 1;
  return i;
}

function expressionEnd(js: string, masked: string, start: number): number {
  let i = skipMaskedTrivia(masked, start);
  let depth = 0;
  while (i < js.length) {
    const ch = masked[i]!;
    if (depth === 0) {
      if (ch === ";" || ch === "," || ch === "\n" || ch === "\r") return i;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    i += 1;
  }
  return js.length;
}

export function defaultHasFetch(text: string): boolean {
  const open = text.indexOf("{");
  if (open === -1) return false;
  const trimmedStart = text.slice(0, open).trim();
  if (trimmedStart.length > 0 && !/^(?:(?:async\s+)?function\b|(?:async\s*)?\()/.test(trimmedStart)) return false;
  let depth = 0;
  let start = open + 1;
  const segments: string[] = [];
  let i = open + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') { i = skipJsString(text, i); continue; }
    if (ch === "`") { i = skipJsTemplate(text, i); continue; }
    const comment = skipJsComment(text, i);
    if (comment !== null) { i = comment; continue; }
    if (ch === "{" || ch === "(" || ch === "[") { depth += 1; i += 1; continue; }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (ch === "}" && depth === 0) { segments.push(text.slice(start, i)); break; }
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      segments.push(text.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  for (const rawSegment of segments) {
    let segment = rawSegment.trim();
    if (!segment || segment.startsWith("...")) continue;
    while (/^(?:async|get|set)\s+/.test(segment)) segment = segment.replace(/^(?:async|get|set)\s+/, "");
    if (segment.startsWith("*")) segment = segment.slice(1).trim();
    const key = /^(?:([A-Za-z_$][A-Za-z0-9_$]*)|"([^"]*)"|'([^']*)'|`([^`]*)`)/.exec(segment);
    if ((key?.[1] ?? key?.[2] ?? key?.[3] ?? key?.[4]) === "fetch") return true;
  }
  return false;
}

export function defaultSource(js: string, masked: string, scan: TopLevelScan): string | null {
  if (scan.defaultStart !== null) {
    const start = skipMaskedTrivia(masked, scan.defaultStart);
    const ident = IDENT_RE.exec(js.slice(start))?.[0];
    if (ident !== undefined) {
      const after = skipMaskedTrivia(masked, start + ident.length);
      const binding = scan.bindings.get(ident);
      if (binding && (after >= masked.length || /[;\r\n]/.test(masked[after] ?? ""))) {
        return js.slice(skipMaskedTrivia(masked, binding.initStart), expressionEnd(js, masked, binding.initStart));
      }
    }
    return js.slice(start, expressionEnd(js, masked, start));
  }
  for (const [local, exported] of scan.exportMap) {
    if (exported !== "default") continue;
    const binding = scan.bindings.get(local);
    if (binding) {
      return js.slice(skipMaskedTrivia(masked, binding.initStart), expressionEnd(js, masked, binding.initStart));
    }
  }
  return null;
}
