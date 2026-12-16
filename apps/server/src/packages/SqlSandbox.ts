import * as Predicate from "effect/Predicate";
import { ensurePackageTablesOnce } from "./schema.js";

export {
  packageBlobDelete,
  packageBlobDeleteOffloaded,
  packageBlobGet,
  packageBlobGetOffloaded,
  packageBlobList,
  packageBlobPut,
  packageBlobPutOffloaded,
  packageCacheDelete,
  packageCacheGet,
  packageCacheSet,
} from "./sql-sandbox-blobs.js";

const MAX_SQL_ROWS = 500;
const VALID_MACRO_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
const VALID_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export type SqlToken =
  | { readonly kind: "word"; readonly value: string; readonly upper: string; readonly start: number; readonly end: number }
  | { readonly kind: "quoted_ident" | "string" | "number" | "punct"; readonly value: string; readonly start: number; readonly end: number };

const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13);
const isDigit = (c: number) => c >= 48 && c <= 57;
const isHex = (c: number) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const isWordStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
const isWordPart = (c: number) => isWordStart(c) || isDigit(c) || c === 36;

function scanQuoted(sql: string, start: number, quote: string, errCode: string): { readonly value: string; readonly next: number } {
  const n = sql.length;
  let i = start + 1;
  let value = "";
  while (i < n) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        value += quote;
        i += 2;
        continue;
      }
      return { value, next: i + 1 };
    }
    value += sql[i]!;
    i += 1;
  }
  throw new Error(errCode);
}

export function tokenizeSqliteSql(sqlText: string): readonly SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = sqlText.length;
  let i = 0;

  while (i < n) {
    const ch = sqlText[i]!;
    const code = ch.charCodeAt(0);
    if (isSpace(code)) { i += 1; continue; }
    const next = sqlText[i + 1];

    if (ch === "-" && next === "-") {
      const nl = sqlText.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sqlText.indexOf("*/", i + 2);
      if (end < 0) throw new Error("sql_unclosed_comment");
      i = end + 2;
      continue;
    }
    if ((ch === "x" || ch === "X") && next === "'") {
      const end = sqlText.indexOf("'", i + 2);
      if (end < 0) throw new Error("sql_unclosed_string");
      tokens.push({ kind: "string", value: sqlText.slice(i + 2, end), start: i, end: end + 1 });
      i = end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const scanned = scanQuoted(sqlText, i, ch, ch === "'" ? "sql_unclosed_string" : "sql_unclosed_identifier");
      tokens.push({ kind: ch === "'" ? "string" : "quoted_ident", value: scanned.value, start: i, end: scanned.next });
      i = scanned.next;
      continue;
    }
    if (ch === "[") {
      const end = sqlText.indexOf("]", i + 1);
      if (end < 0) throw new Error("sql_unclosed_identifier");
      tokens.push({ kind: "quoted_ident", value: sqlText.slice(i + 1, end), start: i, end: end + 1 });
      i = end + 1;
      continue;
    }
    if (isDigit(code) || (ch === "." && next !== undefined && isDigit(next.charCodeAt(0)))) {
      const start = i;
      if (ch === "0" && (next === "x" || next === "X")) {
        i += 2;
        while (i < n && isHex(sqlText.charCodeAt(i))) i += 1;
      } else {
        while (i < n && isDigit(sqlText.charCodeAt(i))) i += 1;
        if (sqlText[i] === ".") { i += 1; while (i < n && isDigit(sqlText.charCodeAt(i))) i += 1; }
        if (sqlText[i] === "e" || sqlText[i] === "E") {
          const expIdx = i;
          i += 1;
          if (sqlText[i] === "+" || sqlText[i] === "-") i += 1;
          const digitStart = i;
          while (i < n && isDigit(sqlText.charCodeAt(i))) i += 1;
          if (i === digitStart) i = expIdx;
        }
      }
      tokens.push({ kind: "number", value: sqlText.slice(start, i), start, end: i });
      continue;
    }
    if (isWordStart(code)) {
      const start = i;
      i += 1;
      while (i < n && isWordPart(sqlText.charCodeAt(i))) i += 1;
      const value = sqlText.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase(), start, end: i });
      continue;
    }
    tokens.push({ kind: "punct", value: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

function splitSqliteStatements(script: string): readonly string[] {
  const tokens = tokenizeSqliteSql(script);
  const stmts: string[] = [];
  let sliceStart = 0;
  for (const tok of tokens) {
    if (tok.kind === "punct" && tok.value === ";") {
      const chunk = script.slice(sliceStart, tok.start).trim();
      if (chunk) stmts.push(chunk);
      sliceStart = tok.end;
    }
  }
  const tail = script.slice(sliceStart).trim();
  if (tail) stmts.push(tail);
  return stmts;
}

export function packageTablePrefix(packageId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < packageId.length; i += 1) {
    h ^= packageId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return `plg_${hex}_`;
}

export function expandPackageSqlMacros(packageId: string, query: string): string {
  const prefix = packageTablePrefix(packageId);
  return query.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_m, rawName: string) => {
    if (!VALID_MACRO_NAME_RE.test(rawName)) {
      throw new Error(`sql_invalid_table_macro:${rawName}`);
    }
    return `${prefix}${rawName}`;
  });
}

