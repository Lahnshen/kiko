import {
  tokenizeSqliteSql,
  type SqlToken,
} from "../packages/SqlSandbox.js";
import {
  evalConflictExpr,
  evalSimpleExpr,
  evalWhere,
  findTopLevelWord,
  findWord,
  identName,
  isPunct,
  isWord,
  matchingParen,
  parseIdentList,
  splitAlias,
  splitTopLevelCommas,
  type BindingState,
  type MemoryExecOutcome,
} from "./runner-memory-sql-eval.js";

export function createInMemorySqlStorage(): SqlStorage {
  return new InMemorySqlStorage() as unknown as SqlStorage;
}

// In-memory SQL subset used by verifySlateBackend so migrations and smoke routes run on an
// isolated database without touching a live actor's durable storage.
class InMemorySqlStorage {
  private readonly tables = new Map<string, { columns: string[]; rows: Array<Record<string, SqlStorageValue>> }>();
  private readonly indexes = new Set<string>();

  exec(
    query: string,
    ...bindings: SqlStorageValue[]
  ): SqlStorageCursor<Record<string, SqlStorageValue>> {
    const tokens = tokenizeSqliteSql(query);
    const statement = tokens.length > 0 && isPunct(tokens[tokens.length - 1], ";")
      ? tokens.slice(0, -1)
      : tokens;
    if (statement.length === 0) {
      return this.cursor([], 0, 0);
    }
    const bindingState = { cursor: 0, bindings };
    const first = statement[0];
    const keyword = first !== undefined && first.kind === "word" ? first.upper : "";
    let outcome: MemoryExecOutcome;
    if (keyword === "CREATE") {
      outcome = this.execCreate(statement);
    } else if (keyword === "DROP") {
      outcome = this.execDrop(statement);
    } else if (keyword === "INSERT") {
      outcome = this.execInsert(statement, bindingState);
    } else if (keyword === "SELECT") {
      outcome = this.execSelect(statement, bindingState);
    } else if (keyword === "UPDATE") {
      outcome = this.execUpdate(statement, bindingState);
    } else if (keyword === "DELETE") {
      outcome = this.execDelete(statement, bindingState);
    } else if (keyword === "ALTER" || keyword === "BEGIN" || keyword === "COMMIT" || keyword === "ROLLBACK") {
      outcome = { rows: [], rowsRead: 0, rowsWritten: 0 };
    } else {
      throw new Error(`in_memory_sql_unsupported:${keyword || "<empty>"}`);
    }
    return this.cursor(outcome.rows, outcome.rowsRead, outcome.rowsWritten);
  }

  private cursor(
    rows: readonly Record<string, SqlStorageValue>[],
    rowsRead: number,
    rowsWritten: number,
  ): SqlStorageCursor<Record<string, SqlStorageValue>> {
    const list = [...rows];
    return {
      columnNames: list[0] ? Object.keys(list[0]) : [],
      rowsRead,
      rowsWritten,
      toArray: () => [...list],
      one: () => {
        if (list.length !== 1) throw new Error("expected_one_row");
        return list[0]!;
      },
      raw: () => list.map((row) => Object.values(row)),
      [Symbol.iterator]: () => list[Symbol.iterator](),
    } as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;
  }

  private table(name: string): { columns: string[]; rows: Array<Record<string, SqlStorageValue>> } {
    const existing = this.tables.get(name);
    if (!existing) throw new Error(`in_memory_sql_no_such_table:${name}`);
    return existing;
  }

