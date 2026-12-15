import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { createElement, type ComponentType, type ReactNode } from "react"
import { PackageErrorBoundary } from "./PackageErrorBoundary"
import { SandboxedSlotFrame } from "./runtime/SandboxedSlotFrame"
import { usePackagePageEntry, usePackageSlotSnapshot } from "./slot-store"

const EMPTY_PROPS: Readonly<Record<string, unknown>> = {}

export function decodePackageIdParam(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  try {
    return decodeURIComponent(trimmed)
  } catch {
    return trimmed
  }
}

function readPackageIdFromLocation(): string {
  if (typeof window === "undefined") return ""
  const match = /^\/p\/(.+?)\/?$/.exec(window.location.pathname)
  return match?.[1] ?? ""
}

function PackagePageEntryView({ entry }: { readonly entry: TockSlotEntryDescriptor }): ReactNode {
  if (entry.component && entry.sdk) {
    const ComponentFn = entry.component as ComponentType<{
      readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
      readonly slot: TockSlotEntryDescriptor["slot"]
      readonly props: Readonly<Record<string, unknown>>
    }>
    return createElement(ComponentFn, {
      sdk: entry.sdk,
      slot: entry.slot,
      props: EMPTY_PROPS,
    })
  }
  if (entry.trust === "sandboxed") {
    return (
      <SandboxedSlotFrame
        key={`${entry.packageId}@${entry.version}:${entry.exportName}`}
        entry={entry}
        fullHeight
        className="h-full w-full"
      />
    )
  }
  return (
    <div className="flex h-full w-full items-center justify-center p-6 text-footnote text-secondary">
      Package page is unavailable.
    </div>
  )
}

function PackagePageContent({ rawPackageId }: { readonly rawPackageId: string }): ReactNode {
  const decodedPackageId = decodePackageIdParam(rawPackageId)
  const { safeMode } = usePackageSlotSnapshot()
  const entry = usePackagePageEntry(decodedPackageId)

  if (safeMode) {
    return (
      <div
        role="status"
        className="flex h-full w-full items-center justify-center p-6 text-center text-footnote text-secondary"
      >
        Safe Mode is active. External package pages are paused.
      </div>
    )
  }

  if (!decodedPackageId || !entry) {
    return (
      <div
        role="status"
        className="flex h-full w-full items-center justify-center p-6 text-center text-footnote text-secondary"
      >
        Package page not found.
      </div>
    )
  }

  const entryKey = `${entry.packageId}@${entry.version}:${entry.exportName}`
  return (
    <div className="h-full w-full overflow-hidden" data-package-page={entry.packageId}>
      <PackageErrorBoundary
        packageId={entry.packageId}
        slot={entry.slot}
        resetKey={entryKey}
        fallback={
          <div
            role="alert"
            className="flex h-full w-full items-center justify-center p-6 text-center text-footnote text-secondary"
          >
            Package page failed to render.
          </div>
        }
      >
        <PackagePageEntryView key={entryKey} entry={entry} />
      </PackageErrorBoundary>
    </div>
  )
}

export interface PackagePageProps {
  readonly packageId?: string
}

export function PackagePage({ packageId }: PackagePageProps): ReactNode {
  const rawPackageId = packageId ?? readPackageIdFromLocation()
  return <PackagePageContent rawPackageId={rawPackageId} />
}