const FORBIDDEN_SQL_KEYWORDS = new Set([
  "ATTACH", "DETACH", "PRAGMA", "VACUUM", "REINDEX", "LOAD_EXTENSION",
  "TEMP", "TEMPORARY", "SAVEPOINT", "RELEASE", "BEGIN", "COMMIT", "ROLLBACK", "TRIGGER",
]);

const FORBIDDEN_SYSTEM_IDENT_RE =
  /^(?:tock_|sqlite_|_cf_|cf_|art_|pragma_|(?:oauth_clients|oauth_codes|oauth_tokens|pending_asks|pi_meta|pi_conversations|pi_entries|pi_conv_state)$)/i;

const ANY_PACKAGE_PREFIX_RE = /^plg_[0-9a-f]{8}_/i;
const ALLOWED_TABLE_VALUED_FNS = new Set(["JSON_EACH", "JSON_TREE"]);
const JOIN_MODIFIERS = new Set(["NATURAL", "LEFT", "RIGHT", "FULL", "INNER", "OUTER", "CROSS"]);
const JOIN_STARTERS = new Set([...JOIN_MODIFIERS, "JOIN"]);
const FROM_TERMINATORS = new Set([
  "WHERE", "GROUP", "HAVING", "WINDOW", "ORDER", "LIMIT", "OFFSET",
  "UNION", "INTERSECT", "EXCEPT", "SET", "VALUES", "RETURNING", "INTO",
]);
const FROM_POST_TABLE = new Set([...FROM_TERMINATORS, ...JOIN_STARTERS, "ON", "USING", "INDEXED", "NOT", "AS"]);

const isWord = (tok: SqlToken | undefined, upper: string): boolean =>
  tok !== undefined && tok.kind === "word" && tok.upper === upper;

const isWordIn = (tok: SqlToken | undefined, set: ReadonlySet<string>): boolean =>
  tok !== undefined && tok.kind === "word" && set.has(tok.upper);

const isPunct = (tok: SqlToken | undefined, value: string): boolean =>
  tok !== undefined && tok.kind === "punct" && tok.value === value;

const isIdent = (tok: SqlToken | undefined): tok is Extract<SqlToken, { kind: "word" | "quoted_ident" }> =>
  tok !== undefined && (tok.kind === "word" || tok.kind === "quoted_ident");