  private execCreate(tokens: readonly SqlToken[]): MemoryExecOutcome {
    let p = 1;
    if (isWord(tokens[p], "VIRTUAL")) p += 1;
    const kind = tokens[p];
    if (isWord(kind, "TABLE")) {
      p += 1;
      if (isWord(tokens[p], "IF") && isWord(tokens[p + 1], "NOT") && isWord(tokens[p + 2], "EXISTS")) p += 3;
      const nameTok = tokens[p];
      const name = identName(nameTok);
      if (!name) throw new Error("in_memory_sql_invalid_create_table");
      const open = tokens[p + 1];
      if (!isPunct(open, "(")) {
        if (!this.tables.has(name)) this.tables.set(name, { columns: [], rows: [] });
        return { rows: [], rowsRead: 0, rowsWritten: 0 };
      }
      if (this.tables.has(name)) return { rows: [], rowsRead: 0, rowsWritten: 0 };
      const closeIdx = matchingParen(tokens, p + 1);
      const columnTokens: Array<readonly SqlToken[]> = [];
      let start = p + 2;
      let depth = 0;
      for (let i = p + 2; i < closeIdx; i += 1) {
        const tok = tokens[i]!;
        if (isPunct(tok, "(")) depth += 1;
        else if (isPunct(tok, ")")) depth -= 1;
        else if (depth === 0 && isPunct(tok, ",")) {
          columnTokens.push(tokens.slice(start, i));
          start = i + 1;
        }
      }
      if (start < closeIdx) columnTokens.push(tokens.slice(start, closeIdx));
      const columns: string[] = [];
      for (const def of columnTokens) {
        const first = def[0];
        if (!first) continue;
        if (
          first.kind === "word" &&
          ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"].includes(first.upper)
        ) {
          continue;
        }
        const col = identName(first);
        if (col) columns.push(col);
      }
      this.tables.set(name, { columns, rows: [] });
      return { rows: [], rowsRead: 0, rowsWritten: 0 };
    }
    if (isWord(kind, "INDEX") || isWord(kind, "UNIQUE")) {
      let idx = 1;
      if (isWord(tokens[idx], "UNIQUE")) idx += 1;
      if (isWord(tokens[idx], "INDEX")) idx += 1;
      if (isWord(tokens[idx], "IF") && isWord(tokens[idx + 1], "NOT") && isWord(tokens[idx + 2], "EXISTS")) idx += 3;
      const indexName = identName(tokens[idx]);
      if (indexName) this.indexes.add(indexName);
      return { rows: [], rowsRead: 0, rowsWritten: 0 };
    }
    return { rows: [], rowsRead: 0, rowsWritten: 0 };
  }

  private execDrop(tokens: readonly SqlToken[]): MemoryExecOutcome {
    let p = 1;
    if (isWord(tokens[p], "TABLE") || isWord(tokens[p], "VIEW")) p += 1;
    if (isWord(tokens[p], "IF") && isWord(tokens[p + 1], "EXISTS")) p += 2;
    const name = identName(tokens[p]);
    if (name) this.tables.delete(name);
    return { rows: [], rowsRead: 0, rowsWritten: 0 };
  }

