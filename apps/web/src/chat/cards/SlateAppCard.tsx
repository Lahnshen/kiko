import { BrowserIcon, File02Icon, LinkSquare02Icon } from "@hugeicons/core-free-icons";
import { memo, useEffect } from "react";
import { AppIcon } from "~/components/ui/huge-icon";
import { buildSlateAppUrl, syncControlPlaneApp } from "~/slate/slate-api";

const syncedKeys = new Set<string>();

export interface SlateAppCardProps {
  readonly appId: string;
  readonly slug: string;
  readonly title: string;
  readonly description?: string;
  readonly surface: "document" | "product";
  readonly visibility: "private" | "public";
  readonly versionNumber: number;
}

/**
 * Compact clickable inline link card rendered when Yuki publishes a Slate artifact.
 * Opens the app full-screen on its direct `https://a-<slug>.kiko.works/` origin and
 * auto-syncs the slug to D1 in the background.
 */
export const SlateAppCard = memo(function SlateAppCard({
  slug,
  title,
  description,
  surface,
  visibility,
  versionNumber,
}: SlateAppCardProps) {
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- best-effort background D1 registry sync once per published slug/visibility
  useEffect(() => {
    const key = `${slug}:${visibility}`;
    if (syncedKeys.has(key)) return;
    syncedKeys.add(key);
    void syncControlPlaneApp(slug, visibility).catch(() => {
      syncedKeys.delete(key);
    });
  }, [slug, visibility]);

  const directUrl = buildSlateAppUrl({ slug });
  const isDirectSubdomain = /^https?:\/\//i.test(directUrl);
  const href =
    visibility === "private" && isDirectSubdomain
      ? `/api/control/slate/open/${encodeURIComponent(slug)}`
      : directUrl;
  const hostLabel = isDirectSubdomain ? directUrl.replace(/^https?:\/\//, "").replace(/\/$/, "") : directUrl;
  const metaLabel = `${surface === "document" ? "Document" : "App"} · ${visibility === "public" ? "Public" : "Private"} · v${versionNumber}`;

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Open ${title} (${metaLabel})`}
      title={directUrl}
      className="flex w-full max-w-[380px] items-center gap-3 rounded-xl bg-surface-card px-3 py-2.5 text-left text-primary no-underline transition-colors hover:bg-surface-card-hover"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill-ghost-hover text-secondary">
        <AppIcon
          icon={surface === "document" ? File02Icon : BrowserIcon}
          className="size-4"
          aria-hidden="true"
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-footnote font-medium text-primary">{title}</span>
        <span className="block truncate text-caption text-secondary">
          {description ? `${hostLabel} · ${description}` : `${hostLabel} · ${metaLabel}`}
        </span>
      </span>
      <AppIcon icon={LinkSquare02Icon} className="size-4 shrink-0 text-secondary" aria-hidden="true" />
    </a>
  );
});
