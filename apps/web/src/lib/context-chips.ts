import { CONTEXT_CHIP_VARIABLES } from "@kiko/client/contextChipPalette"

/**
 * Applies t3code's per-kind `--context-chip-*` CSS variables to `:root` for the active appearance
 * and stays in sync whenever dark/light class or `prefers-color-scheme` changes.
 */
function applyContextChipPalette(root: HTMLElement = document.documentElement): void {
  const isDark =
    root.classList.contains("dark") ||
    (!root.classList.contains("light") &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches)

  const vars = CONTEXT_CHIP_VARIABLES[isDark ? "dark" : "light"]
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value)
  }
}

export function installContextChipPalette(): () => void {
  if (typeof document === "undefined") return () => undefined
  const root = document.documentElement
  applyContextChipPalette(root)

  const media =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null

  const onMediaChange = () => applyContextChipPalette(root)
  media?.addEventListener?.("change", onMediaChange)

  const observer = new MutationObserver(() => applyContextChipPalette(root))
  observer.observe(root, { attributes: true, attributeFilter: ["class", "data-theme"] })

  return () => {
    media?.removeEventListener?.("change", onMediaChange)
    observer.disconnect()
  }
}
