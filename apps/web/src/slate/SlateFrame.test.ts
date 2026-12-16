// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  isTrustedSlateFrameMessage,
  normalizeProbeAudit,
  slateFrameOrigin,
  SlateFrame,
  type SlateFrameHandle,
  type SlateProbeAudit,
} from "./SlateFrame";

const probeAudit = (overrides: Partial<SlateProbeAudit> = {}): SlateProbeAudit => ({
  at: 1_700_000_000_000,
  url: "https://demo.tock.site/",
  title: "Demo",
  viewport: { width: 1024, height: 768 },
  scroll: { width: 1024, height: 768 },
  blank_root: false,
  horizontal_overflow: false,
  overflow_px: 0,
  zero_height_svg: 0,
  broken_image: 0,
  a11y: {
    landmarks: ["main"],
    headings: ["h1: Demo"],
    controls: { buttons: 1, links: 0, inputs: 0 },
    unlabeled: [],
    images_missing_alt: 0,
  },
  nodes: 42,
  text_length: 12,
  ...overrides,
});

let root: Root | undefined;
const container = () =>
  document.body.querySelector("#slate-root") ??
  document.body.appendChild(Object.assign(document.createElement("div"), { id: "slate-root" }));

const render = async (element: ReturnType<typeof createElement>) => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    root ??= createRoot(container());
    await act(async () => root!.render(element));
  } finally {
    consoleError.mockRestore();
  }
};

const frameWindow = (iframe: HTMLIFrameElement, source: WindowProxy) => {
  Object.defineProperty(iframe, "contentWindow", { configurable: true, value: source });
};

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SlateFrame message trust", () => {
  it("requires both the expected origin and the iframe contentWindow", () => {
    const source = {} as MessageEventSource;
    const other = {} as MessageEventSource;
    expect(
      isTrustedSlateFrameMessage(
        { origin: "https://demo.tock.site", source },
        "https://demo.tock.site",
        source,
      ),
    ).toBe(true);
    expect(
      isTrustedSlateFrameMessage(
        { origin: "https://evil.example", source },
        "https://demo.tock.site",
        source,
      ),
    ).toBe(false);
    expect(
      isTrustedSlateFrameMessage(
        { origin: "https://demo.tock.site", source: other },
        "https://demo.tock.site",
        source,
      ),
    ).toBe(false);
    expect(
      isTrustedSlateFrameMessage({ origin: "https://demo.tock.site", source }, null, source),
    ).toBe(false);
    expect(
      isTrustedSlateFrameMessage(
        { origin: "https://demo.tock.site", source },
        "https://demo.tock.site",
        null,
      ),
    ).toBe(false);
  });

  it("resolves the frame origin for absolute and local URLs", () => {
    expect(
      slateFrameOrigin("https://demo.tock.site/?__tock_ticket=t", "https://app.kiko.works/a/demo"),
    ).toBe("https://demo.tock.site");
    expect(slateFrameOrigin("/s/demo/", "https://app.kiko.works/a/demo")).toBe(
      "https://app.kiko.works",
    );
    expect(slateFrameOrigin("not a url", "https://app.kiko.works/")).toBe("https://app.kiko.works");
  });
});

