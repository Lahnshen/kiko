/** CSS policy normalization and external URL checks kept separate from bundle validation. */

function decodeCssEscape(css: string, index: number): { readonly char: string; readonly end: number } {
  const next = css[index + 1];
  if (next === undefined) return { char: "", end: index + 1 };
  if (/[0-9a-fA-F]/.test(next)) {
    let cursor = index + 1;
    let hex = "";
    while (cursor < css.length && hex.length < 6 && /[0-9a-fA-F]/.test(css[cursor]!)) {
      hex += css[cursor];
      cursor += 1;
    }
    if (css[cursor] === "\r" && css[cursor + 1] === "\n") cursor += 2;
    else if (css[cursor] === " " || css[cursor] === "\t" || css[cursor] === "\n" || css[cursor] === "\f" || css[cursor] === "\r") cursor += 1;
    const code = Number.parseInt(hex, 16);
    return {
      char: !Number.isFinite(code) || code === 0 || code > 0x10ffff ? "\uFFFD" : String.fromCodePoint(code),
      end: cursor,
    };
  }
  return { char: next === "\n" ? "" : next, end: index + 2 };
}

/** Decodes CSS escapes and strips comments outside strings so policy checks see real tokens. */
export function normalizeCssForPolicy(css: string): string {
  let output = "";
  let quote: string | null = null;
  let index = 0;
  while (index < css.length) {
    const ch = css[index]!;
    if (quote !== null) {
      if (ch === "\\") {
        const decoded = decodeCssEscape(css, index);
        output += decoded.char;
        index = decoded.end;
        continue;
      }
      output += ch;
      if (ch === quote) quote = null;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      output += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && css[index + 1] === "*") {
      const close = css.indexOf("*/", index + 2);
      index = close === -1 ? css.length : close + 2;
      continue;
    }
    if (ch === "\\") {
      const decoded = decodeCssEscape(css, index);
      output += decoded.char;
      index = decoded.end;
      continue;
    }
    output += ch;
    index += 1;
  }
  return output;
}

function isExternalCssUrl(raw: string): boolean {
  const normalized = raw.replace(/[\u0000-\u0020\u007f]+/g, "").replace(/\\/g, "/").toLowerCase();
  return /^(?:https?:)?\/\//.test(normalized);
}

/** Finds external url()/image-set() URLs while ignoring string literals outside those functions. */
export function cssHasExternalUrl(css: string): boolean {
  const lower = css.toLowerCase();
  let index = 0;
  while (index < css.length) {
    const ch = css[index]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      index += 1;
      while (index < css.length) {
        if (css[index] === "\\") { index += 2; continue; }
        if (css[index] === quote) { index += 1; break; }
        index += 1;
      }
      continue;
    }
    if (lower.startsWith("url(", index)) {
      index += 4;
      while (index < css.length && /\s/.test(css[index]!)) index += 1;
      let value = "";
      const quote = css[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        while (index < css.length && css[index] !== quote) {
          if (css[index] === "\\" && index + 1 < css.length) {
            value += css[index + 1];
            index += 2;
            continue;
          }
          value += css[index];
          index += 1;
        }
        if (css[index] === quote) index += 1;
      } else {
        while (index < css.length && css[index] !== ")") {
          value += css[index];
          index += 1;
        }
      }
      if (isExternalCssUrl(value)) return true;
      continue;
    }
    const imageSetPrefix = lower.startsWith("image-set(", index)
      ? "image-set("
      : lower.startsWith("-webkit-image-set(", index)
        ? "-webkit-image-set("
        : null;
    if (imageSetPrefix !== null) {
      let depth = 0;
      let cursor = index;
      while (cursor < css.length) {
        const current = css[cursor]!;
        if (current === "\\") { cursor += 2; continue; }
        if (current === "(") depth += 1;
        else if (current === ")") {
          depth -= 1;
          cursor += 1;
          if (depth === 0) break;
          continue;
        }
        cursor += 1;
      }
      const inner = css.slice(index, cursor);
      if (/https?:\/\//i.test(inner) || /(?:^|[\s,"'(])\/\//.test(inner)) return true;
      index = cursor;
      continue;
    }
    index += 1;
  }
  return false;
}