function findMatchingParen(tokens: readonly SqlToken[], openIdx: number, endIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < endIdx; i += 1) {
    if (isPunct(tokens[i], "(")) depth += 1;
    else if (isPunct(tokens[i], ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("sql_unbalanced_parentheses");
}

function collectCteNames(tokens: readonly SqlToken[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isWord(tokens[i], "WITH")) continue;
    let p = i + 1;
    if (isWord(tokens[p], "RECURSIVE")) p += 1;
    while (p < tokens.length) {
      const nameTok = tokens[p];
      if (!isIdent(nameTok)) break;
      p += 1;
      if (isPunct(tokens[p], "(")) p = findMatchingParen(tokens, p, tokens.length) + 1;
      if (!isWord(tokens[p], "AS")) break;
      p += 1;
      if (isWord(tokens[p], "NOT")) p += 1;
      if (isWord(tokens[p], "MATERIALIZED")) p += 1;
      if (!isPunct(tokens[p], "(")) break;
      names.add(nameTok.value.toLowerCase());
      p = findMatchingParen(tokens, p, tokens.length) + 1;
      if (!isPunct(tokens[p], ",")) break;
      p += 1;
    }
  }
  return names;
}

export function validateScopedPackageSql(packageId: string, expandedSql: string): void {
  const prefix = packageTablePrefix(packageId);
  const allTokens = tokenizeSqliteSql(expandedSql);
  if (allTokens.length === 0) throw new Error("sql_empty_query");

  const tokens = isPunct(allTokens[allTokens.length - 1], ";") ? allTokens.slice(0, -1) : allTokens;
  if (tokens.length === 0) throw new Error("sql_empty_query");

  for (const tok of tokens) {
    if (isPunct(tok, ";")) throw new Error("sql_multiple_statements_not_allowed");
    if (tok.kind === "word" && FORBIDDEN_SQL_KEYWORDS.has(tok.upper)) {
      throw new Error(`sql_forbidden_keyword:${tok.upper}`);
    }
    if (isIdent(tok)) {
      if (FORBIDDEN_SYSTEM_IDENT_RE.test(tok.value)) {
        throw new Error(`sql_forbidden_identifier:${tok.value}`);
      }
      if (ANY_PACKAGE_PREFIX_RE.test(tok.value) && !tok.value.startsWith(prefix)) {
        throw new Error(`sql_cross_package_table:${tok.value}`);
      }
    }
  }

  const cteNames = collectCteNames(tokens);

  const assertScopedName = (name: string, allowCte: boolean): void => {
    if (allowCte && cteNames.has(name.toLowerCase())) return;
    if (!name.startsWith(prefix)) {
      throw new Error(`sql_unscoped_table:${name} (use {{${name}}} or prefix with "${prefix}")`);
    }
  };

  const assertTableRefAt = (idx: number, allowCte: boolean): number => {
    const tok = tokens[idx];
    if (!isIdent(tok)) throw new Error("sql_invalid_table_reference");
    if (isPunct(tokens[idx + 1], ".")) {
      throw new Error(`sql_schema_qualifier_not_allowed:${tok.value}.${tokens[idx + 2]?.value ?? ""}`);
    }
    assertScopedName(tok.value, allowCte);
    return idx + 1;
  };

  const validateFromList = (startIdx: number, endIdx: number): void => {
    let p = startIdx;
    while (p < endIdx) {
      const tok = tokens[p]!;
      if (isPunct(tok, "(")) {
        const closeIdx = findMatchingParen(tokens, p, endIdx);
        const inner = tokens[p + 1];
        const isSubquery = inner?.kind === "word" && (inner.upper === "SELECT" || inner.upper === "VALUES" || inner.upper === "WITH");
        if (!isSubquery) validateFromList(p + 1, closeIdx);
        p = closeIdx + 1;
      } else if (isIdent(tok)) {
        if (isPunct(tokens[p + 1], ".")) {
          throw new Error(`sql_schema_qualifier_not_allowed:${tok.value}.${tokens[p + 2]?.value ?? ""}`);
        }
        if (isPunct(tokens[p + 1], "(")) {
          if (!(tok.kind === "word" && ALLOWED_TABLE_VALUED_FNS.has(tok.upper))) {
            assertScopedName(tok.value, false);
          }
          p = findMatchingParen(tokens, p + 1, endIdx) + 1;
        } else {
          assertScopedName(tok.value, true);
          p += 1;
        }
      } else {
        break;
      }

      if (p < endIdx && isWord(tokens[p], "AS")) {
        p += 2;
      } else if (
        p < endIdx &&
        (tokens[p]!.kind === "quoted_ident" || (tokens[p]!.kind === "word" && !isWordIn(tokens[p], FROM_POST_TABLE)))
      ) {
        p += 1;
      }

      if (p + 2 < endIdx && isWord(tokens[p], "INDEXED") && isWord(tokens[p + 1], "BY")) {
        p = assertTableRefAt(p + 2, false);
      } else if (p + 1 < endIdx && isWord(tokens[p], "NOT") && isWord(tokens[p + 1], "INDEXED")) {
        p += 2;
      }

      while (p < endIdx) {
        if (isWord(tokens[p], "ON")) {
          p += 1;
          let depth = 0;
          while (p < endIdx) {
            const cur = tokens[p]!;
            if (isPunct(cur, "(")) depth += 1;
            else if (isPunct(cur, ")")) {
              if (depth === 0) break;
              depth -= 1;
            } else if (depth === 0) {
              if (isPunct(cur, ",")) break;
              if (cur.kind === "word" && (FROM_TERMINATORS.has(cur.upper) || JOIN_STARTERS.has(cur.upper))) break;
            }
            p += 1;
          }
          continue;
        }
        if (isWord(tokens[p], "USING") && isPunct(tokens[p + 1], "(")) {
          p = findMatchingParen(tokens, p + 1, endIdx) + 1;
          continue;
        }
        break;
      }

      if (p >= endIdx) break;
      if (isPunct(tokens[p], ",")) {
        p += 1;
        continue;
      }
      if (isWordIn(tokens[p], JOIN_STARTERS)) {
        while (p < endIdx && isWordIn(tokens[p], JOIN_MODIFIERS)) p += 1;
        if (p < endIdx && isWord(tokens[p], "JOIN")) {
          p += 1;
          continue;
        }
      }
      break;
    }
  };

  const dmlFromIndices = new Set<number>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "word") continue;

    if (tok.upper === "DELETE" && isWord(tokens[i + 1], "FROM")) {
      dmlFromIndices.add(i + 1);
      let p = assertTableRefAt(i + 2, false);
      if (isWord(tokens[p], "AS")) p += 2;
      if (isWord(tokens[p], "INDEXED") && isWord(tokens[p + 1], "BY")) assertTableRefAt(p + 2, false);
      continue;
    }
    if (tok.upper === "INTO" || tok.upper === "REFERENCES") {
      assertTableRefAt(i + 1, false);
      continue;
    }
    if (tok.upper === "UPDATE") {
      if (isWord(tokens[i - 1], "ON") || isWord(tokens[i - 1], "DO")) continue;
      const p = isWord(tokens[i + 1], "OR") && i + 2 < tokens.length ? i + 3 : i + 1;
      assertTableRefAt(p, false);
      continue;
    }
    if ((tok.upper === "ALTER" && isWord(tokens[i + 1], "TABLE")) || (tok.upper === "RENAME" && isWord(tokens[i + 1], "TO"))) {
      assertTableRefAt(i + 2, false);
      continue;
    }
    if (
      tok.upper === "DROP" &&
      (isWord(tokens[i + 1], "TABLE") || isWord(tokens[i + 1], "VIEW") || isWord(tokens[i + 1], "INDEX"))
    ) {
      const p = isWord(tokens[i + 2], "IF") && isWord(tokens[i + 3], "EXISTS") ? i + 4 : i + 2;
      assertTableRefAt(p, false);
      continue;
    }
    if (tok.upper === "CREATE") {
      let p = i + 1;
      const skipIfNotExists = () => {
        if (isWord(tokens[p], "IF") && isWord(tokens[p + 1], "NOT") && isWord(tokens[p + 2], "EXISTS")) p += 3;
      };
      if (isWord(tokens[p], "VIRTUAL") && isWord(tokens[p + 1], "TABLE")) {
        p += 2;
        skipIfNotExists();
        p = assertTableRefAt(p, false);
        if (isWord(tokens[p], "USING") && isPunct(tokens[p + 2], "(")) {
          const closeIdx = findMatchingParen(tokens, p + 2, tokens.length);
          for (let k = p + 3; k < closeIdx; k += 1) {
            if (!isWord(tokens[k], "CONTENT") || !isPunct(tokens[k + 1], "=")) continue;
            const valTok = tokens[k + 2];
            if (!valTok) continue;
            if (isPunct(tokens[k + 3], ".")) {
              throw new Error(`sql_schema_qualifier_not_allowed:${valTok.value}.${tokens[k + 4]?.value ?? ""}`);
            }
            if (isIdent(valTok) || valTok.kind === "string") {
              const target = valTok.value.trim();
              if (!target) continue;
              if (FORBIDDEN_SYSTEM_IDENT_RE.test(target)) throw new Error(`sql_forbidden_identifier:${target}`);
              if (!target.startsWith(prefix)) throw new Error(`sql_unscoped_fts_content:${target}`);
            }
          }
        }
      } else if (isWord(tokens[p], "TABLE") || isWord(tokens[p], "VIEW")) {
        p += 1;
        skipIfNotExists();
        assertTableRefAt(p, false);
      } else if (isWord(tokens[p], "INDEX") || (isWord(tokens[p], "UNIQUE") && isWord(tokens[p + 1], "INDEX"))) {
        p += isWord(tokens[p], "UNIQUE") ? 2 : 1;
        skipIfNotExists();
        p = assertTableRefAt(p, false);
        if (!isWord(tokens[p], "ON")) throw new Error("sql_invalid_index_definition");
        assertTableRefAt(p + 1, false);
      }
      continue;
    }
    if ((tok.upper === "FROM" && !dmlFromIndices.has(i)) || tok.upper === "JOIN") {
      validateFromList(i + 1, tokens.length);
    }
  }
}

