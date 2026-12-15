import type { ExclusiveSlotName, PackageId, ResolvedPackageEntry, ResolvedProfile } from "@kiko/protocol/packages"

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface PackageSkinSpec {
  readonly id: PackageId
  readonly version: string
  readonly cssPath: string
  readonly tier: number
  readonly order: number
}

const SKIN_SLOT_TIER: Readonly<Partial<Record<ExclusiveSlotName, number>>> = {
  "theme.tokens": 0,
  "fonts.pack": 1,
  "icons.pack": 2,
}

const OTHER_SKIN_TIER = 3

const cssCache = new Map<string, string>()
const inFlightCss = new Map<string, Promise<string | null>>()

export function buildPackageAssetUrl(id: PackageId, version: string, relPath: string): string {
  const cleanPath = relPath
    .replace(/^\.?\//, "")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/")
  return `/api/packages/pkg/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${cleanPath}`
}

function skinCacheKey(id: PackageId, version: string, cssPath: string): string {
  return `${id}@${version}:${cssPath}`
}

function resolveSkinTier(entry: ResolvedPackageEntry, profile: ResolvedProfile): number | null {
  const exclusiveDecls = entry.manifest.tock.slots?.exclusive ?? []
  const skinDecls = exclusiveDecls.filter((decl) => SKIN_SLOT_TIER[decl.slot] !== undefined)
  if (skinDecls.length === 0) return OTHER_SKIN_TIER

  let bestTier: number | null = null
  for (const decl of skinDecls) {
    const winner = profile.exclusiveSlots[decl.slot]
    if (winner !== undefined && winner !== entry.id) continue
    const tier = SKIN_SLOT_TIER[decl.slot]!
    if (bestTier === null || tier < bestTier) bestTier = tier
  }
  return bestTier
}

export function resolveOrderedSkins(profile: ResolvedProfile): readonly PackageSkinSpec[] {
  const specs: PackageSkinSpec[] = []
  for (const entry of profile.packages) {
    if (!entry.enabled || entry.degraded || entry.kind === "in_box") continue
    const cssPath = entry.manifest.tock.entries?.css?.trim()
    if (!cssPath) continue
    const tier = resolveSkinTier(entry, profile)
    if (tier === null) continue
    specs.push({
      id: entry.id,
      version: entry.version,
      cssPath,
      tier,
      order: entry.order,
    })
  }
  return specs.sort(
    (a, b) => a.tier - b.tier || a.order - b.order || a.id.localeCompare(b.id),
  )
}

export async function fetchPackageCss(
  id: PackageId,
  version: string,
  cssPath: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<string | null> {
  const key = skinCacheKey(id, version, cssPath)
  const cached = cssCache.get(key)
  if (cached !== undefined) return cached

  const pending = inFlightCss.get(key)
  if (pending) return pending

  const request = (async (): Promise<string | null> => {
    try {
      const response = await fetchImpl(buildPackageAssetUrl(id, version, cssPath), {
        credentials: "same-origin",
      })
      if (!response.ok) return null
      const cssText = await response.text()
      cssCache.set(key, cssText)
      return cssText
    } catch {
      return null
    } finally {
      inFlightCss.delete(key)
    }
  })()

  inFlightCss.set(key, request)
  return request
}

export function unmountAllSkins(head?: ParentNode | null): void {
  const target = head ?? (typeof document !== "undefined" ? document.head : null)
  if (!target) return
  for (const node of Array.from(target.querySelectorAll("style[data-tock-skin]"))) {
    node.remove()
  }
}

export async function syncPackageSkins(
  profile: ResolvedProfile,
  opts?: {
    readonly fetchImpl?: FetchLike
    readonly head?: ParentNode | null
    readonly isStale?: () => boolean
  },
): Promise<readonly PackageSkinSpec[]> {
  if (opts?.isStale?.()) return []
  const target = opts?.head ?? (typeof document !== "undefined" ? document.head : null)
  if (!target) return []

  const desired = resolveOrderedSkins(profile)
  if (desired.length === 0) {
    if (opts?.isStale?.()) return []
    unmountAllSkins(target)
    return []
  }

  const fetched = await Promise.all(
    desired.map(async (spec) => ({
      spec,
      css: await fetchPackageCss(spec.id, spec.version, spec.cssPath, opts?.fetchImpl),
    })),
  )

  if (opts?.isStale?.()) return []

  const active = fetched.filter(
    (item): item is { readonly spec: PackageSkinSpec; readonly css: string } => item.css !== null,
  )
  const activeIds = new Set<string>(active.map((item) => item.spec.id))

  const existingNodes = Array.from(target.querySelectorAll<HTMLStyleElement>("style[data-tock-skin]"))
  const existingById = new Map<string, HTMLStyleElement>()
  for (const node of existingNodes) {
    const id = node.getAttribute("data-tock-skin")
    if (!id || !activeIds.has(id) || existingById.has(id)) {
      node.remove()
      continue
    }
    existingById.set(id, node)
  }

  const orderedNodes: HTMLStyleElement[] = []
  for (const { spec, css } of active) {
    let styleEl = existingById.get(spec.id)
    if (!styleEl) {
      styleEl = document.createElement("style")
      styleEl.setAttribute("data-tock-skin", spec.id)
    }
    if (styleEl.getAttribute("data-tock-version") !== spec.version) {
      styleEl.setAttribute("data-tock-version", spec.version)
    }
    if (styleEl.textContent !== css) {
      styleEl.textContent = css
    }
    orderedNodes.push(styleEl)
  }

  const currentOrder = Array.from(target.querySelectorAll<HTMLStyleElement>("style[data-tock-skin]"))
  const sameOrder =
    currentOrder.length === orderedNodes.length &&
    currentOrder.every((node, index) => node === orderedNodes[index])

  if (!sameOrder) {
    for (const styleEl of orderedNodes) {
      target.appendChild(styleEl)
    }
  }

  return active.map((item) => item.spec)
}

export function clearSkinCache(): void {
  cssCache.clear()
  inFlightCss.clear()
}
