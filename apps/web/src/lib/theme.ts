import { withStorage } from "./web-storage"

export type YukiBubbleStrength = "soft" | "medium" | "deep"

const THEME_STORAGE_KEY = "kiko.theme.v1"
const BUBBLES_STORAGE_KEY = "kiko.bubbles.v1"
const LIGHTER_META_COLOR = "#141414"

function isBubbleStrength(value: unknown): value is YukiBubbleStrength {
  return value === "soft" || value === "medium" || value === "deep"
}

export function getStoredBubbleStrength(): YukiBubbleStrength {
  if (typeof window === "undefined") return "medium"
  const stored = withStorage("local", (storage) => storage.getItem(BUBBLES_STORAGE_KEY))
  if (isBubbleStrength(stored)) return stored
  const attr = document.documentElement.getAttribute("data-bubbles")
  return isBubbleStrength(attr) ? attr : "medium"
}

export function applyBubbleStrength(strength: YukiBubbleStrength): void {
  if (typeof document === "undefined") return
  document.documentElement.setAttribute("data-bubbles", strength)
  withStorage("local", (storage) => storage.setItem(BUBBLES_STORAGE_KEY, strength))
}

export function initTheme(): void {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", "lighter")
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute("content", LIGHTER_META_COLOR)
  }
  withStorage("local", (storage) => storage.removeItem(THEME_STORAGE_KEY))
  applyBubbleStrength(getStoredBubbleStrength())
}
