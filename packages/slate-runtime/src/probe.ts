import type { SlateAudit } from "./audit";
import { scheduleCrashOverlay } from "./crash-overlay";

interface ErrorReport {
  readonly kind: string;
  readonly message: string;
  readonly stack?: string;
  readonly source: string;
  readonly timestamp: number;
  readonly status?: number;
  readonly method?: string;
  readonly url?: string;
}

interface ActStep {
  readonly action?: string;
  readonly kind?: string;
  readonly op?: string;
  readonly type?: string;
  readonly selector?: string;
  readonly label?: string;
  readonly target?: string;
  readonly name?: string;
  readonly text?: string;
  readonly value?: string;
  readonly option?: string;
  readonly optionLabel?: string;
  readonly screenshot?: boolean;
  readonly capture?: boolean;
}

const reported = new Map<string, number>();
let nativeFetch: typeof window.fetch;
let basePath = "/";
const MAX_TEXT = 4000;
const MAX_STACK = 8000;

export const SLATE_PROBE_FILENAME = "probe.js";

function readBasePath(): string {
  try {
    const raw =
      document.querySelector('meta[name="slate-base"]')?.getAttribute("content")?.trim() || "/";
    const rooted = raw.startsWith("/") ? raw : `/${raw}`;
    return rooted.endsWith("/") ? rooted : `${rooted}/`;
  } catch {
    return "/";
  }
}

function rewriteUrl(raw: string): string {
  if (basePath === "/") return raw;
  if (raw.startsWith("/api/")) return `${basePath}${raw.slice(1)}`;
  const origin = window.location.origin;
  if (raw.startsWith(`${origin}/api/`)) {
    return `${origin}${basePath}${raw.slice(origin.length + 1)}`;
  }
  return rewriteScopedPrefixUrl(raw, "/events");
}

function rewriteScopedPrefixUrl(raw: string, prefix: string): string {
  if (basePath === "/") return raw;
  const origin = window.location.origin;
  const candidates: Array<{ readonly value: string; readonly outPrefix: string }> = [
    { value: raw, outPrefix: "" },
  ];
  if (raw.startsWith(`${origin}/`)) {
    candidates.push({ value: raw.slice(origin.length), outPrefix: origin });
  }
  for (const candidate of candidates) {
    if (
      candidate.value === prefix ||
      candidate.value.startsWith(`${prefix}?`) ||
      candidate.value.startsWith(`${prefix}/`)
    ) {
      return `${candidate.outPrefix}${basePath}${candidate.value.slice(1)}`;
    }
  }
  return raw;
}

function rewriteEventSourceUrl(raw: string | URL): string | URL {
  const value = typeof raw === "string" ? raw : raw.href;
  const rewritten = rewriteScopedPrefixUrl(value, "/events");
  return rewritten === value ? raw : rewritten;
}

