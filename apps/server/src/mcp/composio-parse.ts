import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
const decodeUnknownJson = decodeJsonOr(Schema.Unknown, undefined);

const ACTIVE_COMPOSIO_STATUSES = new Set(["ACTIVE", "CONNECTED", "ALREADY_CONNECTED"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const INACTIVE_COMPOSIO_STATUSES = new Set([
  "INITIATED",
  "INITIALIZING",
  "PENDING",
  "EXPIRED",
  "FAILED",
  "INACTIVE",
  "DISCONNECTED",
  "NOT_CONNECTED",
  "REVOKED",
  "ERROR",
]);

function isComposioEntryActive(entry: Record<string, unknown>): boolean {
  const entryStatus = typeof entry.status === "string" ? entry.status.trim().toUpperCase() : "";
  if (INACTIVE_COMPOSIO_STATUSES.has(entryStatus)) return false;

  const activeConn = asRecord(entry.active_connection);
  const nestedConn = asRecord(entry.connection);
  const activeConnStatus =
    typeof activeConn?.status === "string" ? activeConn.status.trim().toUpperCase() : "";
  if (INACTIVE_COMPOSIO_STATUSES.has(activeConnStatus)) return false;

  const nestedConnStatus =
    typeof nestedConn?.status === "string" ? nestedConn.status.trim().toUpperCase() : "";
  if (INACTIVE_COMPOSIO_STATUSES.has(nestedConnStatus)) return false;

  const hasConnectedAccountId =
    typeof entry.connected_account_id === "string" && entry.connected_account_id.trim().length > 0;

  return (
    ACTIVE_COMPOSIO_STATUSES.has(entryStatus) ||
    entry.has_active_connection === true ||
    entry.active_connection === true ||
    activeConn !== null ||
    entry.connected === true ||
    entry.is_active === true ||
    hasConnectedAccountId
  );
}

function textIndicatesActiveConnection(text: string): boolean {
  if (!text) return false;
  if (
    /\b(?:no|not|without|never|lacks?|missing|zero)\s+(?:an?\s+)?(?:active\s+connection|already\s+connected|connected\s+account)\b/i.test(
      text,
    ) ||
    /\b(?:does\s+not|doesn't|do\s+not|don't)\s+have\s+(?:an?\s+)?active\s+connection\b/i.test(
      text,
    ) ||
    /\bstatus["']?\s*[:=]\s*["']?(?:inactive|expired|failed|initiated|pending|not_connected|disconnected|revoked)\b/i.test(
      text,
    )
  ) {
    return false;
  }
  return /\b(?:already\s+connected|active\s+connection|status["']?\s*[:=]\s*["']?active)\b/i.test(
    text,
  );
}

export function parseComposioSearchConnectionStatuses(raw: unknown): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const textChunks: string[] = [];
  const root = asRecord(raw);
  if (root && Array.isArray(root.content)) {
    for (const block of root.content) {
      const rec = asRecord(block);
      if (rec && typeof rec.text === "string") textChunks.push(rec.text);
    }
  } else if (typeof raw === "string") {
    textChunks.push(raw);
  }
  let payload: Record<string, unknown> | null = root;
  const combinedText = textChunks.join("\n").trim();
  if (combinedText) {
    const parsedRec = asRecord(decodeUnknownJson(combinedText));
    if (parsedRec) payload = parsedRec;
  }
  if (!payload) return out;
  if (payload.isError === true || payload.success === false || payload.ok === false) return out;

  const visit = (node: unknown) => {
    const rec = asRecord(node);
    if (!rec) return;
    const statusLists = [
      rec.toolkit_connection_statuses,
      rec.connection_statuses,
      asRecord(rec.data)?.toolkit_connection_statuses,
      asRecord(rec.data)?.connection_statuses,
    ];
    for (const list of statusLists) {
      if (Array.isArray(list)) {
        for (const item of list) {
          const entry = asRecord(item);
          if (!entry) continue;
          const slug = String(entry.toolkit ?? entry.slug ?? entry.app ?? "")
            .trim()
            .toLowerCase();
          if (!slug) continue;
          out.set(slug, isComposioEntryActive(entry));
        }
      } else {
        const map = asRecord(list);
        if (map) {
          for (const [k, v] of Object.entries(map)) {
            const slug = k.trim().toLowerCase();
            if (!slug) continue;
            if (typeof v === "boolean") {
              out.set(slug, v);
            } else {
              const entry = asRecord(v);
              if (!entry) continue;
              out.set(slug, isComposioEntryActive(entry));
            }
          }
        }
      }
    }
    const results = asRecord(rec.data)?.results ?? rec.results;
    if (Array.isArray(results)) {
      for (const r of results) visit(r);
    }
  };
  visit(payload);
  return out;
}

export function isComposioEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host === "connect.composio.dev" || host === "mcp.composio.dev";
  } catch {
    const lower = url.trim().toLowerCase();
    return lower.startsWith("https://connect.composio.dev") || lower.startsWith("https://mcp.composio.dev");
  }
}

