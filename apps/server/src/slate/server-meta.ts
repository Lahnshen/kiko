import type {
  SlateCronSpec,
  SlateEventSpec,
  SlatePromptSpec,
  SlateSecretBinding,
  SlateServerMetadata,
  SlateToolSpec,
  SlateValidationIssue,
  SlateViewSpec,
  SlateWebhookSpec,
} from "@kiko/protocol/slate";
import { parse as parseModule } from "es-module-lexer/minimal/js";
import {
  compileServerSource,
  lineColumnAt,
  syntaxIssue,
} from "./compiler.js";
import {
  StaticParseError,
  defaultHasFetch,
  defaultSource,
  maskJavaScript,
  parseStaticValue,
  scanTopLevel,
  skipMaskedTrivia,
} from "./server-meta-parse.js";

export interface ServerMetaResult extends SlateServerMetadata {
  readonly meta: SlateServerMetadata;
  readonly issues: SlateValidationIssue[];
}

const ownRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const localHost = (raw: string): string => raw.trim().toLowerCase().replace(/\.$/g, "");

function validateHostname(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0) return "Host must be a non-empty string.";
  if (raw !== raw.trim()) return `Host "${raw}" must not have surrounding whitespace.`;
  if (raw.includes("://") || raw.includes("/") || raw.includes(":") || raw.includes("*") || raw.includes("@")) {
    return `Host "${raw}" must be a bare HTTPS hostname, without a scheme, port, path, or wildcard.`;
  }
  if (raw.length > 253 || raw.includes("..") || raw.startsWith(".") || raw.endsWith(".")) {
    return `Host "${raw}" is not a valid hostname.`;
  }
  const labels = raw.split(".");
  if (labels.length < 2) return `Host "${raw}" must include a public domain.`;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !/^[a-z0-9-]+$/i.test(label) || label.startsWith("-") || label.endsWith("-")) {
      return `Host "${raw}" is not a valid hostname.`;
    }
  }
  if (/^\d+$/.test(labels[labels.length - 1]!)) return `Host "${raw}" must not be an IP address.`;
  const lower = localHost(raw);
  if (/(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/.test(lower)) {
    return `Host "${raw}" must not be localhost or a private/internal hostname.`;
  }
  return null;
}

const SQL_KEYWORDS_FORBIDDEN = new Set([
  "ATTACH", "DETACH", "PRAGMA", "VACUUM", "LOAD_EXTENSION", "TRIGGER",
]);
const SQL_STATEMENT_STARTERS = new Set([
  "CREATE", "ALTER", "DROP", "INSERT", "UPDATE", "DELETE", "REPLACE", "SELECT", "WITH",
  "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE", "ANALYZE", "REINDEX", "EXPLAIN", "END",
]);
const SQL_SYSTEM_IDENT_RE = /^(?:_tock_|tock_|slate_|sqlite_|cf_|_cf_|pragma_)/i;

interface SqlToken {
  readonly kind: "word" | "quoted" | "string" | "punct";
  readonly value: string;
  readonly upper: string;
}

function tokenizeSql(script: string): readonly SqlToken[] | string {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < script.length) {
    const ch = script[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === "-" && script[i + 1] === "-") {
      const nl = script.indexOf("\n", i + 2);
      i = nl === -1 ? script.length : nl + 1;
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      const close = script.indexOf("*/", i + 2);
      if (close === -1) return "unterminated block comment";
      i = close + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let value = "";
      i += 1;
      let closed = false;
      while (i < script.length) {
        if (script[i] === quote) {
          if (script[i + 1] === quote) { value += quote; i += 2; continue; }
          closed = true;
          i += 1;
          break;
        }
        value += script[i]!;
        i += 1;
      }
      if (!closed) return quote === "'" ? "unterminated string literal" : "unterminated quoted identifier";
      tokens.push({ kind: quote === "'" ? "string" : "quoted", value, upper: value.toUpperCase() });
      continue;
    }
    if (ch === "[") {
      const close = script.indexOf("]", i + 1);
      if (close === -1) return "unterminated quoted identifier";
      const value = script.slice(i + 1, close);
      tokens.push({ kind: "quoted", value, upper: value.toUpperCase() });
      i = close + 1;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < script.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(script[i]!)) i += 1;
      const value = script.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < script.length && /[0-9a-fA-FxX._]/.test(script[i]!)) i += 1;
      continue;
    }
    tokens.push({ kind: "punct", value: ch, upper: ch });
    i += 1;
  }
  return tokens;
}