function rewriteWebSocketUrl(raw: string | URL): string | URL {
  if (basePath === "/") return raw;
  const value = typeof raw === "string" ? raw : raw.href;
  const wsOrigin = window.location.origin.replace(/^http/, "ws");
  const scopedPrefix = `${wsOrigin}${basePath}`;
  if (value === "/ws" || value.startsWith("/ws?") || value.startsWith("/ws/")) {
    return `${scopedPrefix}${value.slice(1)}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(value, window.location.origin);
  } catch {
    return raw;
  }
  if (
    (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
    parsed.host !== window.location.host
  ) {
    return raw;
  }
  const rest = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (!(rest === "/ws" || rest.startsWith("/ws?") || rest.startsWith("/ws/"))) return raw;
  const rewritten = `${scopedPrefix}${rest.slice(1)}`;
  return typeof raw === "string" ? rewritten : new URL(rewritten);
}

function installScopedTransports(): void {
  if (basePath === "/") return;
  const NativeEventSource = window.EventSource;
  if (typeof NativeEventSource === "function") {
    try {
      window.EventSource = new Proxy(NativeEventSource, {
        construct(target, args) {
          const [url, init] = args as [string | URL, EventSourceInit | undefined];
          const rewritten = rewriteEventSourceUrl(url);
          return Reflect.construct(target, init === undefined ? [rewritten] : [rewritten, init]);
        },
      }) as typeof EventSource;
    } catch {
      // Some runtimes expose read-only globals; leave the native constructor in place.
    }
  }
  const NativeWebSocket = window.WebSocket;
  if (typeof NativeWebSocket === "function") {
    try {
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args) {
          const [url, protocols] = args as [string | URL, string | string[] | undefined];
          const rewritten = rewriteWebSocketUrl(url);
          return Reflect.construct(
            target,
            protocols === undefined ? [rewritten] : [rewritten, protocols],
          );
        },
      }) as typeof WebSocket;
    } catch {
      // Some runtimes expose read-only globals; leave the native constructor in place.
    }
  }
}

function rewriteFetchInput(input: RequestInfo | URL): RequestInfo | URL {
  if (basePath === "/") return input;
  if (typeof input === "string") return rewriteUrl(input);
  if (input instanceof URL) {
    const rewritten = rewriteUrl(input.href);
    return rewritten === input.href ? input : rewritten;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    const rewritten = rewriteUrl(input.url);
    if (rewritten === input.url) return input;
    return new Request(rewritten, input);
  }
  return input;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function formatArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  if (typeof value === "object" && value !== null) {
    try {
      const json = JSON.stringify(value);
      if (json) return json;
    } catch {}
  }
  return String(value);
}

function formatArgs(args: readonly unknown[]): string {
  return truncate(args.map(formatArg).join(" "), MAX_TEXT);
}

function sendToParent(message: unknown): void {
  try {
    if (window.parent && window.parent !== window) window.parent.postMessage(message, "*");
  } catch {}
}

function reportError(
  kind: string,
  message: string,
  stack?: string,
  extra?: Partial<ErrorReport>,
): void {
  const key = `${kind}:${message}`;
  const now = Date.now();
  const last = reported.get(key);
  if (last !== undefined && now - last < 2000) return;
  reported.set(key, now);
  if (reported.size > 200) reported.clear();
  const payload: ErrorReport = {
    kind,
    message: truncate(message, MAX_TEXT),
    stack: stack ? truncate(stack, MAX_STACK) : undefined,
    source: window.location.href,
    timestamp: now,
    ...extra,
  };
  try {
    void nativeFetch(`${basePath}_error`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  } catch {}
  sendToParent({ type: "slate:error", error: payload });
}

function installErrorCapture(): void {
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    const errorArg = args.find((arg): arg is Error => arg instanceof Error);
    reportError("console.error", formatArgs(args), errorArg?.stack);
    originalError.apply(console, args);
  };
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const text = formatArgs(args);
    if (
      /Warning:|React does not recognize|validateDOMNesting|Each child in a list|Cannot update a component|useLayoutEffect/i.test(
        text,
      )
    ) {
      const errorArg = args.find((arg): arg is Error => arg instanceof Error);
      reportError("console.warn", text, errorArg?.stack);
    }
    originalWarn.apply(console, args);
  };
  window.addEventListener("error", (event) => {
    if (event.error) {
      const error = event.error instanceof Error ? event.error : undefined;
      const msg = event.message || (error ? `${error.name}: ${error.message}` : String(event.error));
      reportError("error", msg, error?.stack);
      scheduleCrashOverlay(msg);
    }
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    if (reason instanceof Error) {
      const msg = reason.message || reason.name;
      reportError("unhandledrejection", msg, reason.stack);
      scheduleCrashOverlay(msg);
    } else {
      const msg = formatArgs([reason]);
      reportError("unhandledrejection", msg);
      scheduleCrashOverlay(msg);
    }
  });
  const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const isApi = (() => {
      try {
        return /(^|\/)api(\/|$)/.test(new URL(url, window.location.href).pathname);
      } catch {
        return false;
      }
    })();
    try {
      const response = await nativeFetch(rewriteFetchInput(input), init);
      if (isApi && response.status >= 400) {
        reportError("fetch", `${method} ${url} returned ${response.status}`, undefined, {
          status: response.status,
          method,
          url,
        });
      }
      return response;
    } catch (error) {
      if (isApi) {
        reportError(
          "fetch",
          `${method} ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
          error instanceof Error ? error.stack : undefined,
          { method, url },
        );
      }
      throw error;
    }
  };
  const currentFetch = window.fetch;
  window.fetch = Object.assign(wrappedFetch, {
    preconnect:
      typeof currentFetch.preconnect === "function"
        ? currentFetch.preconnect.bind(currentFetch)
        : undefined,
  }) as typeof window.fetch;
}

