import type { AdditiveSlotName, ExclusiveSlotName } from "@kiko/protocol/packages"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { Fragment, type ReactNode } from "react"
import { PackageErrorBoundary } from "./PackageErrorBoundary"
import {
  useAdditiveSlotEntries,
  useExclusiveSlotEntry,
  usePackageSlotSnapshot,
} from "./slot-store"

export type SandboxedSlotRenderer = (input: {
  readonly entry: TockSlotEntryDescriptor
  readonly props: Readonly<Record<string, unknown>>
}) => ReactNode

let sandboxedRenderer: SandboxedSlotRenderer | null = null

export function registerSandboxedSlotRenderer(renderer: SandboxedSlotRenderer | null): void {
  sandboxedRenderer = renderer
}

export function hasSandboxedSlotRenderer(): boolean {
  return sandboxedRenderer !== null
}

function SlotEntryView({
  entry,
  props,
  defaultContent,
}: {
  readonly entry: TockSlotEntryDescriptor
  readonly props: Readonly<Record<string, unknown>>
  readonly defaultContent?: ReactNode
}): ReactNode {
  if (entry.component && entry.sdk) {
    const ComponentFn = entry.component
    return ComponentFn({
      sdk: entry.sdk,
      slot: entry.slot,
      props,
      defaultContent,
    }) as ReactNode
  }
  if (entry.trust === "sandboxed" && sandboxedRenderer) {
    return sandboxedRenderer({ entry, props })
  }
  return defaultContent ?? null
}

export interface ExclusiveSlotProps {
  readonly name: ExclusiveSlotName
  readonly props?: Readonly<Record<string, unknown>>
  readonly children?: ReactNode
}

const EMPTY_PROPS: Readonly<Record<string, unknown>> = {}

export function ExclusiveSlot({ name, props = EMPTY_PROPS, children = null }: ExclusiveSlotProps): ReactNode {
  const entry = useExclusiveSlotEntry(name)
  if (!entry) return children
  return (
    <PackageErrorBoundary
      packageId={entry.packageId}
      slot={name}
      resetKey={`${entry.packageId}@${entry.version}`}
      fallback={children}
    >
      <SlotEntryView entry={entry} props={props} defaultContent={children} />
    </PackageErrorBoundary>
  )
}

export interface AdditiveSlotProps {
  readonly name: AdditiveSlotName
  readonly props?: Readonly<Record<string, unknown>>
}

export function AdditiveSlot({ name, props = EMPTY_PROPS }: AdditiveSlotProps): ReactNode {
  const entries = useAdditiveSlotEntries(name)
  const { crashed } = usePackageSlotSnapshot()
  if (entries.length === 0) return null
  return (
    <>
      {entries.map((entry) => {
        if (crashed.has(entry.packageId)) return null
        const key = `${entry.packageId}@${entry.version}:${entry.exportName}`
        return (
          <Fragment key={key}>
            <PackageErrorBoundary packageId={entry.packageId} slot={name} resetKey={key} fallback={null}>
              <SlotEntryView entry={entry} props={props} />
            </PackageErrorBoundary>
          </Fragment>
        )
      })}
    </>
  )
}