function findToolkitEntry(
  obj: Record<string, unknown>,
  slug: string,
): Record<string, unknown> | null {
  const dataRec = asRecord(obj.data);
  const arrayCandidates = [dataRec?.results, obj.results, dataRec?.connections, obj.connections];
  for (const arr of arrayCandidates) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const rec = asRecord(item);
      if (!rec) continue;
      const key = String(rec.toolkit ?? rec.slug ?? rec.app ?? rec.appName ?? "").toLowerCase();
      if (key === slug) return rec;
    }
  }

  const mapCandidates = [
    asRecord(dataRec?.results),
    asRecord(obj.results),
    asRecord(dataRec?.connections),
    asRecord(obj.connections),
    dataRec,
    obj,
  ];
  for (const map of mapCandidates) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === slug) {
        const rec = asRecord(v);
        if (rec) return rec;
      }
    }
  }
  return null;
}

function extractConnectLinkUrl(text: string): string | undefined {
  const match = text.match(
    /https:\/\/(?:connect|dashboard|backend)\.composio\.dev\/link\/[^\s"'<>)\]]+/i,
  );
  return match?.[0];
}

function extractComposioAccounts(
  target: Record<string, unknown> | null,
  nestedConn: Record<string, unknown> | null,
): Array<{ id: string; label?: string; status?: string }> {
  if (!target) return [];
  const out: Array<{ id: string; label?: string; status?: string }> = [];
  const seen = new Set<string>();
  const pushRec = (rec: Record<string, unknown> | null) => {
    if (!rec) return;
    const id =
      (typeof rec.connected_account_id === "string" && rec.connected_account_id.trim()) ||
      (typeof rec.id === "string" && rec.id.trim()) ||
      (typeof rec.account_id === "string" && rec.account_id.trim()) ||
      "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    const label =
      (typeof rec.alias === "string" && rec.alias.trim()) ||
      (typeof rec.email === "string" && rec.email.trim()) ||
      (typeof rec.label === "string" && rec.label.trim()) ||
      (typeof rec.account_label === "string" && rec.account_label.trim()) ||
      (typeof rec.username === "string" && rec.username.trim()) ||
      undefined;
    const status =
      typeof rec.status === "string" && rec.status.trim() ? rec.status.trim() : undefined;
    const upper = status?.toUpperCase() ?? "";
    if (upper && upper !== "ACTIVE" && upper !== "CONNECTED") return;
    out.push({ id, ...(label ? { label } : {}), ...(status ? { status } : {}) });
  };

  for (const field of ["accounts", "connected_accounts", "connections", "active_connections"]) {
    const val = target[field];
    if (Array.isArray(val)) {
      for (const item of val) pushRec(asRecord(item));
    }
  }
  pushRec(nestedConn);
  pushRec(target);
  return out;
}

export function parseComposioManageResult(
  raw: unknown,
  slug: string,
): {
  recognized: boolean;
  connected: boolean;
  status: string;
  redirectUrl?: string;
  accountId?: string;
  accounts: Array<{ id: string; label?: string; status?: string }>;
  message?: string;
} {
  const textChunks: string[] = [];
  const root = asRecord(raw);
  if (root && Array.isArray(root.content)) {
    for (const block of root.content) {
      const rec = asRecord(block);
      if (rec && typeof rec.text === "string") textChunks.push(rec.text);
    }
  } else if (typeof raw === "string") {
    textChunks.push(raw);
  }

  let payload: Record<string, unknown> | null = root;
  const combinedText = textChunks.join("\n").trim();
  if (combinedText) {
    const parsedRec = asRecord(decodeUnknownJson(combinedText));
    if (parsedRec) payload = parsedRec;
  }

  const entry = payload ? findToolkitEntry(payload, slug) : null;
  const target = entry ?? payload;
  const nestedConn = asRecord(target?.connection) ?? asRecord(target?.active_connection);
  const rawStatus =
    typeof target?.status === "string"
      ? target.status
      : typeof nestedConn?.status === "string"
        ? nestedConn.status
        : "";
  const explicitRedirect =
    (typeof target?.redirect_url === "string" && target.redirect_url) ||
    (typeof target?.redirectUrl === "string" && target.redirectUrl) ||
    (typeof target?.auth_url === "string" && target.auth_url) ||
    (typeof target?.authUrl === "string" && target.authUrl) ||
    (typeof target?.connect_url === "string" && target.connect_url) ||
    (typeof target?.connectUrl === "string" && target.connectUrl) ||
    undefined;
  const redirectUrl =
    explicitRedirect || (combinedText ? extractConnectLinkUrl(combinedText) : undefined);
  const message =
    (typeof target?.message === "string" && target.message) ||
    (typeof payload?.message === "string" && payload.message) ||
    (typeof target?.error === "string" && target.error) ||
    (typeof payload?.error === "string" && payload.error) ||
    undefined;

  const upperStatus = rawStatus.trim().toUpperCase();
  const isErrorEnvelope =
    Boolean(payload?.error) ||
    Boolean(target?.error) ||
    payload?.success === false ||
    target?.success === false ||
    payload?.ok === false ||
    payload?.isError === true ||
    upperStatus === "ERROR";

  const structuredActive = target ? isComposioEntryActive(target) : false;
  const isInactiveStatus = INACTIVE_COMPOSIO_STATUSES.has(upperStatus);
  const textSaysActive =
    !isErrorEnvelope &&
    !isInactiveStatus &&
    !explicitRedirect &&
    !redirectUrl &&
    textIndicatesActiveConnection(combinedText);

  const activeFlag = !isErrorEnvelope && !isInactiveStatus && (structuredActive || textSaysActive);
  const accounts = extractComposioAccounts(target, nestedConn);
  const accountId =
    accounts[0]?.id ||
    (typeof target?.connected_account_id === "string" && target.connected_account_id.trim()) ||
    (typeof nestedConn?.id === "string" && nestedConn.id.trim()) ||
    undefined;
  const connected = activeFlag && !explicitRedirect;

  const hasExplicitBool =
    typeof target?.connected === "boolean" ||
    typeof target?.is_active === "boolean" ||
    typeof target?.has_active_connection === "boolean" ||
    typeof target?.active_connection === "boolean";
  const hasExplicitStatus =
    Boolean(upperStatus) && upperStatus !== "ERROR" && upperStatus !== "UNKNOWN";
  const hasNegationText =
    !explicitRedirect &&
    !redirectUrl &&
    /\b(?:no|not|without|never|lacks?|missing|zero)\s+(?:an?\s+)?(?:active\s+connection|connected\s+account)\b|\b(?:does\s+not|doesn't|do\s+not|don't)\s+have\s+(?:an?\s+)?active\s+connection\b/i.test(
      combinedText,
    );
  const recognized =
    !isErrorEnvelope &&
    (Boolean(entry) ||
      Boolean(redirectUrl) ||
      hasExplicitStatus ||
      hasExplicitBool ||
      textSaysActive ||
      hasNegationText);

  const status =
    rawStatus ||
    (isErrorEnvelope
      ? "ERROR"
      : connected
        ? "ACTIVE"
        : redirectUrl
          ? "INITIATED"
          : recognized
            ? "NOT_CONNECTED"
            : "UNKNOWN");

  return {
    recognized,
    connected,
    status,
    ...(redirectUrl ? { redirectUrl } : {}),
    ...(accountId ? { accountId } : {}),
    accounts,
    ...(message ? { message } : {}),
  };
}