  private execInsert(tokens: readonly SqlToken[], bindingState: BindingState): MemoryExecOutcome {
    let p = 1;
    let ignoreConflict = false;
    let replaceConflict = false;
    if (isWord(tokens[p], "OR")) {
      const mode = tokens[p + 1];
      if (isWord(mode, "IGNORE")) ignoreConflict = true;
      if (isWord(mode, "REPLACE")) replaceConflict = true;
      p += 2;
    }
    if (!isWord(tokens[p], "INTO")) throw new Error("in_memory_sql_invalid_insert");
    p += 1;
    const tableName = identName(tokens[p]);
    if (!tableName) throw new Error("in_memory_sql_invalid_insert_table");
    p += 1;
    const table = this.table(tableName);

    let columns: string[];
    if (isPunct(tokens[p], "(")) {
      const closeIdx = matchingParen(tokens, p);
      columns = parseIdentList(tokens.slice(p + 1, closeIdx));
      p = closeIdx + 1;
    } else {
      columns = table.columns;
    }
    if (!isWord(tokens[p], "VALUES")) {
      return { rows: [], rowsRead: 0, rowsWritten: 0 };
    }
    p += 1;

    const groups: Array<Array<SqlStorageValue>> = [];
    while (p < tokens.length && isPunct(tokens[p], "(")) {
      const closeIdx = matchingParen(tokens, p);
      const values: Array<SqlStorageValue> = [];
      let cursor = p + 1;
      let exprStart = cursor;
      let depth = 0;
      for (let i = cursor; i <= closeIdx; i += 1) {
        const tok = tokens[i];
        const boundary =
          i === closeIdx ||
          (depth === 0 && tok !== undefined && isPunct(tok, ","));
        if (boundary) {
          values.push(evalSimpleExpr(tokens.slice(exprStart, i), bindingState));
          exprStart = i + 1;
        } else if (tok && isPunct(tok, "(")) {
          depth += 1;
        } else if (tok && isPunct(tok, ")")) {
          depth -= 1;
        }
      }
      groups.push(values);
      p = closeIdx + 1;
      if (isPunct(tokens[p], ",")) p += 1;
      else break;
    }

    const conflictAssignments: Array<{ column: string; expr: readonly SqlToken[] }> = [];
    let conflictColumn: string | null = null;
    const onIdx = findWord(tokens, "ON", p);
    if (onIdx >= 0 && isWord(tokens[onIdx + 1], "CONFLICT")) {
      let q = onIdx + 2;
      if (isPunct(tokens[q], "(")) {
        const closeIdx = matchingParen(tokens, q);
        conflictColumn = parseIdentList(tokens.slice(q + 1, closeIdx))[0] ?? null;
        q = closeIdx + 1;
      }
      const doIdx = findWord(tokens, "DO", q);
      if (doIdx >= 0 && isWord(tokens[doIdx + 1], "UPDATE") && isWord(tokens[doIdx + 2], "SET")) {
        const r = doIdx + 3;
        let exprStart = r;
        let depth = 0;
        const pushAssignment = (end: number) => {
          const slice = tokens.slice(exprStart, end);
          const eqIdx = slice.findIndex((tok) => isPunct(tok, "="));
          if (eqIdx > 0) {
            const col = identName(slice[0]);
            if (col) {
              conflictAssignments.push({ column: col, expr: slice.slice(eqIdx + 1) });
            }
          }
        };
        for (let i = r; i <= tokens.length; i += 1) {
          const tok = tokens[i];
          const end = i === tokens.length;
          if (end || (depth === 0 && tok !== undefined && isPunct(tok, ","))) {
            pushAssignment(i);
            exprStart = i + 1;
            if (end) break;
          } else if (tok && isPunct(tok, "(")) depth += 1;
          else if (tok && isPunct(tok, ")")) depth -= 1;
        }
      }
    }

    let written = 0;
    for (const group of groups) {
      const row: Record<string, SqlStorageValue> = {};
      for (const col of table.columns) row[col] = null;
      for (let i = 0; i < columns.length; i += 1) {
        const col = columns[i];
        if (!col) continue;
        row[col] = group[i] ?? null;
      }
      const keyCol = conflictColumn ?? table.columns[0] ?? "id";
      const existingIdx = table.rows.findIndex((existing) => existing[keyCol] === row[keyCol]);
      if (existingIdx >= 0) {
        if (ignoreConflict) continue;
        if (conflictAssignments.length > 0) {
          const existing = table.rows[existingIdx]!;
          for (const assignment of conflictAssignments) {
            existing[assignment.column] = evalConflictExpr(
              assignment.expr,
              row,
              existing,
              bindingState,
            );
          }
          written += 1;
          continue;
        }
        if (replaceConflict) {
          table.rows[existingIdx] = row;
          written += 1;
          continue;
        }
        continue;
      }
      table.rows.push(row);
      written += 1;
    }
    return { rows: [], rowsRead: 0, rowsWritten: written };
  }

