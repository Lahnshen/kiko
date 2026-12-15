const TEXT_INPUT_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]'
const NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F6",
])

let installed = false

/**
 * Tracks keyboard vs pointer focus modality on `<html>` (`data-keyboard-nav="true"`).
 * Focus rings remain completely hidden during mouse/touch clicks and programmatic focus,
 * and appear cleanly once the user navigates with Tab or keyboard navigation keys.
 */
export function installKeyboardFocusModality(): void {
  if (installed || typeof document === "undefined" || typeof window === "undefined") return
  installed = true

  const root = document.documentElement

  const enableKeyboard = () => {
    if (root.dataset.keyboardNav !== "true") {
      root.dataset.keyboardNav = "true"
    }
  }

  const disableKeyboard = () => {
    if (root.dataset.keyboardNav !== undefined) {
      delete root.dataset.keyboardNav
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === "Tab") {
      enableKeyboard()
      return
    }
    if (!NAV_KEYS.has(event.key)) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest(TEXT_INPUT_SELECTOR)) return
    enableKeyboard()
  }

  document.addEventListener("keydown", onKeyDown, true)
  document.addEventListener("pointerdown", disableKeyboard, true)
  document.addEventListener("mousedown", disableKeyboard, true)
  document.addEventListener("touchstart", disableKeyboard, { capture: true, passive: true })
  window.addEventListener("blur", disableKeyboard)
}
