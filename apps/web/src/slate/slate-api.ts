import type { SlateApp, SlateVisibility } from "@kiko/protocol/slate";
import { getAuthToken } from "~/backend/actions";

const PROD_APPS_DOMAIN = "kiko.works";

const defaultSubdomainPrefix = (domain: string): string =>
  domain.toLowerCase() === PROD_APPS_DOMAIN ? "a-" : "";

const normalizeDomain = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const domain = value.trim().replace(/^\.+/, "").replace(/\.+$/, "");
  return domain || null;
};

const configuredSlateAppsDomain = (): string | null => {
  const fromEnv: unknown = import.meta.env.VITE_SLATE_APPS_DOMAIN;
  const configured = normalizeDomain(fromEnv);
  if (configured !== null) return configured;
  return typeof window !== "undefined" && window.location.hostname === "app.kiko.works"
    ? PROD_APPS_DOMAIN
    : null;
};

const configuredSlateSubdomainPrefix = (domain: string): string => {
  const fromEnv: unknown = import.meta.env.VITE_SLATE_SUBDOMAIN_PREFIX;
  if (typeof fromEnv === "string") return fromEnv.trim().toLowerCase();
  return defaultSubdomainPrefix(domain);
};

export const buildSlateAppUrl = (app: Pick<SlateApp, "slug">): string => {
  const domain = configuredSlateAppsDomain();
  if (domain === null) return `/s/${encodeURIComponent(app.slug)}/`;
  const prefix = configuredSlateSubdomainPrefix(domain);
  return `https://${prefix}${app.slug}.${domain}/`;
};

export const syncControlPlaneApp = async (
  slug: string,
  visibility: SlateVisibility,
): Promise<void> => {
  try {
    const token = await getAuthToken();
    const response = await fetch("/api/control/slate/apps", {
      method: "POST",
      credentials: "include",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify({ slug, visibility }),
    });
    await response.body?.cancel();
  } catch {
    // Best effort: local dev runs without the control plane.
  }
};