  private execSelect(tokens: readonly SqlToken[], bindingState: BindingState): MemoryExecOutcome {
    const fromIdx = findTopLevelWord(tokens, "FROM", 1);
    const projectionTokens = tokens.slice(1, fromIdx < 0 ? tokens.length : fromIdx);
    if (fromIdx < 0) {
      const row: Record<string, SqlStorageValue> = {};
      const expr = projectionTokens;
      let start = 0;
      for (let i = 0; i <= expr.length; i += 1) {
        if (i === expr.length || isPunct(expr[i], ",")) {
          const item = expr.slice(start, i);
          const { exprTokens, alias } = splitAlias(item);
          const value = evalSimpleExpr(exprTokens, bindingState);
          row[alias ?? (identName(exprTokens[0]) ?? String(Object.keys(row).length + 1))] = value;
          start = i + 1;
        }
      }
      return { rows: [row], rowsRead: 1, rowsWritten: 0 };
    }
    const tableTok = tokens[fromIdx + 1];
    const tableName = identName(tableTok);
    if (!tableName) throw new Error("in_memory_sql_invalid_select");
    const whereIdx = findTopLevelWord(tokens, "WHERE", fromIdx + 2);
    const orderIdx = findTopLevelWord(tokens, "ORDER", fromIdx + 2);
    const limitIdx = findTopLevelWord(tokens, "LIMIT", fromIdx + 2);
    const clauseEnd = (start: number): number => {
      let end = tokens.length;
      for (const idx of [whereIdx, orderIdx, limitIdx]) {
        if (idx >= start && idx < end) end = idx;
      }
      return end;
    };

    let sourceRows: Array<Record<string, SqlStorageValue>>;
    if (tableName === "sqlite_master" || tableName === "sqlite_schema") {
      sourceRows = [];
      for (const [name, table] of this.tables) {
        sourceRows.push({ type: "table", name, tbl_name: name, sql: `CREATE TABLE ${name} (${table.columns.join(", ")})` });
      }
      for (const name of this.indexes) {
        sourceRows.push({ type: "index", name, tbl_name: "", sql: "" });
      }
    } else {
      sourceRows = this.table(tableName).rows;
    }

    let filtered = sourceRows;
    if (whereIdx >= 0) {
      const whereEnd = clauseEnd(whereIdx + 1);
      const whereTokens = tokens.slice(whereIdx + 1, whereEnd);
      filtered = filtered.filter((row) => evalWhere(whereTokens, row, bindingState));
    }

    let ordered = filtered;
    if (orderIdx >= 0) {
      const orderEnd = limitIdx >= 0 ? limitIdx : tokens.length;
      const orderTokens = tokens.slice(orderIdx + 2, orderEnd);
      let colTok = orderTokens[0];
      if (isWord(colTok, "BY")) {
        colTok = orderTokens[1];
      }
      const col = identName(colTok) ?? "";
      const desc = orderTokens.some((tok) => isWord(tok, "DESC"));
      ordered = [...filtered].sort((a, b) => {
        const av = a[col];
        const bv = b[col];
        if (av === bv) return 0;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        if (typeof av === "number" && typeof bv === "number") return av - bv;
        return String(av).localeCompare(String(bv));
      });
      if (desc) ordered.reverse();
    }

    let limited = ordered;
    if (limitIdx >= 0) {
      const limitVal = evalSimpleExpr(tokens.slice(limitIdx + 1), bindingState);
      const limit = typeof limitVal === "number" ? Math.max(0, Math.floor(limitVal)) : 0;
      limited = ordered.slice(0, limit);
    }

    const items = splitTopLevelCommas(projectionTokens);

    const aggregateCount = items.some((item) => {
      const { exprTokens } = splitAlias(item);
      return (
        exprTokens.length >= 2 &&
        exprTokens[0]?.kind === "word" &&
        exprTokens[0].upper === "COUNT"
      );
    });
    if (aggregateCount && limited.length === 0) {
      const row: Record<string, SqlStorageValue> = {};
      const item = items[0] ?? [];
      const { alias } = splitAlias(item);
      row[alias ?? "count"] = 0;
      return { rows: [row], rowsRead: 0, rowsWritten: 0 };
    }

    const out: Array<Record<string, SqlStorageValue>> = [];
    for (const row of limited) {
      const projected: Record<string, SqlStorageValue> = {};
      for (const item of items) {
        const { exprTokens, alias } = splitAlias(item);
        if (exprTokens.length === 1 && isPunct(exprTokens[0], "*")) {
          for (const [key, value] of Object.entries(row)) projected[key] = value;
          continue;
        }
        if (
          exprTokens.length >= 3 &&
          exprTokens[0]?.kind === "word" &&
          exprTokens[0].upper === "COUNT" &&
          isPunct(exprTokens[1], "(")
        ) {
          projected[alias ?? "count"] = limited.length;
          continue;
        }
        if (exprTokens.length === 1) {
          const tok = exprTokens[0];
          if (tok && (tok.kind === "word" || tok.kind === "quoted_ident")) {
            const name = (identName(tok) ?? "").toLowerCase();
            projected[alias ?? name] = row[name] ?? null;
            continue;
          }
        }
        const value = evalSimpleExpr(exprTokens, bindingState);
        const name = alias ?? identName(exprTokens[0]) ?? "value";
        projected[name] = value;
      }
      out.push(projected);
    }
    return {
      rows: out,
      rowsRead: filtered.length,
      rowsWritten: 0,
    };
  }