function truncateText(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function elementLabel(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : "";
  const aria = el.getAttribute("aria-label");
  if (aria) return `${tag}${id}[aria-label="${truncateText(aria, 32)}"]`;
  return `${tag}${id}`;
}

function computeAudit(): SlateAudit {
  const doc = document;
  const root = doc.getElementById("root") ?? doc.querySelector("article.doc") ?? doc.body;
  const rootRect = root ? root.getBoundingClientRect() : { height: 0 };
  const text = (root?.textContent ?? "").replace(/\s+/g, " ").trim();
  const hasVisual = Boolean(
    root?.querySelector("svg,img,canvas,video,iframe,picture,input,button,select,textarea"),
  );
  const blank_root = !root || rootRect.height === 0 || (text.length === 0 && !hasVisual);
  const docEl = doc.documentElement;
  const scrollWidth = Math.max(docEl.scrollWidth, doc.body?.scrollWidth ?? 0);
  const clientWidth = docEl.clientWidth || window.innerWidth || 0;
  const overflowPx = Math.max(0, scrollWidth - clientWidth);
  let zeroSvg = 0;
  for (const svg of doc.querySelectorAll("svg")) {
    if (svg.getClientRects().length === 0) continue;
    const style = window.getComputedStyle(svg);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (svg.getBoundingClientRect().height < 1) zeroSvg += 1;
  }
  let brokenImages = 0;
  for (const img of doc.querySelectorAll("img")) {
    const hasSource = Boolean(img.currentSrc || img.getAttribute("src"));
    if (hasSource && img.complete && img.naturalWidth === 0) brokenImages += 1;
  }
  const landmarks: string[] = [];
  for (const el of doc.querySelectorAll(
    "header,nav,main,footer,aside,section[aria-label],[role=banner],[role=navigation],[role=main],[role=contentinfo],[role=complementary],[role=region]",
  )) {
    if (landmarks.length >= 12) break;
    landmarks.push(elementLabel(el));
  }
  const headings: string[] = [];
  for (const el of doc.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    if (headings.length >= 12) break;
    headings.push(`${el.tagName.toLowerCase()}: ${truncateText(el.textContent ?? "", 80)}`);
  }
  const buttons = doc.querySelectorAll("button,[role=button]");
  const links = doc.querySelectorAll("a[href]");
  const inputs = doc.querySelectorAll("input,select,textarea");
  const unlabeled: string[] = [];
  const hasAccessibleName = (el: Element): boolean => {
    if (el.getAttribute("aria-label")) return true;
    if (el.getAttribute("aria-labelledby")) return true;
    if (el.getAttribute("title")) return true;
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      if (el.labels && el.labels.length > 0) return true;
    }
    if (
      el instanceof HTMLInputElement &&
      ["hidden", "submit", "reset", "button"].includes(el.type)
    ) {
      return true;
    }
    if (el.tagName === "IMG") return el.hasAttribute("alt");
    return (el.textContent ?? "").trim().length > 0;
  };
  const addUnlabeled = (el: Element) => {
    if (unlabeled.length < 12 && !hasAccessibleName(el)) unlabeled.push(elementLabel(el));
  };
  for (const el of buttons) addUnlabeled(el);
  for (const el of links) addUnlabeled(el);
  for (const el of inputs) addUnlabeled(el);
  let imagesMissingAlt = 0;
  for (const img of doc.querySelectorAll("img")) {
    if (!img.hasAttribute("alt") && img.getAttribute("aria-hidden") !== "true")
      imagesMissingAlt += 1;
  }
  return {
    at: Date.now(),
    url: window.location.href,
    title: doc.title,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scroll: {
      width: scrollWidth,
      height: Math.max(docEl.scrollHeight, doc.body?.scrollHeight ?? 0),
    },
    blank_root,
    horizontal_overflow: overflowPx > 1,
    overflow_px: overflowPx,
    zero_height_svg: zeroSvg,
    broken_image: brokenImages,
    a11y: {
      landmarks,
      headings,
      controls: { buttons: buttons.length, links: links.length, inputs: inputs.length },
      unlabeled,
      images_missing_alt: imagesMissingAlt,
    },
    nodes: doc.querySelectorAll("*").length,
    text_length: text.length,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => resolve());
    } else {
      window.setTimeout(resolve, 16);
    }
  });
}

