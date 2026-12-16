import type { SqlToken } from "../packages/SqlSandbox.js";

export interface MemoryExecOutcome {
  readonly rows: readonly Record<string, SqlStorageValue>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface BindingState {
  cursor: number;
  readonly bindings: readonly SqlStorageValue[];
}

export function isPunct(token: SqlToken | undefined, value: string): boolean {
  return token !== undefined && token.kind === "punct" && token.value === value;
}

export function isWord(token: SqlToken | undefined, upper: string): boolean {
  return token !== undefined && token.kind === "word" && token.upper === upper;
}

export function identName(token: SqlToken | undefined): string | null {
  if (!token) return null;
  if (token.kind === "word" || token.kind === "quoted_ident") return token.value.toLowerCase();
  return null;
}

export function matchingParen(tokens: readonly SqlToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (isPunct(tok, "(")) depth += 1;
    else if (isPunct(tok, ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length;
}

export function parseIdentList(tokens: readonly SqlToken[]): string[] {
  const names: string[] = [];
  for (const part of splitTopLevelCommas(tokens)) {
    const name = identName(part[0]);
    if (name) names.push(name);
  }
  return names;
}

export function findWord(tokens: readonly SqlToken[], upper: string, from: number): number {
  for (let i = from; i < tokens.length; i += 1) {
    if (isWord(tokens[i], upper)) return i;
  }
  return -1;
}

export function findTopLevelWord(tokens: readonly SqlToken[], upper: string, from: number): number {
  let depth = 0;
  for (let i = from; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (isPunct(tok, "(")) depth += 1;
    else if (isPunct(tok, ")")) depth -= 1;
    else if (depth === 0 && isWord(tok, upper)) return i;
  }
  return -1;
}

export function splitTopLevelCommas(tokens: readonly SqlToken[]): Array<readonly SqlToken[]> {
  const parts: Array<readonly SqlToken[]> = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (isPunct(tok, "(")) depth += 1;
    else if (isPunct(tok, ")")) depth -= 1;
    else if (depth === 0 && isPunct(tok, ",")) {
      parts.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(tokens.slice(start));
  return parts;
}

export function splitAlias(tokens: readonly SqlToken[]): {
  readonly exprTokens: readonly SqlToken[];
  readonly alias?: string;
} {
  let depth = 0;
  for (let i = tokens.length - 2; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (isPunct(tok, ")")) depth += 1;
    else if (isPunct(tok, "(")) depth -= 1;
    else if (depth === 0 && isWord(tok, "AS")) {
      const alias = identName(tokens[i + 1]);
      return alias
        ? { exprTokens: tokens.slice(0, i), alias }
        : { exprTokens: tokens.slice(0, i) };
    }
  }
  return { exprTokens: tokens };
}

export function evalSimpleExpr(tokens: readonly SqlToken[], state: BindingState): SqlStorageValue {
  if (tokens.length === 0) return null;
  const first = tokens[0]!;
  if (isPunct(first, "?")) {
    const value = state.bindings[state.cursor] ?? null;
    state.cursor += 1;
    return value as SqlStorageValue;
  }
  if (isPunct(first, "-") && tokens[1]?.kind === "number") {
    const num = Number(tokens[1].value);
    return Number.isFinite(num) ? -num : null;
  }
  if (first.kind === "number") {
    const num = Number(first.value);
    return Number.isFinite(num) ? num : null;
  }
  if (first.kind === "string") return first.value;
  if (isWord(first, "NULL")) return null;
  if (isWord(first, "TRUE")) return 1;
  if (isWord(first, "FALSE")) return 0;
  if (first.kind === "word" || first.kind === "quoted_ident") {
    return first.value;
  }
  return null;
}

export function evalConflictExpr(
  tokens: readonly SqlToken[],
  newRow: Record<string, SqlStorageValue>,
  oldRow: Record<string, SqlStorageValue>,
  state: BindingState,
): SqlStorageValue {
  if (
    tokens.length === 3 &&
    tokens[0]?.kind === "word" &&
    tokens[0].upper === "EXCLUDED" &&
    isPunct(tokens[1], ".") &&
    tokens[2]
  ) {
    const col = identName(tokens[2]);
    return col ? (newRow[col] ?? null) : null;
  }
  if (tokens.length === 1 && tokens[0] && (tokens[0].kind === "word" || tokens[0].kind === "quoted_ident")) {
    const col = identName(tokens[0]);
    if (col && col in oldRow) return oldRow[col] ?? null;
  }
  return evalSimpleExpr(tokens, state);
}

export function evalWhere(
  tokens: readonly SqlToken[],
  row: Record<string, SqlStorageValue>,
  state: BindingState,
): boolean {
  if (tokens.length === 0) return true;
  const conditions: Array<readonly SqlToken[]> = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (isPunct(tok, "(")) depth += 1;
    else if (isPunct(tok, ")")) depth -= 1;
    else if (depth === 0 && isWord(tok, "AND")) {
      conditions.push(tokens.slice(start, i));
      start = i + 1;
    }
  }
  conditions.push(tokens.slice(start));
  for (const condition of conditions) {
    if (!evalCondition(condition, row, state)) return false;
  }
  return true;
}

function evalCondition(
  tokens: readonly SqlToken[],
  row: Record<string, SqlStorageValue>,
  state: BindingState,
): boolean {
  let inner = tokens;
  if (isPunct(inner[0], "(") && isPunct(inner[inner.length - 1], ")")) {
    inner = inner.slice(1, -1);
  }
  let p = 0;
  let left: SqlStorageValue;
  const first = inner[0];
  if (first && (first.kind === "word" || first.kind === "quoted_ident")) {
    const col = identName(first);
    if (isPunct(inner[1], ".") && inner[2]) {
      const col2 = identName(inner[2]);
      left = col2 ? (row[col2] ?? null) : null;
      p = 3;
    } else {
      left = col ? (row[col] ?? null) : null;
      p = 1;
    }
  } else {
    left = evalSimpleExpr([first!].filter(Boolean), state);
    p = 1;
  }
  const opTok = inner[p];
  if (isWord(opTok, "IS")) {
    p += 1;
    let negate = false;
    if (isWord(inner[p], "NOT")) {
      negate = true;
      p += 1;
    }
    const isNull = isWord(inner[p], "NULL");
    const result = isNull ? left === null : left === evalSimpleExpr(inner.slice(p + 1), state);
    return negate ? !result : result;
  }
  if (!opTok || opTok.kind !== "punct") return true;
  const op = opTok.value;
  if (op === "=" || op === "==" || op === "!=" || op === "<>" || op === "<" || op === ">" || op === "<=" || op === ">=") {
    const right = evalSimpleExpr(inner.slice(p + 1), state);
    if (op === "=" || op === "==") return left === right;
    if (op === "!=" || op === "<>") return left !== right;
    const l = typeof left === "number" ? left : Number(left);
    const r = typeof right === "number" ? right : Number(right);
    if (!Number.isFinite(l) || !Number.isFinite(r)) return false;
    if (op === "<") return l < r;
    if (op === ">") return l > r;
    if (op === "<=") return l <= r;
    return l >= r;
  }
  return true;
}
