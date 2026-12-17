import { BrowserIcon, File02Icon, LinkSquare02Icon } from "@hugeicons/core-free-icons";
import { useRouter } from "@tanstack/react-router";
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
 * Compact clickable inline card rendered when Yuki publishes a Slate artifact.
 * Auto-syncs the app slug to the control-plane D1 registry so `a-<slug>.kiko.works`
 * works immediately without visiting `/a/:slug` first.
 */
export const SlateAppCard = memo(function SlateAppCard({
  slug,
  title,
  description,
  surface,
  visibility,
  versionNumber,
}: SlateAppCardProps) {
  let router: ReturnType<typeof useRouter> | undefined;
  try {
    router = useRouter({ warn: false });
  } catch {
    router = undefined;
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- best-effort background D1 registry sync once per published slug/visibility
  useEffect(() => {
    const key = `${slug}:${visibility}`;
    if (syncedKeys.has(key)) return;
    syncedKeys.add(key);
    void syncControlPlaneApp(slug, visibility).catch(() => {
      syncedKeys.delete(key);
    });
  }, [slug, visibility]);

  const inAppPath = `/a/${encodeURIComponent(slug)}`;
  const externalUrl = buildSlateAppUrl({ slug });
  const isExternalSubdomain = /^https?:\/\//i.test(externalUrl);
  const metaLabel = `${surface === "document" ? "Document" : "App"} · ${visibility === "public" ? "Public" : "Private"} · v${versionNumber}`;

  const handleOpenInApp = () => {
    if (router) {
      void router.navigate({ to: "/a/$slug", params: { slug } });
    } else if (typeof window !== "undefined") {
      window.location.assign(inAppPath);
    }
  };

  return (
    <div className="flex w-full max-w-[380px] items-center gap-1.5 rounded-xl bg-surface-card p-1.5 transition-colors hover:bg-surface-card-hover">
      <button
        type="button"
        onClick={handleOpenInApp}
        aria-label={`Open ${title} (${metaLabel})`}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-2 py-1 text-left"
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
            {description ? `${metaLabel} · ${description}` : metaLabel}
          </span>
        </span>
      </button>
      <a
        href={visibility === "public" && isExternalSubdomain ? externalUrl : inAppPath}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${title} in a new tab`}
        title={visibility === "public" && isExternalSubdomain ? externalUrl : inAppPath}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary"
      >
        <AppIcon icon={LinkSquare02Icon} className="size-4" aria-hidden="true" />
      </a>
    </div>
  );
});