export interface PackageSqlExecResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly truncated: boolean;
}

export function execPackageSql(
  sql: SqlStorage,
  packageId: string,
  query: string,
  bindings: readonly unknown[] = [],
): PackageSqlExecResult {
  ensurePackageTablesOnce(sql);
  const expanded = expandPackageSqlMacros(packageId, query);
  validateScopedPackageSql(packageId, expanded);
  const safeBindings = bindings.map((v) => (v === undefined ? null : Predicate.isBoolean(v) ? (v ? 1 : 0) : v));
  const cursor = sql.exec(expanded, ...safeBindings);
  const rows: Record<string, unknown>[] = [];
  let truncated = false;
  for (const row of cursor) {
    if (rows.length >= MAX_SQL_ROWS) {
      truncated = true;
      break;
    }
    rows.push(row as Record<string, unknown>);
  }
  return { rows, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten, truncated };
}

export interface PackageSqlMigration {
  readonly id: string;
  readonly sql: string;
}

export function migratePackageSql(
  sql: SqlStorage,
  packageId: string,
  migrations: readonly PackageSqlMigration[],
  nowMs = 0,
): { readonly applied: readonly string[] } {
  ensurePackageTablesOnce(sql);
  const existing = sql
    .exec<{ migration_id: string }>(`SELECT migration_id FROM tock_package_migrations WHERE package_id = ?`, packageId)
    .toArray();
  const appliedSet = new Set<string>(existing.map((r) => String(r.migration_id)));
  const applied: string[] = [];

  for (const step of migrations) {
    const id = step.id.trim();
    if (!id) throw new Error("sql_migration_id_required");
    if (appliedSet.has(id)) continue;
    for (const stmt of splitSqliteStatements(step.sql)) {
      execPackageSql(sql, packageId, stmt, []);
    }
    sql.exec(
      `INSERT OR IGNORE INTO tock_package_migrations (package_id, migration_id, applied_at) VALUES (?, ?, ?)`,
      packageId, id, nowMs,
    );
    appliedSet.add(id);
    applied.push(id);
  }

  return { applied };
}

