import type { AdditiveSlotName, ExclusiveSlotName, PackageId } from "@kiko/protocol/packages"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { useSyncExternalStore } from "react"

export type PackageBootState = "idle" | "booting" | "ready" | "safe_mode" | "error"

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
  readonly crashed: ReadonlyMap<PackageId, string>
}

const EMPTY_EXCLUSIVE = new Map<ExclusiveSlotName, TockSlotEntryDescriptor>()
const EMPTY_ADDITIVE = new Map<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>()
const EMPTY_PAGES = new Map<PackageId, TockSlotEntryDescriptor>()
const EMPTY_CRASHED = new Map<PackageId, string>()
const EMPTY_LIST: readonly TockSlotEntryDescriptor[] = []

let snapshot: PackageSlotSnapshot = {
  epoch: 0,
  safeMode: false,
  bootState: "idle",
  exclusive: EMPTY_EXCLUSIVE,
  additive: EMPTY_ADDITIVE,
  pages: EMPTY_PAGES,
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
  readonly activeVersions?: ReadonlyMap<PackageId, string>
}): void {
  const nextPages = next.pages ?? EMPTY_PAGES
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
    safeMode: next.safeMode ?? snapshot.safeMode,
    bootState: next.bootState ?? "ready",
    exclusive: next.exclusive,
    additive: next.additive,
    pages: nextPages,
    crashed: nextCrashed,
  }
  emit()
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
