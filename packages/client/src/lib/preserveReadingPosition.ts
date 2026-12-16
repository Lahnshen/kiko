// Captures a lightweight reading-position text anchor only when scrolling ends (`scrollend`) or before resize,
// never running per-frame `caretPositionFromPoint()` hit-tests during active wheel/touch scrolls.
const observeResize = (element: Element, callback: () => void) => {
  const observer = new ResizeObserver(callback);
  observer.observe(element);
  return () => observer.disconnect();
};

const SCROLL_IDLE_FALLBACK_MS = 150;

/** Native anchoring keeps a paragraph's start fixed, losing the visible line in a long paragraph. */
export function preserveReadingPosition(
  scroller: HTMLElement,
  enabled: () => boolean = () => true,
): (() => void) & { readonly settle: () => void } {
  let width: number | null = null;
  let anchor: { range: Range; top: number } | null = null;
  let frame: number | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let settleUntil = 0;

  const supportsScrollEnd = typeof window !== "undefined" && "onscrollend" in window;

  const capture = () => {
    width ??= scroller.clientWidth;
    if (frame !== null || scroller.clientWidth !== width || performance.now() < settleUntil) return;
    anchor = null;
    if (!enabled() || scroller.scrollTop === 0) return;
    const box = scroller.getBoundingClientRect();
    const selection =
      scroller.isContentEditable && document.activeElement === scroller
        ? document.getSelection()
        : null;
    if (selection?.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).cloneRange();
      const rect = range.getBoundingClientRect();
      if (
        scroller.contains(range.startContainer) &&
        rect.top >= box.top &&
        rect.bottom <= box.bottom
      ) {
        anchor = { range, top: rect.top - box.top };
        return;
      }
    }
    const x = box.left + box.width / 2;
    for (let inset = Math.min(24, box.height / 2); inset < Math.min(64, box.height); inset += 8) {
      const y = box.top + inset;
      const position = document.caretPositionFromPoint?.(x, y);
      const range = document.createRange();
      if (position) {
        range.setStart(position.offsetNode, position.offset);
      } else {
        const fallback = document.caretRangeFromPoint?.(x, y);
        if (!fallback) continue;
        range.setStart(fallback.startContainer, fallback.startOffset);
      }
      range.collapse(true);
      if (
        !scroller.contains(range.startContainer) ||
        range.startContainer.nodeType !== Node.TEXT_NODE
      )
        continue;
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top < scroller.clientHeight) {
        anchor = { range, top };
        break;
      }
    }
  };

  const restore = () => {
    if (
      !enabled() ||
      !anchor ||
      anchor.range.startContainer.nodeType !== Node.TEXT_NODE ||
      !scroller.contains(anchor.range.startContainer)
    )
      return;
    const delta =
      anchor.range.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
  };

  const content = scroller.firstElementChild;
  const stop = observeResize(scroller, () => {
    const nextWidth = scroller.clientWidth;
    if (width === null) width = nextWidth;
    if (nextWidth === width) {
      if (performance.now() < settleUntil) {
        restore();
      } else {
        capture();
      }
      return;
    }
    width = nextWidth;
    settleUntil = performance.now() + 500;
    restore();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      restore();
      frame = null;
    });
  });
  const stopContent = content
    ? observeResize(content, () => {
        if (performance.now() < settleUntil) restore();
      })
    : null;

  const onScrollFallback = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      capture();
    }, SCROLL_IDLE_FALLBACK_MS);
  };

  if (supportsScrollEnd) {
    scroller.addEventListener("scrollend", capture, { passive: true });
  } else {
    scroller.addEventListener("scroll", onScrollFallback, { passive: true });
  }
  scroller.addEventListener("input", capture);

  const captureSelection = () => {
    if (document.activeElement === scroller) capture();
  };
  if (scroller.isContentEditable) document.addEventListener("selectionchange", captureSelection);

  const interrupt = () => {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    anchor = null;
    settleUntil = 0;
  };
  scroller.addEventListener("wheel", interrupt, { passive: true });
  scroller.addEventListener("touchmove", interrupt, { passive: true });

  const dispose = () => {
    stop();
    stopContent?.();
    if (frame !== null) cancelAnimationFrame(frame);
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (supportsScrollEnd) scroller.removeEventListener("scrollend", capture);
    else scroller.removeEventListener("scroll", onScrollFallback);
    scroller.removeEventListener("input", capture);
    document.removeEventListener("selectionchange", captureSelection);
    scroller.removeEventListener("wheel", interrupt);
    scroller.removeEventListener("touchmove", interrupt);
  };

  /** Rows below the anchor finished measuring: put the reading line back while a width change is still settling. */
  const settle = () => {
    if (performance.now() >= settleUntil) return;
    restore();
  };

  return Object.assign(dispose, { settle });
}