function accessibleName(el: Element): string {
  const aria = el.getAttribute("aria-label");
  if (aria) return aria.trim();
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    if (text) return text;
  }
  const title = el.getAttribute("title");
  if (title) return title.trim();
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  if (text) return text;
  if (el instanceof HTMLInputElement) return (el.value || el.placeholder || "").trim();
  if (el instanceof HTMLTextAreaElement) return (el.placeholder ?? "").trim();
  return "";
}

function findByLabel(label: string): Element | null {
  const needle = label.trim().toLowerCase();
  const candidates = Array.from(
    document.querySelectorAll("button,a,input,textarea,select,label,[role],[aria-label],[title]"),
  );
  let partial: Element | null = null;
  for (const el of candidates) {
    const name = accessibleName(el).toLowerCase();
    if (!name) continue;
    if (name === needle) return el;
    if (!partial && (name.includes(needle) || needle.includes(name))) partial = el;
  }
  return partial;
}

function resolveTarget(step: ActStep): Element {
  if (typeof step.selector === "string" && step.selector.length > 0) {
    const el = document.querySelector(step.selector);
    if (!el) throw new Error(`No element matches selector "${step.selector}"`);
    return el;
  }
  const label =
    typeof step.label === "string"
      ? step.label
      : typeof step.target === "string"
        ? step.target
        : typeof step.name === "string"
          ? step.name
          : undefined;
  if (!label) throw new Error("Action step needs a selector or accessible label");
  const el = findByLabel(label);
  if (!el) throw new Error(`No element found with accessible label "${label}"`);
  if (el instanceof HTMLLabelElement && el.control) return el.control;
  return el;
}

function stepAction(step: ActStep): string {
  const direct = step.action ?? step.kind ?? step.op;
  if (typeof direct === "string") return direct.toLowerCase();
  if (typeof step.type === "string" && ["click", "type", "fill", "select"].includes(step.type)) {
    return step.type.toLowerCase();
  }
  throw new Error("Action step needs action: click, type, or select");
}

function setNativeValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function dispatchInputChange(el: Element): void {
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function runStep(step: ActStep): Promise<void> {
  const action = stepAction(step);
  if (action === "click") {
    const el = resolveTarget(step);
    if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) {
      if (el.disabled) throw new Error("Target is disabled");
    }
    if (el instanceof HTMLElement) {
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", inline: "nearest" });
      }
      el.click();
    } else if (el instanceof SVGElement) {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    } else {
      throw new Error("Click target is not clickable");
    }
    return;
  }
  if (action === "type" || action === "fill") {
    const el = resolveTarget(step);
    const text = String(step.text ?? step.value ?? "");
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.focus();
      setNativeValue(el, text);
      dispatchInputChange(el);
      return;
    }
    if (el instanceof HTMLElement && (el.isContentEditable || el.hasAttribute("contenteditable"))) {
      el.focus();
      el.textContent = text;
      el.dispatchEvent(
        new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }),
      );
      return;
    }
    throw new Error("Type target must be an input, textarea, or contenteditable element");
  }
  if (action === "select") {
    const el = resolveTarget(step);
    const value = String(step.value ?? step.option ?? step.text ?? step.optionLabel ?? "");
    if (el instanceof HTMLSelectElement) {
      const option = Array.from(el.options).find(
        (entry) =>
          entry.value === value ||
          (entry.textContent ?? "").trim().toLowerCase() === value.trim().toLowerCase(),
      );
      if (!option) throw new Error(`Select has no option "${value}"`);
      el.focus();
      setNativeValue(el, option.value);
      dispatchInputChange(el);
      return;
    }
    if (el instanceof HTMLElement) {
      el.click();
      await delay(60);
      const options = Array.from(document.querySelectorAll('[role="option"], option'));
      const needle = value.trim().toLowerCase();
      const match =
        options.find(
          (option) =>
            (option.getAttribute("data-value") ?? "").toLowerCase() === needle ||
            (option.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase() === needle,
        ) ??
        options.find((option) =>
          (option.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase().includes(needle),
        );
      if (!match) throw new Error(`No option "${value}" found after opening select`);
      if (match instanceof HTMLElement) match.click();
      else
        match.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true, view: window }),
        );
      return;
    }
    throw new Error("Select target must be a select element or a combobox trigger");
  }
  throw new Error(`Unsupported action "${action}"`);
}

