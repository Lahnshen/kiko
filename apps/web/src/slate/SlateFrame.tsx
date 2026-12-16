import * as Slate from "@kiko/protocol/slate";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { reportAndNull } from "~/lib/expected";
import { slateApi } from "./slate-api";

const REQUEST_TIMEOUT_MS = 10_000;

export type SlateTestStep = Readonly<Record<string, unknown>>;
export type SlateFrameReply = Readonly<Record<string, unknown>>;

export interface SlateFrameHandle {
  requestSnapshot(): Promise<SlateFrameReply>;
  runTestSteps(steps: readonly SlateTestStep[]): Promise<SlateFrameReply>;
}

export interface SlateFrameProps {
  readonly appUrl: string;
  readonly title: string;
  readonly appId: string;
  readonly versionId?: string;
  readonly onHealthAudit?: (audit: Slate.SlateHealthAudit) => void;
  readonly ref?: Ref<SlateFrameHandle>;
}

type SlateFrameRequest =
  | { readonly type: "slate:snapshot" }
  | { readonly type: "slate:act"; readonly steps: readonly SlateTestStep[] };

type SlateFrameOutbound = SlateFrameRequest & { readonly requestId: string };

interface PendingRequest {
  readonly resolve: (reply: SlateFrameReply) => void;
  readonly reject: (error: Error) => void;
  readonly timer: number;
}

const ProbeAudit = Schema.Struct({
  at: Schema.optionalKey(Schema.Number),
  url: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  viewport: Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  scroll: Schema.optionalKey(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
  blank_root: Schema.Boolean,
  horizontal_overflow: Schema.Boolean,
  overflow_px: Schema.Number,
  zero_height_svg: Schema.Number,
  broken_image: Schema.Number,
  a11y: Schema.Struct({
    landmarks: Schema.Array(Schema.String),
    headings: Schema.Array(Schema.String),
    controls: Schema.Struct({
      buttons: Schema.Number,
      links: Schema.Number,
      inputs: Schema.Number,
    }),
    unlabeled: Schema.Array(Schema.String),
    images_missing_alt: Schema.Number,
  }),
  nodes: Schema.Number,
  text_length: Schema.Number,
});

export type SlateProbeAudit = typeof ProbeAudit.Type;

const HealthMessage = Schema.Struct({
  type: Schema.Literal("slate:health"),
  audit: ProbeAudit,
});
const decodeHealthMessage = Schema.decodeUnknownOption(HealthMessage);

export const normalizeProbeAudit = (
  probe: SlateProbeAudit,
  appId: string,
  versionId: string,
): Slate.SlateHealthAudit => {
  const layoutIssues: Array<Slate.SlateHealthAudit["layoutIssues"][number]> = [];
  if (probe.blank_root) {
    layoutIssues.push({
      selector: "#root",
      message: "Root content is blank",
      severity: "error",
    });
  }
  if (probe.horizontal_overflow) {
    layoutIssues.push({
      selector: "html",
      message: `Page overflows horizontally by ${probe.overflow_px}px`,
      severity: "error",
    });
  }
  if (probe.zero_height_svg > 0) {
    layoutIssues.push({
      selector: "svg",
      message: `${probe.zero_height_svg} SVG element(s) have zero height`,
      severity: "error",
    });
  }
  if (probe.broken_image > 0) {
    layoutIssues.push({
      selector: "img",
      message: `${probe.broken_image} image(s) failed to load`,
      severity: "error",
    });
  }
  const { a11y } = probe;
  const a11yViolations = a11y.unlabeled.length + a11y.images_missing_alt;
  const totalControls = a11y.controls.buttons + a11y.controls.links + a11y.controls.inputs;
  return {
    ok: layoutIssues.length === 0 && a11yViolations === 0,
    appId,
    versionId,
    viewport: probe.viewport,
    errors: [],
    warnings: [],
    failedRequests: [],
    layoutIssues,
    a11ySummary: {
      violations: a11yViolations,
      incomplete: 0,
      passes: Math.max(0, totalControls - a11y.unlabeled.length),
    },
  };
};

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const slateFrameOrigin = (appUrl: string, base?: string): string | null => {
  try {
    return new URL(appUrl, base ?? window.location.href).origin;
  } catch {
    return null;
  }
};

export const isTrustedSlateFrameMessage = (
  event: Pick<MessageEvent, "origin" | "source">,
  expectedOrigin: string | null,
  expectedSource: MessageEventSource | null,
): boolean =>
  expectedOrigin !== null &&
  expectedSource !== null &&
  event.origin === expectedOrigin &&
  event.source === expectedSource;

export function SlateFrame({
  appUrl,
  title,
  appId,
  versionId = "",
  onHealthAudit,
  ref,
}: SlateFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const pendingRef = useRef(new Map<string, PendingRequest>());

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- subscribes to postMessage health and request replies from the app iframe while it is mounted
  useEffect(() => {
    const expectedOrigin = slateFrameOrigin(appUrl);
    const pending = pendingRef.current;
    const onMessage = (event: MessageEvent) => {
      const source = iframeRef.current?.contentWindow ?? null;
      if (!isTrustedSlateFrameMessage(event, expectedOrigin, source)) return;
      const health = decodeHealthMessage(event.data);
      if (Option.isSome(health)) {
        const audit = normalizeProbeAudit(health.value.audit, appId, versionId);
        onHealthAudit?.(audit);
        if (!audit.ok || audit.errors.length > 0 || audit.layoutIssues.length > 0) {
          void slateApi.reportHealth(appId, audit).catch(reportAndNull);
        }
        return;
      }
      if (!isRecord(event.data)) return;
      const requestId = event.data.requestId;
      if (typeof requestId !== "string") return;
      const entry = pending.get(requestId);
      if (!entry) return;
      window.clearTimeout(entry.timer);
      pending.delete(requestId);
      entry.resolve(event.data);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      for (const entry of pending.values()) {
        window.clearTimeout(entry.timer);
        entry.reject(new Error("Slate frame unmounted"));
      }
      pending.clear();
    };
  }, [appUrl, appId, versionId, onHealthAudit]);

  const sendRequest = useCallback(
    (request: SlateFrameRequest): Promise<SlateFrameReply> => {
      const frame = iframeRef.current?.contentWindow;
      const origin = slateFrameOrigin(appUrl);
      if (!frame || origin === null) return Promise.reject(new Error("Slate frame is not ready"));
      const requestId = crypto.randomUUID();
      const pending = pendingRef.current;
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("Slate frame request timed out"));
        }, REQUEST_TIMEOUT_MS);
        pending.set(requestId, { resolve, reject, timer });
        const message: SlateFrameOutbound = { ...request, requestId };
        frame.postMessage(message, origin);
      });
    },
    [appUrl],
  );

  const requestSnapshot = useCallback(() => sendRequest({ type: "slate:snapshot" }), [sendRequest]);
  const runTestSteps = useCallback(
    (steps: readonly SlateTestStep[]) => sendRequest({ type: "slate:act", steps }),
    [sendRequest],
  );

  useImperativeHandle(ref, () => ({ requestSnapshot, runTestSteps }), [
    requestSnapshot,
    runTestSteps,
  ]);

  return (
    <iframe
      ref={iframeRef}
      src={appUrl}
      title={title}
      className="h-full w-full border-0 bg-transparent"
    />
  );
}
