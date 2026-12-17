import {
  ArrowLeft01Icon,
  Copy01Icon,
  Delete02Icon,
  LinkSquare02Icon,
  RefreshIcon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Button, buttonClass, IconButton } from "~/components/ui/button";
import { AppIcon } from "~/components/ui/huge-icon";
import { toast } from "~/components/ui/toast";
import { reportAndNull } from "~/lib/expected";
import { SlateFrame } from "./SlateFrame";
import type { SlateAppRecord } from "./slate-api";
import {
  buildSlateAppUrl,
  resolveSlateAppUrl,
  slateApi,
  syncControlPlaneApp,
  unregisterControlPlaneApp,
} from "./slate-api";

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly app: SlateAppRecord; readonly appUrl: string };

const messageOf = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
};

const resolveShareLink = (value: string, app: Pick<SlateAppRecord, "slug">): string => {
  if (/^https?:\/\//i.test(value) || value.startsWith("/")) {
    return new URL(value, window.location.origin).href;
  }
  const base = new URL(buildSlateAppUrl(app, { ticket: null }), window.location.origin).href;
  return `${base}?__slate_share=${encodeURIComponent(value)}`;
};

export function SlatePage({ slug }: { readonly slug: string }) {
  return <SlatePageContent key={slug} slug={slug} />;
}

