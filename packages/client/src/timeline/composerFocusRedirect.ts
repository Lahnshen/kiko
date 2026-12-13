// Ported from t3code:apps/web/src/components/chat/composerFocusRedirect.ts @f0a25747: the selectors,
// the path test and the type-to-focus decision, verbatim. The timeline viewport uses the selectors to
// leave keys to editables and open layers; the composer uses shouldTypeToFocusComposer to take a
// printable key typed anywhere in the chat.
export const TYPE_TO_FOCUS_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");
const TYPE_TO_FOCUS_INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  "video[controls]",
  '[role="application"]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");
// Closed popups can stay mounted; match only open or closing layers.
export const TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR = [
  // Kiko's ui-sdk dialogs and floating layers stay mounted when closed and carry data-open while open (t3code's unmount).
  '[role="dialog"][aria-modal="true"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-content"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-content"]:is([data-open],[data-ending-style])',
  '[data-slot="select-content"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-content"]:is([data-open],[data-ending-style])',
  '[data-slot="drawer-content"]:is([data-open],[data-ending-style])',
  '[data-slot="alert-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="command-dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="dialog-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sheet-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="sidebar"][data-mobile="true"]:is([data-open],[data-ending-style])',
  '[data-slot="menu-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="select-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="popover-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="combobox-popup"]:is([data-open],[data-ending-style])',
  '[data-slot="autocomplete-popup"]:is([data-open],[data-ending-style])',
].join(",");

export function eventPathContainsSelector(event: Event, selector: string): boolean {
  const path = event.composedPath();
  if (path.length === 0 && event.target) {
    path.push(event.target);
  }
  return path.some((target) => target instanceof Element && target.closest(selector));
}

const SECRET_REQUEST_SELECTOR = '[data-v2-item-type="secret_request"], [data-v2-item-type="oauth_request"]';
const SURFACE_LAUNCHER_KEYS_ATTRIBUTE = "data-surface-launcher-keys";

/** t3code's lib/surfaceShortcutKey: the letter a launcher listens for, on layouts whose letters are not Latin. */
export function surfaceShortcutKey(event: Pick<KeyboardEvent, "key"> & Partial<Pick<KeyboardEvent, "code" | "getModifierState">>): string | null {
  // AltGr text must stay text even when the browser omits Ctrl and Alt.
  if (event.getModifierState?.("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) return null;
  const typed = event.key.toLowerCase();
  // Preserve Latin layouts, punctuation and dead keys; non-Latin letters/marks use the physical key.
  const physical = /^[\p{L}\p{M}]+$/u.test(typed) && !/\p{Script=Latin}/u.test(typed) ? event.code?.match(/^Key([A-Z])$/)?.[1]?.toLowerCase() : undefined;
  return physical ?? typed;
}

// The right-panel launcher registers its own window capture listener when it mounts. When the panel
// opens after page load that listener runs after ours, so we must leave its letters alone or the
// composer takes them first.
function isSurfaceLauncherKey(event: KeyboardEvent): boolean {
  const launcherKeys = document.querySelector(`[${SURFACE_LAUNCHER_KEYS_ATTRIBUTE}]`)?.getAttribute(SURFACE_LAUNCHER_KEYS_ATTRIBUTE)?.toLowerCase();
  const key = surfaceShortcutKey(event);
  return key !== null && (launcherKeys?.includes(key) ?? false);
}

function isKeyClaimedInPath(event: KeyboardEvent): boolean {
  if (event.shiftKey) return false;
  const key = event.key.toUpperCase();
  return event.composedPath().some((target) => target instanceof Element && (target.getAttribute("aria-keyshortcuts")?.split(/\s+/).includes(key) ?? false));
}

export function shouldRedirectInputToComposer(event: Event): boolean {
  if (event.defaultPrevented) return false;
  // Never persist or send secret-request typing through the composer.
  if (eventPathContainsSelector(event, SECRET_REQUEST_SELECTOR)) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_INTERACTIVE_SELECTOR)) return false;
  if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) return false;
  if (document.querySelector('[data-chat-column-maximized-away="true"]')) return false;
  return true;
}

export function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (!shouldRedirectInputToComposer(event)) return false;
  if (isSurfaceLauncherKey(event)) return false;
  if (isKeyClaimedInPath(event)) return false;
  return true;
}

/** A paste with no editable target: its text goes to the end of the composer, as t3code's paste-to-focus does. */
export function pasteTextToFocusComposer(event: ClipboardEvent): string | null {
  if (!event.clipboardData || event.clipboardData.files.length > 0) return null
  if (!shouldRedirectInputToComposer(event)) return null
  const text = event.clipboardData.getData("text/plain")
  return text.length > 0 ? text : null
}