describe("SlateFrame", () => {
  it("normalizes the real probe audit shape", () => {
    const unhealthy = probeAudit({
      blank_root: true,
      horizontal_overflow: true,
      overflow_px: 24,
      zero_height_svg: 2,
      broken_image: 1,
      a11y: {
        landmarks: [],
        headings: [],
        controls: { buttons: 2, links: 1, inputs: 0 },
        unlabeled: ["button#icon"],
        images_missing_alt: 1,
      },
    });
    expect(normalizeProbeAudit(unhealthy, "app-1", "ver-1")).toEqual({
      ok: false,
      appId: "app-1",
      versionId: "ver-1",
      viewport: { width: 1024, height: 768 },
      errors: [],
      warnings: [],
      failedRequests: [],
      layoutIssues: [
        { selector: "#root", message: "Root content is blank", severity: "error" },
        { selector: "html", message: "Page overflows horizontally by 24px", severity: "error" },
        { selector: "svg", message: "2 SVG element(s) have zero height", severity: "error" },
        { selector: "img", message: "1 image(s) failed to load", severity: "error" },
      ],
      a11ySummary: { violations: 2, incomplete: 0, passes: 2 },
    });
    expect(normalizeProbeAudit(probeAudit(), "app-1", "ver-1")).toEqual({
      ok: true,
      appId: "app-1",
      versionId: "ver-1",
      viewport: { width: 1024, height: 768 },
      errors: [],
      warnings: [],
      failedRequests: [],
      layoutIssues: [],
      a11ySummary: { violations: 0, incomplete: 0, passes: 1 },
    });
  });

  it("accepts health only from its iframe origin and posts error telemetry", async () => {
    const onHealthAudit = vi.fn();
    const fetchSpy = vi.fn(
      async () =>
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const source = { postMessage: vi.fn() } as unknown as WindowProxy;
    const other = {
      postMessage: vi.fn(),
      origin: "https://demo.tock.site",
    } as unknown as WindowProxy;
    const raw = probeAudit({
      blank_root: true,
      a11y: {
        landmarks: [],
        headings: [],
        controls: { buttons: 0, links: 0, inputs: 0 },
        unlabeled: [],
        images_missing_alt: 0,
      },
    });

    await render(
      createElement(SlateFrame, {
        appUrl: "https://demo.tock.site/",
        title: "Demo",
        appId: "app-1",
        versionId: "ver-1",
        onHealthAudit,
      }),
    );
    const iframe = container().querySelector("iframe")!;
    expect(iframe.getAttribute("src")).toBe("https://demo.tock.site/");
    expect(iframe.className).toBe("h-full w-full border-0 bg-transparent");
    frameWindow(iframe, source);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "slate:health", audit: raw },
          origin: "https://evil.example",
          source,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "slate:health", audit: raw },
          origin: "https://demo.tock.site",
          source: other,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "slate:health", audit: raw },
          origin: "https://demo.tock.site",
          source,
        }),
      );
    });

    const expected = normalizeProbeAudit(raw, "app-1", "ver-1");
    expect(onHealthAudit).toHaveBeenCalledTimes(1);
    expect(onHealthAudit).toHaveBeenCalledWith(expected);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/slate/apps/app-1/health",
      expect.objectContaining({ method: "POST", body: JSON.stringify(expected) }),
    );
  });

  it("does not report healthy audits", async () => {
    const onHealthAudit = vi.fn();
    const fetchSpy = vi.fn(
      async () =>
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const source = { postMessage: vi.fn() } as unknown as WindowProxy;

    await render(
      createElement(SlateFrame, {
        appUrl: "https://demo.tock.site/",
        title: "Demo",
        appId: "app-1",
        versionId: "ver-1",
        onHealthAudit,
      }),
    );
    const iframe = container().querySelector("iframe")!;
    frameWindow(iframe, source);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "slate:health", audit: probeAudit() },
          origin: "https://demo.tock.site",
          source,
        }),
      );
    });

    expect(onHealthAudit).toHaveBeenCalledWith(
      normalizeProbeAudit(probeAudit(), "app-1", "ver-1"),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts snapshot and act requests only to the expected origin and settles on replies", async () => {
    const outbound: Array<{ readonly message: unknown; readonly origin: string }> = [];
    const source = {
      postMessage: (message: unknown, origin: string) => {
        outbound.push({ message, origin });
      },
    } as unknown as WindowProxy;
    const ref = createRef<SlateFrameHandle>();

    await render(
      createElement(SlateFrame, {
        appUrl: "https://demo.tock.site/",
        title: "Demo",
        appId: "app-1",
        ref,
      }),
    );
    const iframe = container().querySelector("iframe")!;
    frameWindow(iframe, source);

    let snapshotPromise!: Promise<unknown>;
    await act(async () => {
      snapshotPromise = ref.current!.requestSnapshot();
    });
    expect(outbound[0]).toEqual({
      message: { type: "slate:snapshot", requestId: expect.any(String) },
      origin: "https://demo.tock.site",
    });
    const snapshotRequest = outbound[0]!.message as { readonly requestId: string };
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "slate:snapshot:result",
            requestId: snapshotRequest.requestId,
            snapshot: { dataUrl: "data:image/png;base64,abc" },
          },
          origin: "https://demo.tock.site",
          source,
        }),
      );
    });
    await expect(snapshotPromise).resolves.toMatchObject({
      snapshot: { dataUrl: "data:image/png;base64,abc" },
    });

    let actPromise!: Promise<unknown>;
    await act(async () => {
      actPromise = ref.current!.runTestSteps([{ action: "click", selector: "#go" }]);
    });
    expect(outbound[1]).toEqual({
      message: {
        type: "slate:act",
        requestId: expect.any(String),
        steps: [{ action: "click", selector: "#go" }],
      },
      origin: "https://demo.tock.site",
    });
    const actRequest = outbound[1]!.message as { readonly requestId: string };
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "slate:act:result", requestId: actRequest.requestId, ok: true },
          origin: "https://demo.tock.site",
          source,
        }),
      );
    });
    await expect(actPromise).resolves.toMatchObject({ ok: true });
  });
});
