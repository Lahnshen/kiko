import * as Slate from "@kiko/protocol/slate";
import * as Schema from "effect/Schema";
import { getAuthToken } from "~/backend/actions";

const PROD_APPS_DOMAIN = "kiko.works";
const defaultSubdomainPrefix = (domain: string): string =>
  domain.toLowerCase() === "kiko.works" ? "a-" : "";

const AppPayload = Schema.Union([Schema.Struct({ app: Slate.SlateApp }), Slate.SlateApp]);
const AppsPayload = Schema.Union([
  Schema.Struct({ apps: Schema.Array(Slate.SlateApp) }),
  Schema.Array(Slate.SlateApp),
]);
const TokenPayload = Schema.Union([
  Schema.Struct({ ticket: Schema.String }),
  Schema.Struct({ token: Schema.String }),
  Schema.String,
]);
const ShareLinkPayload = Schema.Union([
  Schema.String,
  Schema.Struct({ url: Schema.String }),
  Schema.Struct({ shareUrl: Schema.String }),
  Schema.Struct({ shareLink: Schema.String }),
  Schema.Struct({ link: Schema.String }),
  Schema.Struct({ token: Schema.String }),
  Schema.Struct({ share: Schema.Struct({ url: Schema.String }) }),
]);

const decodeAppPayload = Schema.decodeUnknownSync(AppPayload);
const decodeAppsPayload = Schema.decodeUnknownSync(AppsPayload);
const decodeTokenPayload = Schema.decodeUnknownSync(TokenPayload);
const decodeShareLinkPayload = Schema.decodeUnknownSync(ShareLinkPayload);