export function dropPackageTables(sql: SqlStorage, packageId: string): { readonly dropped: readonly string[] } {
  ensurePackageTablesOnce(sql);
  const prefix = packageTablePrefix(packageId);
  const dropped: string[] = [];

  const viewsAndVirtual = sql
    .exec<{ type: string; name: string; sql: string | null }>(
      `SELECT type, name, sql FROM sqlite_master WHERE type IN ('view', 'table') ORDER BY CASE type WHEN 'view' THEN 0 ELSE 1 END, name ASC`,
    )
    .toArray();
  for (const obj of viewsAndVirtual) {
    const name = String(obj.name);
    if (!name.startsWith(prefix) || !VALID_SQL_IDENT_RE.test(name)) continue;
    if (obj.type === "view") {
      sql.exec(`DROP VIEW IF EXISTS "${name}"`);
      dropped.push(name);
    } else if (typeof obj.sql === "string" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(obj.sql)) {
      sql.exec(`DROP TABLE IF EXISTS "${name}"`);
      dropped.push(name);
    }
  }

  const remainingTables = sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`).toArray();
  for (const row of remainingTables) {
    const name = String(row.name);
    if (!name.startsWith(prefix) || !VALID_SQL_IDENT_RE.test(name)) continue;
    sql.exec(`DROP TABLE IF EXISTS "${name}"`);
    dropped.push(name);
  }

  sql.exec(`DELETE FROM tock_package_migrations WHERE package_id = ?`, packageId);
  sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ?`, packageId);
  sql.exec(`DELETE FROM tock_package_blobs WHERE package_id = ?`, packageId);
  return { dropped };
}
