import type { SlateApp } from "@kiko/protocol/slate";
import { ArrowLeft01Icon, ArrowRight01Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button, buttonClass, IconButton } from "~/components/ui/button";
import { AppIcon } from "~/components/ui/huge-icon";
import { buildSlateAppUrl, slateApi } from "./slate-api";

type ListState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly apps: readonly SlateApp[] };

const messageOf = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const formatUpdatedAt = (timestamp: number): string => {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "Updated recently";
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `Updated ${days}d ago`;
  return `Updated ${new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  })}`;
};

function SurfaceBadge({ surface }: { readonly surface: SlateApp["surface"] }) {
  return (
    <span className="shrink-0 rounded-full bg-fill-ghost-hover px-2 py-0.5 text-caption text-secondary">
      {surface === "document" ? "Document" : "Product"}
    </span>
  );
}

function VisibilityBadge({ visibility }: { readonly visibility: SlateApp["visibility"] }) {
  return (
    <span
      className={
        visibility === "private"
          ? "shrink-0 rounded-full bg-fill-ghost-hover px-2 py-0.5 text-caption text-muted"
          : "shrink-0 rounded-full bg-fill-ghost-hover px-2 py-0.5 text-caption text-primary"
      }
    >
      {visibility === "private" ? "Private" : "Public"}
    </span>
  );
}

function AppRow({ app }: { readonly app: SlateApp }) {
  const directUrl = buildSlateAppUrl({ slug: app.slug });
  const isDirectSubdomain = /^https?:\/\//i.test(directUrl);
  const href =
    app.visibility === "private" && isDirectSubdomain
      ? `/api/control/slate/open/${encodeURIComponent(app.slug)}`
      : directUrl;
  const hostLabel = isDirectSubdomain
    ? directUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")
    : directUrl;

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="group flex items-center gap-3 rounded-xl border border-line bg-surface-subtle px-4 py-3 text-primary no-underline transition-colors duration-fast hover:bg-fill-ghost-hover"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-title text-body font-medium text-primary">
            {app.title}
          </span>
          <SurfaceBadge surface={app.surface} />
          <VisibilityBadge visibility={app.visibility} />
        </div>
        <div className="flex min-w-0 items-center gap-2 text-caption text-muted">
          <span className="truncate">{hostLabel}</span>
          <span aria-hidden="true">·</span>
          <span className="shrink-0">{formatUpdatedAt(app.updatedAt)}</span>
        </div>
      </div>
      <AppIcon
        icon={ArrowRight01Icon}
        className="size-4 shrink-0 text-muted transition-transform duration-fast group-hover:translate-x-0.5"
      />
    </a>
  );
}

export default SlateIndexPage;

export function SlateIndexPage() {
  const [state, setState] = useState<ListState>({ status: "loading" });
  const [loadNonce, setLoadNonce] = useState(0);

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the Slate app directory from the backend when /a mounts or retries
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setState({ status: "loading" });
      try {
        const apps = await slateApi.list();
        if (!cancelled) setState({ status: "ready", apps });
      } catch (error) {
        if (!cancelled)
          setState({ status: "error", message: messageOf(error, "Unable to load apps.") });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [loadNonce]);

  return (
    <main className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-primary">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface-subtle px-3">
        <Link to="/" className={buttonClass("quiet", "sm")}>
          <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
          <span>Back to chat</span>
        </Link>
        <h1 className="m-0 min-w-0 flex-1 truncate font-title text-body font-medium text-primary">
          Apps
        </h1>
        <IconButton
          label="Refresh"
          tooltip={false}
          variant="quiet"
          onClick={() => setLoadNonce((value) => value + 1)}
        >
          <AppIcon icon={RefreshIcon} className="size-4" />
        </IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-2 p-4">
          {state.status === "loading" && <p className="m-0 py-6 text-body text-muted">Loading apps…</p>}
          {state.status === "error" && (
            <div className="flex flex-col items-center gap-4 py-12 text-center text-body text-secondary">
              <p className="m-0 max-w-md">{state.message}</p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setLoadNonce((value) => value + 1)}
              >
                Retry
              </Button>
            </div>
          )}
          {state.status === "ready" && state.apps.length === 0 && (
            <div className="flex flex-col items-center gap-3 py-12 text-center text-body text-secondary">
              <p className="m-0">No apps yet. Ask Yuki to build one.</p>
              <Link to="/" className={buttonClass("secondary", "sm")}>
                Back to chat
              </Link>
            </div>
          )}
          {state.status === "ready" &&
            state.apps.map((app) => <AppRow key={app.id} app={app} />)}
        </div>
      </div>
    </main>
  );
}