export type SlateAppRecord = Slate.SlateApp & {
  readonly hasShareLink?: boolean;
  readonly pinnedVersionId?: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const attachShareFields = (app: Slate.SlateApp, raw: unknown): SlateAppRecord => {
  if (!isRecord(raw)) return app;
  const hasShareLink = typeof raw.hasShareLink === "boolean" ? raw.hasShareLink : undefined;
  const pinnedVersionId =
    typeof raw.pinnedVersionId === "string" || raw.pinnedVersionId === null
      ? raw.pinnedVersionId
      : undefined;
  return {
    ...app,
    ...(hasShareLink !== undefined ? { hasShareLink } : {}),
    ...(pinnedVersionId !== undefined ? { pinnedVersionId } : {}),
  };
};

const decodeApp = (value: unknown): SlateAppRecord => {
  const decoded = decodeAppPayload(value);
  const app = "app" in decoded ? decoded.app : decoded;
  const raw = isRecord(value) && "app" in value ? value.app : value;
  return attachShareFields(app, raw);
};

const decodeApps = (value: unknown): readonly SlateAppRecord[] => {
  const decoded = decodeAppsPayload(value);
  const apps = "apps" in decoded ? decoded.apps : decoded;
  const rawApps =
    isRecord(value) && Array.isArray(value.apps) ? value.apps : Array.isArray(value) ? value : [];
  return apps.map((app, index) => attachShareFields(app, rawApps[index]));
};

const decodeToken = (value: unknown): string => {
  const decoded = decodeTokenPayload(value);
  if (typeof decoded === "string") return decoded;
  return "ticket" in decoded ? decoded.ticket : decoded.token;
};

const decodeShareLink = (value: unknown): string => {
  const decoded = decodeShareLinkPayload(value);
  if (typeof decoded === "string") return decoded;
  if ("url" in decoded) return decoded.url;
  if ("shareUrl" in decoded) return decoded.shareUrl;
  if ("shareLink" in decoded) return decoded.shareLink;
  if ("link" in decoded) return decoded.link;
  if ("token" in decoded) return decoded.token;
  return decoded.share.url;
};

const errorMessage = (text: string, status: number): string => {
  if (text) {
    try {
      const value: unknown = JSON.parse(text);
      if (isRecord(value)) {
        const message = value.message ?? value.error ?? value.detail;
        if (typeof message === "string" && message.length > 0) return message;
      }
    } catch {
      return text;
    }
  }
  return `HTTP ${status}`;
};

interface ApiOptions {
  readonly method?: "GET" | "POST" | "DELETE";
  readonly body?: unknown;
}

const apiFetch = async (path: string, options: ApiOptions = {}): Promise<Response> => {
  const response = await fetch(path, {
    method: options.method ?? "GET",
    credentials: "include",
    headers: options.body === undefined ? undefined : { "content-type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (response.ok) return response;
  const text = await response.text().catch(() => "");
  throw new Error(errorMessage(text, response.status));
};

const apiJson = async (path: string, options: ApiOptions = {}): Promise<unknown> => {
  const response = await apiFetch(path, options);
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Invalid JSON response (HTTP ${response.status})`);
  }
};

const controlPlaneFetch = async (
  path: string,
  options: ApiOptions = {},
): Promise<Response> => {
  const token = await getAuthToken();
  const response = await fetch(path, {
    method: options.method ?? "GET",
    credentials: "include",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (response.ok) return response;
  const text = await response.text().catch(() => "");
  throw new Error(errorMessage(text, response.status));
};

const controlPlaneJson = async (path: string, options: ApiOptions = {}): Promise<unknown> => {
  const response = await controlPlaneFetch(path, options);
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Invalid JSON response (HTTP ${response.status})`);
  }
};

export const mintControlPlaneTicket = async (
  slug: string,
  visibility?: Slate.SlateVisibility,
): Promise<string> =>
  decodeToken(
    await controlPlaneJson("/api/control/slate/ticket", {
      method: "POST",
      body: { slug, visibility },
    }),
  );

export const syncControlPlaneApp = async (
  slug: string,
  visibility: Slate.SlateVisibility,
): Promise<void> => {
  try {
    const response = await controlPlaneFetch("/api/control/slate/apps", {
      method: "POST",
      body: { slug, visibility },
    });
    await response.body?.cancel();
  } catch {
    // Best effort: local dev runs without the control plane.
  }
};

export const unregisterControlPlaneApp = async (slug: string): Promise<void> => {
  try {
    const response = await controlPlaneFetch(
      `/api/control/slate/apps/${encodeURIComponent(slug)}`,
      { method: "DELETE" },
    );
    await response.body?.cancel();
  } catch {
    // Best effort: local dev runs without the control plane.
  }
};

const appPath = (id: string): string => `/api/slate/apps/${encodeURIComponent(id)}`;

export const slateApi = {
  async list(): Promise<readonly SlateAppRecord[]> {
    return decodeApps(await apiJson("/api/slate/apps"));
  },

  async get(id: string): Promise<SlateAppRecord> {
    return decodeApp(await apiJson(appPath(id)));
  },

  async restore(id: string, versionId: string): Promise<SlateAppRecord> {
    return decodeApp(
      await apiJson(`${appPath(id)}/restore`, { method: "POST", body: { versionId } }),
    );
  },

  async archive(id: string): Promise<SlateAppRecord> {
    return decodeApp(await apiJson(`${appPath(id)}/archive`, { method: "POST" }));
  },

  async setVisibility(id: string, visibility: Slate.SlateVisibility): Promise<SlateAppRecord> {
    return decodeApp(
      await apiJson(`${appPath(id)}/visibility`, { method: "POST", body: { visibility } }),
    );
  },

  async createShareLink(id: string, versionId?: string): Promise<string> {
    return decodeShareLink(
      await apiJson(`${appPath(id)}/share`, {
        method: "POST",
        ...(versionId === undefined ? {} : { body: { versionId } }),
      }),
    );
  },

  async revokeShareLink(id: string): Promise<void> {
    const response = await apiFetch(`${appPath(id)}/share`, { method: "DELETE" });
    await response.body?.cancel();
  },

  async remove(id: string): Promise<void> {
    const response = await apiFetch(appPath(id), { method: "DELETE" });
    await response.body?.cancel();
  },

  async token(id: string): Promise<string> {
    return decodeToken(await apiJson(`${appPath(id)}/token`, { method: "POST" }));
  },

  async reportHealth(id: string, audit: Slate.SlateHealthAudit): Promise<void> {
    const response = await apiFetch(`${appPath(id)}/health`, { method: "POST", body: audit });
    await response.body?.cancel();
  },
};

const normalizeDomain = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const domain = value.trim().replace(/^\.+/, "").replace(/\.+$/, "");
  return domain || null;
};

export const configuredSlateAppsDomain = (): string | null => {
  const fromEnv: unknown = import.meta.env.VITE_SLATE_APPS_DOMAIN;
  const configured = normalizeDomain(fromEnv);
  if (configured !== null) return configured;
  return typeof window !== "undefined" && window.location.hostname === "app.kiko.works"
    ? PROD_APPS_DOMAIN
    : null;
};

export interface SlateAppUrlOptions {
  readonly appsDomain?: string | null;
  readonly subdomainPrefix?: string | null;
  readonly ticket?: string | null;
}

const configuredSlateSubdomainPrefix = (domain: string): string => {
  const fromEnv: unknown = import.meta.env.VITE_SLATE_SUBDOMAIN_PREFIX;
  if (typeof fromEnv === "string") return fromEnv.trim().toLowerCase();
  return defaultSubdomainPrefix(domain);
};

export const buildSlateAppUrl = (
  app: Pick<Slate.SlateApp, "slug">,
  options: SlateAppUrlOptions = {},
): string => {
  const domain =
    options.appsDomain === undefined
      ? configuredSlateAppsDomain()
      : normalizeDomain(options.appsDomain);
  if (domain === null) return `/s/${encodeURIComponent(app.slug)}/`;
  const prefix =
    options.subdomainPrefix === undefined
      ? configuredSlateSubdomainPrefix(domain)
      : (options.subdomainPrefix ?? "").trim().toLowerCase();
  const base = `https://${prefix}${app.slug}.${domain}/`;
  return options.ticket ? `${base}?__tock_ticket=${encodeURIComponent(options.ticket)}` : base;
};

export const resolveSlateAppUrl = async (
  app: Pick<Slate.SlateApp, "id" | "slug" | "visibility">,
  options: SlateAppUrlOptions = {},
): Promise<string> => {
  const domain =
    options.appsDomain === undefined
      ? configuredSlateAppsDomain()
      : normalizeDomain(options.appsDomain);
  if (domain === null) return `/s/${encodeURIComponent(app.slug)}/`;
  if (app.visibility === "public") {
    await syncControlPlaneApp(app.slug, app.visibility);
    return buildSlateAppUrl(app, { appsDomain: domain, ticket: options.ticket ?? null });
  }
  const ticket =
    options.ticket !== undefined
      ? options.ticket
      : await mintControlPlaneTicket(app.slug, app.visibility);
  return buildSlateAppUrl(app, { appsDomain: domain, ticket });
};