  private execUpdate(tokens: readonly SqlToken[], bindingState: BindingState): MemoryExecOutcome {
    if (!isWord(tokens[1], "UPDATE")) throw new Error("in_memory_sql_invalid_update");
    const tableName = identName(tokens[2]);
    if (!tableName) throw new Error("in_memory_sql_invalid_update_table");
    const table = this.table(tableName);
    const setIdx = findTopLevelWord(tokens, "SET", 3);
    const whereIdx = findTopLevelWord(tokens, "WHERE", 3);
    if (setIdx < 0) throw new Error("in_memory_sql_invalid_update");
    const setEnd = whereIdx >= 0 ? whereIdx : tokens.length;
    const assignments: Array<{ column: string; tokens: readonly SqlToken[] }> = [];
    for (const item of splitTopLevelCommas(tokens.slice(setIdx + 1, setEnd))) {
      const eqIdx = item.findIndex((tok) => isPunct(tok, "="));
      if (eqIdx <= 0) continue;
      const col = identName(item[0]);
      if (!col) continue;
      assignments.push({ column: col, tokens: item.slice(eqIdx + 1) });
    }
    const whereTokens = whereIdx >= 0 ? tokens.slice(whereIdx + 1) : [];
    let written = 0;
    for (const row of table.rows) {
      if (whereIdx >= 0 && !evalWhere(whereTokens, row, bindingState)) continue;
      for (const assignment of assignments) {
        row[assignment.column] = evalSimpleExpr(assignment.tokens, bindingState);
      }
      written += 1;
    }
    return { rows: [], rowsRead: 0, rowsWritten: written };
  }

  private execDelete(tokens: readonly SqlToken[], bindingState: BindingState): MemoryExecOutcome {
    let p = 1;
    if (isWord(tokens[p], "FROM")) p += 1;
    const tableName = identName(tokens[p]);
    if (!tableName) throw new Error("in_memory_sql_invalid_delete");
    const table = this.table(tableName);
    const whereIdx = findTopLevelWord(tokens, "WHERE", p + 1);
    if (whereIdx < 0) {
      const count = table.rows.length;
      table.rows.length = 0;
      return { rows: [], rowsRead: 0, rowsWritten: count };
    }
    const whereTokens = tokens.slice(whereIdx + 1);
    const kept = table.rows.filter((row) => !evalWhere(whereTokens, row, bindingState));
    const deleted = table.rows.length - kept.length;
    table.rows = kept;
    return { rows: [], rowsRead: 0, rowsWritten: deleted };
  }
}
