import type { AdditiveSlotName, ExclusiveSlotName, PackageId } from "@kiko/protocol/packages"
import { DEFAULT_EXCLUSIVE_SLOTS } from "@kiko/protocol/packages/builtins"
import type { TockIconOverride, TockShortcutSpec, TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { useSyncExternalStore } from "react"

export type PackageBootState = "idle" | "booting" | "ready" | "safe_mode" | "error"

export interface RegisteredPackageShortcut extends TockShortcutSpec {
  readonly packageId: PackageId
}

export interface PackagePageRegistration {
  readonly packageId: PackageId
  readonly entry: TockSlotEntryDescriptor
}

export interface PackageSlotSnapshot {
  readonly epoch: number
  readonly safeMode: boolean
  readonly bootState: PackageBootState
  readonly exclusive: ReadonlyMap<ExclusiveSlotName, TockSlotEntryDescriptor>
  readonly additive: ReadonlyMap<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>
  readonly pages: ReadonlyMap<PackageId, TockSlotEntryDescriptor>
  readonly disabledIds: ReadonlySet<PackageId>
  readonly iconOverrides: ReadonlyMap<string, TockIconOverride>
  readonly shortcuts: readonly RegisteredPackageShortcut[]
  readonly crashed: ReadonlyMap<PackageId, string>
}

const EMPTY_EXCLUSIVE = new Map<ExclusiveSlotName, TockSlotEntryDescriptor>()
const EMPTY_ADDITIVE = new Map<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>()
const EMPTY_PAGES = new Map<PackageId, TockSlotEntryDescriptor>()
const EMPTY_DISABLED = new Set<PackageId>()
const EMPTY_ICONS = new Map<string, TockIconOverride>()
const EMPTY_SHORTCUTS: readonly RegisteredPackageShortcut[] = []
const EMPTY_CRASHED = new Map<PackageId, string>()
const EMPTY_LIST: readonly TockSlotEntryDescriptor[] = []

let snapshot: PackageSlotSnapshot = {
  epoch: 0,
  safeMode: false,
  bootState: "idle",
  exclusive: EMPTY_EXCLUSIVE,
  additive: EMPTY_ADDITIVE,
  pages: EMPTY_PAGES,
  disabledIds: EMPTY_DISABLED,
  iconOverrides: EMPTY_ICONS,
  shortcuts: EMPTY_SHORTCUTS,
  crashed: EMPTY_CRASHED,
}

const listeners = new Set<() => void>()
const crashedVersions = new Map<PackageId, string>()

function collectEntryVersions(source: {
  readonly exclusive: ReadonlyMap<ExclusiveSlotName, TockSlotEntryDescriptor>
  readonly additive: ReadonlyMap<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>
  readonly pages: ReadonlyMap<PackageId, TockSlotEntryDescriptor>
}): Map<PackageId, string> {
  const versions = new Map<PackageId, string>()
  for (const entry of source.exclusive.values()) versions.set(entry.packageId, entry.version)
  for (const list of source.additive.values()) {
    for (const entry of list) versions.set(entry.packageId, entry.version)
  }
  for (const [id, entry] of source.pages) versions.set(id, entry.version)
  return versions
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function subscribePackageSlots(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getPackageSlotSnapshot(): PackageSlotSnapshot {
  return snapshot
}

export function setPackageSlots(next: {
  readonly epoch?: number
  readonly safeMode?: boolean
  readonly bootState?: PackageBootState
  readonly exclusive: ReadonlyMap<ExclusiveSlotName, TockSlotEntryDescriptor>
  readonly additive: ReadonlyMap<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>
  readonly pages?: ReadonlyMap<PackageId, TockSlotEntryDescriptor>
  readonly disabledIds?: ReadonlySet<PackageId>
  readonly activeVersions?: ReadonlyMap<PackageId, string>
}): void {
  const nextPages = next.pages ?? EMPTY_PAGES
  const nextSafeMode = next.safeMode ?? snapshot.safeMode
  let nextCrashed: ReadonlyMap<PackageId, string> = snapshot.crashed

  if (snapshot.crashed.size > 0) {
    const prevVersions = collectEntryVersions(snapshot)
    const entryVersions = collectEntryVersions({
      exclusive: next.exclusive,
      additive: next.additive,
      pages: nextPages,
    })
    const mutableCrashed = new Map(snapshot.crashed)
    let changed = false

    for (const pkgId of snapshot.crashed.keys()) {
      if (next.activeVersions && !next.activeVersions.has(pkgId)) {
        mutableCrashed.delete(pkgId)
        crashedVersions.delete(pkgId)
        changed = true
        continue
      }
      const nextVersion = next.activeVersions?.get(pkgId) ?? entryVersions.get(pkgId)
      const crashedVersion = crashedVersions.get(pkgId) ?? prevVersions.get(pkgId)
      if (nextVersion && crashedVersion && nextVersion !== crashedVersion) {
        mutableCrashed.delete(pkgId)
        crashedVersions.delete(pkgId)
        changed = true
      }
    }

    if (changed) nextCrashed = mutableCrashed
  }

  snapshot = {
    epoch: next.epoch ?? snapshot.epoch + 1,
    safeMode: nextSafeMode,
    bootState: next.bootState ?? "ready",
    exclusive: next.exclusive,
    additive: next.additive,
    pages: nextPages,
    disabledIds: nextSafeMode ? EMPTY_DISABLED : (next.disabledIds ?? snapshot.disabledIds),
    iconOverrides: nextSafeMode ? EMPTY_ICONS : snapshot.iconOverrides,
    shortcuts: nextSafeMode ? EMPTY_SHORTCUTS : snapshot.shortcuts,
    crashed: nextCrashed,
  }
  emit()
}

export function setPackageIconOverrides(overrides: Readonly<Record<string, TockIconOverride>>): void {
  const nextIcons = new Map<string, TockIconOverride>()
  for (const [name, value] of Object.entries(overrides)) {
    if (name && typeof value?.svgInnerHtml === "string") nextIcons.set(name, value)
  }
  snapshot = {
    ...snapshot,
    iconOverrides: nextIcons,
  }
  emit()
}

export function registerPackageShortcut(packageId: PackageId, shortcut: TockShortcutSpec): () => void {
  const filtered = snapshot.shortcuts.filter((s) => !(s.packageId === packageId && s.id === shortcut.id))
  snapshot = {
    ...snapshot,
    shortcuts: [...filtered, { ...shortcut, packageId }],
  }
  emit()
  return () => {
    const remaining = snapshot.shortcuts.filter((s) => !(s.packageId === packageId && s.id === shortcut.id))
    if (remaining.length === snapshot.shortcuts.length) return
    snapshot = { ...snapshot, shortcuts: remaining }
    emit()
  }
}

export function setPackageBootState(bootState: PackageBootState, safeMode?: boolean): void {
  if (snapshot.bootState === bootState && (safeMode === undefined || snapshot.safeMode === safeMode)) return
  snapshot = {
    ...snapshot,
    bootState,
    safeMode: safeMode ?? snapshot.safeMode,
  }
  emit()
}

export function markPackageCrashed(packageId: PackageId, message: string, version?: string): void {
  if (version) crashedVersions.set(packageId, version)
  if (snapshot.crashed.get(packageId) === message) return
  const nextCrashed = new Map(snapshot.crashed)
  nextCrashed.set(packageId, message)
  snapshot = {
    ...snapshot,
    crashed: nextCrashed,
  }
  emit()
}

export function clearPackageCrash(packageId: PackageId): void {
  crashedVersions.delete(packageId)
  if (!snapshot.crashed.has(packageId)) return
  const nextCrashed = new Map(snapshot.crashed)
  nextCrashed.delete(packageId)
  snapshot = {
    ...snapshot,
    crashed: nextCrashed,
  }
  emit()
}

export function resetPackageSlots(): void {
  crashedVersions.clear()
  snapshot = {
    epoch: 0,
    safeMode: false,
    bootState: "idle",
    exclusive: EMPTY_EXCLUSIVE,
    additive: EMPTY_ADDITIVE,
    pages: EMPTY_PAGES,
    disabledIds: EMPTY_DISABLED,
    iconOverrides: EMPTY_ICONS,
    shortcuts: EMPTY_SHORTCUTS,
    crashed: EMPTY_CRASHED,
  }
  emit()
}

export function usePackageSlotSnapshot(): PackageSlotSnapshot {
  return useSyncExternalStore(subscribePackageSlots, getPackageSlotSnapshot, getPackageSlotSnapshot)
}

export function useExclusiveSlotEntry(slot: ExclusiveSlotName): TockSlotEntryDescriptor | undefined {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => {
      if (snapshot.safeMode) return undefined
      const entry = snapshot.exclusive.get(slot)
      if (!entry || snapshot.crashed.has(entry.packageId)) return undefined
      return entry
    },
    () => undefined,
  )
}

export function useAdditiveSlotEntries(slot: AdditiveSlotName): readonly TockSlotEntryDescriptor[] {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => {
      if (snapshot.safeMode) return EMPTY_LIST
      return snapshot.additive.get(slot) ?? EMPTY_LIST
    },
    () => EMPTY_LIST,
  )
}

export function usePackagePageEntry(packageId: PackageId): TockSlotEntryDescriptor | undefined {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => {
      if (snapshot.safeMode || snapshot.crashed.has(packageId)) return undefined
      return snapshot.pages.get(packageId)
    },
    () => undefined,
  )
}

export function useIsBuiltinDisabled(packageId: PackageId): boolean {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => !snapshot.safeMode && snapshot.disabledIds.has(packageId),
    () => false,
  )
}

export function useIsExclusiveSlotDefaultDisabled(slot: ExclusiveSlotName): boolean {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => {
      if (snapshot.safeMode) return false
      const owner = DEFAULT_EXCLUSIVE_SLOTS[slot]
      return owner ? snapshot.disabledIds.has(owner) : false
    },
    () => false,
  )
}

export function useIconOverride(name: string | undefined): TockIconOverride | undefined {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => {
      if (!name || snapshot.safeMode || snapshot.iconOverrides.size === 0) return undefined
      return snapshot.iconOverrides.get(name)
    },
    () => undefined,
  )
}

export function usePackageShortcuts(): readonly RegisteredPackageShortcut[] {
  return useSyncExternalStore(
    subscribePackageSlots,
    () => (snapshot.safeMode ? EMPTY_SHORTCUTS : snapshot.shortcuts),
    () => EMPTY_SHORTCUTS,
  )
}