function validateMigrationSql(script: string): string | null {
  const tokens = tokenizeSql(script);
  if (typeof tokens === "string") return tokens;
  if (tokens.length === 0) return "must contain a SQL statement";
  let parens = 0;
  let statementTokens: SqlToken[] = [];
  const statements: SqlToken[][] = [];
  for (const token of tokens) {
    if (token.kind === "punct" && token.value === "(") parens += 1;
    else if (token.kind === "punct" && token.value === ")") {
      parens -= 1;
      if (parens < 0) return "has unbalanced parentheses";
    }
    if (token.kind === "punct" && token.value === ";") {
      if (statementTokens.length > 0) statements.push(statementTokens);
      statementTokens = [];
      continue;
    }
    statementTokens.push(token);
  }
  if (parens !== 0) return "has unbalanced parentheses";
  if (statementTokens.length > 0) statements.push(statementTokens);
  if (statements.length === 0) return "must contain a SQL statement";
  for (const statement of statements) {
    const first = statement[0];
    if (first?.kind !== "word" || !SQL_STATEMENT_STARTERS.has(first.upper)) {
      return `contains an invalid SQL statement starting with "${first?.value ?? ""}"`;
    }
    for (const token of statement) {
      if (token.kind === "word" && SQL_KEYWORDS_FORBIDDEN.has(token.upper)) {
        return `contains forbidden keyword ${token.upper}`;
      }
      if ((token.kind === "word" || token.kind === "quoted") && SQL_SYSTEM_IDENT_RE.test(token.value)) {
        return `references reserved identifier ${token.value}`;
      }
    }
  }
  return null;
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DAY_NAMES: Readonly<Record<string, number>> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function cronAtom(value: string, min: number, max: number, names?: Readonly<Record<string, number>>): number | null {
  if (names && Object.hasOwn(names, value.toLowerCase())) return names[value.toLowerCase()]!;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min && parsed <= max ? parsed : null;
}

function validCronField(field: string, min: number, max: number, names?: Readonly<Record<string, number>>): boolean {
  if (!field) return false;
  const parts = field.split(",");
  if (parts.some((part) => part.length === 0)) return false;
  for (const rawPart of parts) {
    const [basePart, stepPart, ...extra] = rawPart.split("/");
    if (extra.length > 0 || basePart === undefined || basePart.length === 0) return false;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1 || Number(stepPart) > max + 1) return false;
    }
    if (basePart === "*") continue;
    if (basePart.includes("-")) {
      const [fromPart, toPart, ...rest] = basePart.split("-");
      if (rest.length > 0 || fromPart === undefined || toPart === undefined) return false;
      const from = cronAtom(fromPart, min, max, names);
      const to = cronAtom(toPart, min, max, names);
      if (from === null || to === null || from > to) return false;
      continue;
    }
    if (cronAtom(basePart, min, max, names) === null) return false;
  }
  return true;
}

function validCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return (
    validCronField(fields[0]!, 0, 59) &&
    validCronField(fields[1]!, 0, 23) &&
    validCronField(fields[2]!, 1, 31) &&
    validCronField(fields[3]!, 1, 12, MONTH_NAMES) &&
    validCronField(fields[4]!, 0, 7, DAY_NAMES)
  );
}

function emptyMeta(): SlateServerMetadata {
  return {
    config: { hosts: [] },
    migrations: [],
    events: [],
    tools: [],
    prompts: [],
    cron: [],
    webhooks: [],
    views: [],
    hasFetch: false,
  };
}

const VALID_VIEW_URI_PREFIXES: readonly string[] = ["slate://views/", "app://"];

function isValidViewUri(uri: string): boolean {
  if (uri.length === 0 || /\s/.test(uri)) return false;
  return VALID_VIEW_URI_PREFIXES.some((prefix) => uri.startsWith(prefix));
}

/**
 * Statically reads and validates the exported metadata of a `server.ts` module without
 * evaluating it. TypeScript is stripped with Sucrase and literal exports are parsed from
 * source text only; function bodies are never run.
 */
