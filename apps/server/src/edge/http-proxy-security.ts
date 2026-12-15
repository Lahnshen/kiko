import {
  MAX_EDGE_IO_SUBREQUESTS,
  type SealedSecretGrant,
} from "./io-ticket.js";

const SECRET_TEMPLATE_RE = /\{\{secret:([a-zA-Z0-9_.-]+)\}\}/g;

export type SecretNeedleSource = Pick<SealedSecretGrant, "name" | "value" | "needles">;

export type SubrequestBudgetCheck =
  | {
      readonly allowed: true;
      readonly used: number;
      readonly remaining: number;
      readonly limit: number;
    }
  | {
      readonly allowed: false;
      readonly used: number;
      readonly remaining: 0;
      readonly limit: number;
    };

export interface SubrequestBudgetTracker {
  readonly limit: number;
  readonly consume: (count?: number) => SubrequestBudgetCheck;
  readonly snapshot: () => {
    readonly used: number;
    readonly remaining: number;
    readonly limit: number;
  };
}

export function createSubrequestBudget(maxSubrequests: number): SubrequestBudgetTracker {
  const safeLimit = Number.isFinite(maxSubrequests)
    ? Math.max(0, Math.min(Math.floor(maxSubrequests), MAX_EDGE_IO_SUBREQUESTS))
    : 0;
  let used = 0;

  return {
    limit: safeLimit,
    consume(count = 1): SubrequestBudgetCheck {
      const n = Number.isInteger(count) && count > 0 ? count : 1;
      if (used + n > safeLimit) {
        return { allowed: false, used, remaining: 0, limit: safeLimit };
      }
      used += n;
      return {
        allowed: true,
        used,
        remaining: safeLimit - used,
        limit: safeLimit,
      };
    },
    snapshot() {
      return {
        used,
        remaining: Math.max(0, safeLimit - used),
        limit: safeLimit,
      };
    },
  };
}

export function redactWithNeedles(
  text: string,
  secrets: readonly SecretNeedleSource[],
): string {
  if (!text || secrets.length === 0) return text;

  const entries: { readonly needle: string; readonly name: string }[] = [];
  const seen = new Set<string>();

  for (const secret of secrets) {
    for (const needle of secret.needles) {
      if (needle.length >= 6 && !seen.has(needle)) {
        seen.add(needle);
        entries.push({ needle, name: secret.name });
      }
    }
    if (secret.value.length >= 6 && !seen.has(secret.value)) {
      seen.add(secret.value);
      entries.push({ needle: secret.value, name: secret.name });
    }
  }

  if (entries.length === 0) return text;
  entries.sort((a, b) => b.needle.length - a.needle.length);

  let result = text;
  for (const { needle, name } of entries) {
    if (result.includes(needle)) {
      result = result.split(needle).join(`[REDACTED:${name}]`);
    }
  }
  return result;
}

export function redactUnknownJson(
  value: unknown,
  secrets: readonly SecretNeedleSource[],
): unknown {
  if (typeof value === "string") return redactWithNeedles(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactUnknownJson(item, secrets));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactUnknownJson(v, secrets);
    }
    return out;
  }
  return value;
}

export type SecretInjectionFailureReason =
  | "target_unparseable"
  | "target_not_https"
  | "secret_not_granted"
  | "secret_unbound"
  | "origin_mismatch";

export type SecretInjectionResult =
  | { readonly ok: true; readonly value: string; readonly attached: boolean }
  | { readonly ok: false; readonly reason: SecretInjectionFailureReason; readonly message: string };

export function injectTicketSecretsForUrl(
  targetUrl: string,
  input: string,
  secrets: readonly SealedSecretGrant[],
): SecretInjectionResult {
  if (!input.includes("{{secret:")) {
    return { ok: true, value: input, attached: false };
  }

  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return {
      ok: false,
      reason: "target_unparseable",
      message: "Invalid target URL for secret injection",
    };
  }

  if (target.protocol !== "https:") {
    return {
      ok: false,
      reason: "target_not_https",
      message: "Secrets can only be injected into https:// requests",
    };
  }

  const secretByName = new Map<string, SealedSecretGrant>();
  for (const grant of secrets) {
    secretByName.set(grant.name, grant);
  }

  let attached = false;
  let failureReason: SecretInjectionFailureReason | null = null;
  let failureMessage = "";

  const value = input.replace(SECRET_TEMPLATE_RE, (template, name: string) => {
    if (failureReason !== null) return template;
    const grant = secretByName.get(name);
    if (!grant) {
      failureReason = "secret_not_granted";
      failureMessage = `Secret "${name}" is not granted in this edge I/O ticket`;
      return template;
    }
    if (!grant.origin) {
      failureReason = "secret_unbound";
      failureMessage = `Secret "${name}" is not bound to an https:// origin`;
      return template;
    }
    if (grant.origin !== target.origin) {
      failureReason = "origin_mismatch";
      failureMessage = `Secret "${name}" is locked to ${grant.origin}, refusing to send to ${target.origin}`;
      return template;
    }
    attached = true;
    return grant.value;
  });

  if (failureReason !== null) {
    return { ok: false, reason: failureReason, message: failureMessage };
  }
  return { ok: true, value, attached };
}