async function renderSnapshot(): Promise<string> {
  const moduleUrl = new URL("./modern-screenshot.js", import.meta.url).href;
  const module = (await import(moduleUrl)) as {
    domToPng?: (node: Node, options?: Record<string, unknown>) => Promise<string>;
  };
  if (typeof module.domToPng !== "function") {
    throw new Error("modern-screenshot did not export domToPng");
  }
  return module.domToPng(document.body, { scale: 1, quality: 0.85 });
}

async function handleSnapshot(requestId: unknown): Promise<void> {
  try {
    const dataUrl = await renderSnapshot();
    sendToParent({ type: "slate:snapshot-result", requestId, dataUrl, audit: computeAudit() });
  } catch (error) {
    sendToParent({
      type: "slate:snapshot-result",
      requestId,
      error: error instanceof Error ? error.message : String(error),
      audit: computeAudit(),
    });
  }
}

async function handleAct(message: {
  requestId?: unknown;
  steps?: unknown;
  screenshot?: unknown;
  capture?: unknown;
}): Promise<void> {
  const requestId = message.requestId;
  try {
    if (!Array.isArray(message.steps)) throw new Error("slate:act needs a steps array");
    const results: Array<{ index: number; action: string }> = [];
    for (let index = 0; index < message.steps.length; index += 1) {
      const step = message.steps[index] as ActStep;
      await runStep(step);
      await nextFrame();
      await delay(20);
      results.push({ index, action: stepAction(step) });
    }
    await delay(40);
    const wantsScreenshot = Boolean(message.screenshot || message.capture);
    let dataUrl: string | undefined;
    if (wantsScreenshot) dataUrl = await renderSnapshot();
    sendToParent({
      type: "slate:act-result",
      requestId,
      audit: computeAudit(),
      results,
      ...(dataUrl ? { dataUrl } : {}),
    });
  } catch (error) {
    sendToParent({
      type: "slate:act-result",
      requestId,
      error: error instanceof Error ? error.message : String(error),
      audit: computeAudit(),
    });
  }
}

export function installSlateProbe(): void {
  basePath = readBasePath();
  nativeFetch = window.fetch.bind(window);
  installScopedTransports();
  installErrorCapture();
  (window as unknown as { __SLATE_CRASH__?: (err: unknown) => void }).__SLATE_CRASH__ = (err: unknown) => {
    const error = err instanceof Error ? err : undefined;
    const msg = error ? `${error.name}: ${error.message}` : String(err);
    reportError("load", msg, error?.stack);
    scheduleCrashOverlay(msg);
  };
  window.addEventListener("message", (event) => {
    const data = event.data as { type?: unknown } | null;
    if (!data || typeof data !== "object") return;
    if (data.type === "slate:snapshot") {
      void handleSnapshot((data as { requestId?: unknown }).requestId);
    } else if (data.type === "slate:act") {
      void handleAct(
        data as { requestId?: unknown; steps?: unknown; screenshot?: unknown; capture?: unknown },
      );
    }
  });
  const scheduleHealth = () => {
    window.setTimeout(() => {
      sendToParent({ type: "slate:health", audit: computeAudit() });
    }, 300);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleHealth, { once: true });
  } else {
    scheduleHealth();
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  installSlateProbe();
}