export function extractServerMeta(source: string, filePath = "server.ts"): ServerMetaResult {
  const issues: SlateValidationIssue[] = [];
  const empty = emptyMeta();
  const config: {
    hosts: string[];
    secrets?: Record<string, SlateSecretBinding>;
    mcpServers?: string[];
  } = { hosts: [] };
  const migrations: string[] = [];
  const events: SlateEventSpec[] = [];
  const tools: SlateToolSpec[] = [];
  const prompts: SlatePromptSpec[] = [];
  const cron: SlateCronSpec[] = [];
  const webhooks: SlateWebhookSpec[] = [];
  const views: SlateViewSpec[] = [];
  let hasFetch = false;

  let js: string;
  try {
    js = compileServerSource(source, filePath);
  } catch (error) {
    issues.push(syntaxIssue(filePath, error));
    return { ...empty, meta: empty, issues };
  }

  const exportedNames = new Set<string>();
  try {
    const [, exports] = parseModule(js, filePath);
    for (const entry of exports) exportedNames.add(entry.n);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    issues.push({ severity: "error", rule: "server/syntax", path: filePath, message, fix: "Fix the server.ts syntax error." });
    return { ...empty, meta: empty, issues };
  }

  const masked = maskJavaScript(js);
  const scan = scanTopLevel(js, masked);
  const addIssue = (rule: string, offset: number, message: string, fix?: string): void => {
    const { line, column } = lineColumnAt(js, offset);
    issues.push({
      severity: "error",
      rule,
      path: filePath,
      line,
      column,
      message,
      ...(fix !== undefined ? { fix } : {}),
    });
  };

  type ExportRead = { readonly present: boolean; readonly value?: unknown; readonly offset: number };
  const readExport = (name: string): ExportRead => {
    if (!exportedNames.has(name)) return { present: false, offset: 0 };
    let binding = scan.bindings.get(name);
    if (!binding || (!binding.exportedDirect && scan.exportMap.get(binding.name) !== name)) {
      binding = undefined;
      for (const [local, exported] of scan.exportMap) {
        if (exported === name) {
          binding = scan.bindings.get(local);
          break;
        }
      }
    }
    if (!binding) {
      addIssue("server/static", 0, `server.ts export "${name}" must be a static const/let/var literal.`);
      return { present: false, offset: 0 };
    }
    const initStart = skipMaskedTrivia(masked, binding.initStart);
    try {
      return { present: true, value: parseStaticValue(js, initStart, masked), offset: initStart };
    } catch (error) {
      if (error instanceof StaticParseError) {
        addIssue("server/static", error.offset, `server.ts export "${name}" must be a static literal: ${error.message}`);
      } else {
        addIssue("server/static", initStart, `server.ts export "${name}" could not be parsed.`);
      }
      return { present: false, offset: initStart };
    }
  };

  const configRead = readExport("config");
  if (configRead.present) {
    const offset = configRead.offset;
    if (!ownRecord(configRead.value)) {
      addIssue("server/config", offset, "config must be a static object literal.");
    } else {
      const rawHosts = configRead.value["hosts"];
      let hostsValid = true;
      if (rawHosts !== undefined) {
        if (!Array.isArray(rawHosts)) {
          hostsValid = false;
          addIssue("server/config", offset, "config.hosts must be an array of hostnames.");
        } else {
          for (const rawHost of rawHosts) {
            if (typeof rawHost !== "string") {
              addIssue("server/host", offset, "config.hosts entries must be strings.");
              continue;
            }
            config.hosts.push(rawHost);
            const hostError = validateHostname(rawHost);
            if (hostError !== null) addIssue("server/host", offset, hostError);
          }
        }
      }
      const rawSecrets = configRead.value["secrets"];
      if (rawSecrets !== undefined) {
        if (!ownRecord(rawSecrets)) {
          addIssue("server/secrets", offset, "config.secrets must be an object keyed by secret name.");
        } else {
          const allowedHosts = new Set(hostsValid ? config.hosts.map(localHost) : []);
          const secrets: Record<string, SlateSecretBinding> = {};
          for (const [name, rawBinding] of Object.entries(rawSecrets)) {
            if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
              addIssue("server/secrets", offset, `Secret name "${name}" is invalid.`);
            }
            if (!ownRecord(rawBinding)) {
              addIssue("server/secrets", offset, `Secret "${name}" must declare { host, header, prefix? }.`);
              continue;
            }
            const hostValue = rawBinding["host"];
            const headerValue = rawBinding["header"];
            const prefixValue = rawBinding["prefix"];
            if (typeof hostValue !== "string" || hostValue.length === 0) {
              addIssue("server/secret-host", offset, `Secret "${name}" host must be a non-empty string.`);
            } else if (!allowedHosts.has(localHost(hostValue))) {
              addIssue("server/secret-host", offset, `Secret "${name}" host "${hostValue}" must appear in config.hosts.`);
            }
            if (typeof headerValue !== "string" || headerValue.trim().length === 0 || /[\r\n:]/.test(headerValue)) {
              addIssue("server/secret-header", offset, `Secret "${name}" header must be a non-empty header name.`);
            }
            let prefix: string | undefined;
            if (prefixValue !== undefined) {
              if (typeof prefixValue !== "string") {
                addIssue("server/secrets", offset, `Secret "${name}" prefix must be a string.`);
              } else {
                prefix = prefixValue;
              }
            }
            if (typeof hostValue === "string" && typeof headerValue === "string") {
              secrets[name] = { host: hostValue, header: headerValue, ...(prefix !== undefined ? { prefix } : {}) };
            }
          }
          config.secrets = secrets;
        }
      }
      const rawMcpServers = configRead.value["mcpServers"];
      if (rawMcpServers !== undefined) {
        if (!Array.isArray(rawMcpServers)) {
          addIssue(
            "server/mcp-servers",
            offset,
            "config.mcpServers must be an array of MCP server names.",
          );
        } else {
          const mcpServers: string[] = [];
          for (const rawServer of rawMcpServers) {
            if (typeof rawServer !== "string" || rawServer.trim().length === 0) {
              addIssue(
                "server/mcp-servers",
                offset,
                "config.mcpServers entries must be non-empty strings.",
              );
              continue;
            }
            mcpServers.push(rawServer);
          }
          config.mcpServers = mcpServers;
        }
      }
    }
  }

  const migrationsRead = readExport("migrations");
  if (migrationsRead.present) {
    if (!Array.isArray(migrationsRead.value)) {
      addIssue("server/migrations", migrationsRead.offset, "migrations must be an array of SQL strings.");
    } else {
      for (let index = 0; index < migrationsRead.value.length; index += 1) {
        const entry = migrationsRead.value[index];
        if (typeof entry !== "string") {
          addIssue("server/migrations", migrationsRead.offset, `migrations[${index}] must be a string.`);
          continue;
        }
        migrations.push(entry);
        const error = validateMigrationSql(entry);
        if (error !== null) addIssue("server/migration", migrationsRead.offset, `Migration ${index} ${error}.`);
      }
    }
  }

  const eventsRead = readExport("events");
  if (eventsRead.present) {
    if (!Array.isArray(eventsRead.value)) {
      addIssue("server/events", eventsRead.offset, "events must be an array of { name, description } objects.");
    } else {
      for (const item of eventsRead.value) {
        if (!ownRecord(item) || typeof item["name"] !== "string" || item["name"].trim().length === 0 || typeof item["description"] !== "string") {
          addIssue("server/events", eventsRead.offset, "Each event must declare non-empty name and description strings.");
          continue;
        }
        events.push({ name: item["name"], description: item["description"] });
      }
    }
  }

  const toolsRead = readExport("tools");
  if (toolsRead.present) {
    if (!Array.isArray(toolsRead.value)) {
      addIssue("server/tools", toolsRead.offset, "tools must be an array of tool declarations.");
    } else {
      for (const item of toolsRead.value) {
        if (!ownRecord(item) || typeof item["name"] !== "string" || item["name"].trim().length === 0 || typeof item["description"] !== "string") {
          addIssue("server/tools", toolsRead.offset, "Each tool must declare non-empty name and description strings.");
          continue;
        }
        const readOnly = item["readOnly"];
        if (readOnly !== undefined && typeof readOnly !== "boolean") {
          addIssue("server/tools", toolsRead.offset, `Tool "${item["name"]}" readOnly must be a boolean.`);
        }
        const inputSchema = item["inputSchema"];
        if (inputSchema !== undefined && !ownRecord(inputSchema)) {
          addIssue("server/tools", toolsRead.offset, `Tool "${item["name"]}" inputSchema must be an object.`);
        }
        tools.push({
          name: item["name"],
          description: item["description"],
          ...(typeof readOnly === "boolean" ? { readOnly } : {}),
          ...(ownRecord(inputSchema) ? { inputSchema } : {}),
        });
      }
    }
  }

  const promptsRead = readExport("prompts");
  if (promptsRead.present) {
    if (!Array.isArray(promptsRead.value)) {
      addIssue("server/prompts", promptsRead.offset, "prompts must be an array of { name, description } objects.");
    } else {
      for (const item of promptsRead.value) {
        if (!ownRecord(item) || typeof item["name"] !== "string" || item["name"].trim().length === 0 || typeof item["description"] !== "string") {
          addIssue("server/prompts", promptsRead.offset, "Each prompt must declare non-empty name and description strings.");
          continue;
        }
        prompts.push({ name: item["name"], description: item["description"] });
      }
    }
  }

  const cronRead = readExport("cron");
  if (cronRead.present) {
    if (!Array.isArray(cronRead.value)) {
      addIssue("server/cron", cronRead.offset, "cron must be an array of { name, schedule } objects.");
    } else {
      for (const item of cronRead.value) {
        if (!ownRecord(item) || typeof item["name"] !== "string" || item["name"].trim().length === 0 || typeof item["schedule"] !== "string") {
          addIssue("server/cron", cronRead.offset, "Each cron entry must declare a non-empty name and schedule string.");
          continue;
        }
        cron.push({ name: item["name"], schedule: item["schedule"] });
        if (!validCron(item["schedule"])) {
          addIssue("server/cron", cronRead.offset, `Cron "${item["name"]}" has an invalid 5-field schedule "${item["schedule"]}".`);
        }
      }
    }
  }

  const webhooksRead = readExport("webhooks");
  if (webhooksRead.present) {
    if (!Array.isArray(webhooksRead.value)) {
      addIssue(
        "server/webhooks",
        webhooksRead.offset,
        "webhooks must be an array of { name, description, secretName?, run } objects.",
      );
    } else {
      for (const item of webhooksRead.value) {
        if (
          !ownRecord(item) ||
          typeof item["name"] !== "string" ||
          item["name"].trim().length === 0 ||
          typeof item["description"] !== "string"
        ) {
          addIssue(
            "server/webhooks",
            webhooksRead.offset,
            "Each webhook must declare non-empty name and description strings.",
          );
          continue;
        }
        const secretName = item["secretName"];
        if (secretName !== undefined && typeof secretName !== "string") {
          addIssue(
            "server/webhooks",
            webhooksRead.offset,
            `Webhook "${item["name"]}" secretName must be a string.`,
          );
        }
        webhooks.push({
          name: item["name"],
          description: item["description"],
          ...(typeof secretName === "string" ? { secretName } : {}),
        });
      }
    }
  }

  const viewsRead = readExport("views");
  if (viewsRead.present) {
    if (!Array.isArray(viewsRead.value)) {
      addIssue(
        "server/views",
        viewsRead.offset,
        "views must be an array of { uri, name, description, mimeType?, run } objects.",
      );
    } else {
      for (const item of viewsRead.value) {
        if (
          !ownRecord(item) ||
          typeof item["uri"] !== "string" ||
          !isValidViewUri(item["uri"]) ||
          typeof item["name"] !== "string" ||
          item["name"].trim().length === 0 ||
          typeof item["description"] !== "string" ||
          item["description"].trim().length === 0
        ) {
          addIssue(
            "server/views",
            viewsRead.offset,
            'Each view must declare non-empty name and description strings and a uri starting with "slate://views/" or "app://" with no whitespace.',
          );
          continue;
        }
        const mimeType = item["mimeType"];
        if (mimeType !== undefined && (typeof mimeType !== "string" || mimeType.trim().length === 0)) {
          addIssue("server/views", viewsRead.offset, `View "${item["uri"]}" mimeType must be a non-empty string.`);
        }
        views.push({
          uri: item["uri"],
          name: item["name"],
          description: item["description"],
          mimeType: typeof mimeType === "string" && mimeType.trim().length > 0 ? mimeType : "application/json",
        });
      }
    }
  }

  if (exportedNames.has("default")) {
    const text = defaultSource(js, masked, scan);
    hasFetch = text !== null && defaultHasFetch(text);
  }

  const meta: SlateServerMetadata = {
    config,
    migrations,
    events,
    tools,
    prompts,
    cron,
    webhooks,
    views,
    hasFetch,
  };
  return { ...meta, meta, issues };
}