function SlatePageContent({ slug }: { readonly slug: string }) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [loadNonce, setLoadNonce] = useState(0);
  const [frameKey, setFrameKey] = useState(0);
  const [shareLinkActive, setShareLinkActive] = useState(false);

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the Slate app and private-app ticket when the /a/:slug route mounts or retries
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setState({ status: "loading" });
      try {
        const app = await slateApi.get(slug);
        const appUrl = await resolveSlateAppUrl(app);
        if (!cancelled) setState({ status: "ready", app, appUrl });
      } catch (error) {
        if (!cancelled)
          setState({ status: "error", message: messageOf(error, "Unable to load app.") });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [loadNonce, slug]);

  if (state.status === "loading") {
    return (
      <main className="flex h-dvh w-full items-center justify-center bg-canvas text-body text-muted">
        Loading app…
      </main>
    );
  }

  if (state.status === "error") {
    return (
      <main className="flex h-dvh w-full flex-col items-center justify-center gap-4 bg-canvas px-6 text-center text-body text-secondary">
        <p className="m-0 max-w-md">{state.message}</p>
        <Button type="button" size="sm" onClick={() => setLoadNonce((value) => value + 1)}>
          Retry
        </Button>
      </main>
    );
  }

  const { app } = state;
  const hasShareLink = shareLinkActive || app.hasShareLink === true;
  const update = async (action: () => Promise<SlateAppRecord>) => {
    try {
      const next = await action();
      if (next.hasShareLink !== undefined) setShareLinkActive(next.hasShareLink);
      const appUrl = await resolveSlateAppUrl(next);
      setState({ status: "ready", app: next, appUrl });
      setFrameKey((value) => value + 1);
    } catch (error) {
      setState({ status: "error", message: messageOf(error, "Action failed.") });
    }
  };

  const handleReload = async () => {
    try {
      const appUrl = await resolveSlateAppUrl(app);
      setState({ status: "ready", app, appUrl });
      setFrameKey((value) => value + 1);
    } catch (error) {
      setState({ status: "error", message: messageOf(error, "Unable to reload app.") });
    }
  };

  const handleOpen = async () => {
    try {
      const appUrl = await resolveSlateAppUrl(app);
      window.open(appUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      setState({ status: "error", message: messageOf(error, "Unable to open app.") });
    }
  };

  const handleToggleVisibility = () =>
    update(async () => {
      const next = await slateApi.setVisibility(
        app.id,
        app.visibility === "private" ? "public" : "private",
      );
      await syncControlPlaneApp(next.slug, next.visibility);
      return next;
    });

  const handleDelete = async () => {
    if (!window.confirm(`Delete "${app.title}"? This cannot be undone.`)) return;
    try {
      await slateApi.remove(app.id);
      await unregisterControlPlaneApp(app.slug);
      window.location.assign("/a");
    } catch (error) {
      setState({ status: "error", message: messageOf(error, "Unable to delete app.") });
    }
  };

  const handleCreateShareLink = async () => {
    try {
      const created = await slateApi.createShareLink(app.id, app.activeVersionId);
      const link = resolveShareLink(created, app);
      setShareLinkActive(true);
      const copied = await copyToClipboard(link);
      if (copied) {
        toast.success("Share link copied", "Pinned to this version. Revoke it anytime.");
      } else {
        toast.info("Share link ready", link);
      }
    } catch (error) {
      toast.error(messageOf(error, "Unable to create a share link."));
    }
  };

  const handleRevokeShareLink = async () => {
    try {
      await slateApi.revokeShareLink(app.id);
      setShareLinkActive(false);
      toast.success("Share link revoked");
    } catch (error) {
      toast.error(messageOf(error, "Unable to revoke the share link."));
    }
  };

  const copyLink = async () => {
    const url =
      app.visibility === "private"
        ? `${window.location.origin}/a/${app.slug}`
        : new URL(buildSlateAppUrl(app, { ticket: null }), window.location.origin).href;
    const copied = await copyToClipboard(url);
    if (copied) toast.success("Link copied");
    else toast.error("Unable to copy link");
  };

  return (
    <main className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-primary">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface-subtle px-3">
        <Link to="/a" className={buttonClass("quiet", "sm")}>
          <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
          <span>Apps</span>
        </Link>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h1 className="m-0 truncate font-title text-body font-medium text-primary">
            {app.title}
          </h1>
          <span className="shrink-0 rounded-full bg-fill-ghost-hover px-2 py-0.5 text-caption text-secondary">
            {app.surface === "document" ? "Document" : "App"}
          </span>
          <span className="shrink-0 text-caption text-muted">v{app.versionNumber}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            label="Reload"
            tooltip={false}
            variant="quiet"
            onClick={() => void handleReload()}
          >
            <AppIcon icon={RefreshIcon} className="size-4" />
          </IconButton>
          <IconButton
            label="Open in new tab"
            tooltip={false}
            variant="quiet"
            onClick={() => void handleOpen()}
          >
            <AppIcon icon={LinkSquare02Icon} className="size-4" />
          </IconButton>
          <IconButton
            label={app.visibility === "private" ? "Make public" : "Make private"}
            tooltip={false}
            variant="quiet"
            onClick={() => void handleToggleVisibility()}
          >
            <AppIcon
              icon={app.visibility === "private" ? ViewOffIcon : ViewIcon}
              className="size-4"
            />
          </IconButton>
          <IconButton label="Copy link" tooltip={false} variant="quiet" onClick={() => void copyLink()}>
            <AppIcon icon={Copy01Icon} className="size-4" />
          </IconButton>
          <Button
            type="button"
            size="sm"
            variant="quiet"
            onClick={() => void handleCreateShareLink()}
          >
            <AppIcon icon={LinkSquare02Icon} className="size-3.5" />
            <span>Share link</span>
          </Button>
          {hasShareLink ? (
            <Button
              type="button"
              size="sm"
              variant="quiet"
              onClick={() => void handleRevokeShareLink()}
            >
              <span>Revoke link</span>
            </Button>
          ) : null}
          <IconButton
            label="Delete"
            tooltip={false}
            variant="quiet"
            onClick={() => void handleDelete()}
          >
            <AppIcon icon={Delete02Icon} className="size-4" />
          </IconButton>
        </div>
      </header>
      <div className="min-h-0 flex-1">
        <SlateFrame
          key={frameKey}
          appUrl={state.appUrl}
          title={app.title}
          appId={app.id}
          versionId={app.activeVersionId}
          onHealthAudit={(audit) => {
            void slateApi.reportHealth(app.id, audit).catch(reportAndNull);
          }}
        />
      </div>
    </main>
  );
}
