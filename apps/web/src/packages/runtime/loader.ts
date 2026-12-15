import type {
  AdditiveSlotName,
  ExclusiveSlotName,
  PackageId,
  ResolvedProfile,
} from "@kiko/protocol/packages"
import type {
  TockClientSdk,
  TockPackageUiModule,
  TockSlotComponent,
  TockSlotEntryDescriptor,
} from "@tock/package-sdk/client"
import * as Predicate from "effect/Predicate"
import * as React from "react"
import * as jsxRuntime from "react/jsx-runtime"
import { markPackageCrashed } from "../slot-store"
import { createPackageSdk, getPackageSdk, getSdkRegistry } from "./sdk-host"
import { buildPackageAssetUrl, type FetchLike } from "./skins"

export interface TockSdkRuntimeModule {
  readonly useTockSdk: () => TockClientSdk
  readonly default: {
    readonly useTockSdk: () => TockClientSdk
  }
}

export interface TockUiRuntimeGlobal {
  readonly react: typeof React
  readonly jsxRuntime: typeof jsxRuntime
  readonly getSdkModule: (packageId: string) => TockSdkRuntimeModule
}

declare global {
  var __TOCK_UI_RUNTIME__: TockUiRuntimeGlobal | undefined
}

const BACKEND_ONLY_EXCLUSIVE_SLOTS = new Set<ExclusiveSlotName>(["agent.loop"])

const REWRITABLE_SPECIFIERS = new Set([
  "react",
  "react/jsx-runtime",
  "@tock/sdk",
  "@tock/package-sdk",
  "@tock/package-sdk/client",
])

const STATIC_IMPORT_RE =
  /(^|[;\n\r])([ \t]*)import(?:\s+|(?=[{*"']))(?:([^;"']*?(?:\}|\s+))from(?:\s+|(?=["'])))?["']([^"']+)["'](?=\s*(?:;|$|\r|\n))/g

const moduleCache = new Map<string, Promise<TockPackageUiModule>>()

export function ensureUiRuntime(): TockUiRuntimeGlobal {
  if (!globalThis.__TOCK_UI_RUNTIME__) {
    globalThis.__TOCK_UI_RUNTIME__ = {
      react: React,
      jsxRuntime,
      getSdkModule(packageId: string): TockSdkRuntimeModule {
        const useTockSdk = (): TockClientSdk => {
          const sdk = getPackageSdk(packageId)
          if (!sdk) {
            throw new Error(`@tock/sdk is not bound for package "${packageId}"`)
          }
          return sdk
        }
        const mod = { useTockSdk }
        return { ...mod, default: mod }
      },
    }
  }
  return globalThis.__TOCK_UI_RUNTIME__
}

function runtimeExprFor(specifier: string, packageId: PackageId): string {
  if (specifier === "react") return "globalThis.__TOCK_UI_RUNTIME__.react"
  if (specifier === "react/jsx-runtime") return "globalThis.__TOCK_UI_RUNTIME__.jsxRuntime"
  return `globalThis.__TOCK_UI_RUNTIME__.getSdkModule(${JSON.stringify(packageId)})`
}

function rewriteNamedBindings(braced: string): string {
  const inner = braced.slice(1, -1)
  const parts = inner
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const alias = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/)
      if (alias) return `${alias[1]}: ${alias[2]}`
      return part
    })
  return `{ ${parts.join(", ")} }`
}

function rewriteImportClause(clause: string | undefined, expr: string): string {
  if (!clause || !clause.trim()) return ""
  const trimmed = clause.trim()

  if (trimmed.startsWith("*")) {
    const ns = trimmed.match(/^\*\s*as\s+([A-Za-z_$][\w$]*)$/)
    return ns ? `const ${ns[1]} = ${expr};` : ""
  }

  if (trimmed.startsWith("{")) {
    return `const ${rewriteNamedBindings(trimmed)} = ${expr};`
  }

  const defaultAndNamed = trimmed.match(/^([A-Za-z_$][\w$]*)\s*,\s*(\{[\s\S]*\})$/)
  if (defaultAndNamed) {
    const defName = defaultAndNamed[1]!
    const named = rewriteNamedBindings(defaultAndNamed[2]!)
    return `const ${defName} = (${expr}).default ?? (${expr}); const ${named} = ${expr};`
  }

  const defaultAndNs = trimmed.match(/^([A-Za-z_$][\w$]*)\s*,\s*\*\s*as\s+([A-Za-z_$][\w$]*)$/)
  if (defaultAndNs) {
    return `const ${defaultAndNs[1]} = (${expr}).default ?? (${expr}); const ${defaultAndNs[2]} = ${expr};`
  }

  return `const ${trimmed} = (${expr}).default ?? (${expr});`
}

export function rewritePackageImports(source: string, packageId: PackageId): string {
  return source.replace(
    STATIC_IMPORT_RE,
    (full, lead: string, indent: string, clause: string | undefined, specifier: string) => {
      if (!REWRITABLE_SPECIFIERS.has(specifier)) return full
      const expr = runtimeExprFor(specifier, packageId)
      const rewritten = rewriteImportClause(clause, expr)
      return `${lead}${indent}${rewritten}`
    },
  )
}

function isUnsupportedBlobSchemeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = Predicate.hasProperty(error, "code") ? error.code : undefined
  return (
    code === "ERR_UNSUPPORTED_ESM_URL_SCHEME" ||
    error.message.includes("ERR_UNSUPPORTED_ESM_URL_SCHEME") ||
    error.message.includes("Only URLs with a scheme in:") ||
    error.message.includes("Failed to load url blob:") ||
    error.message.includes("Cannot load module") ||
    error.message.includes("blob:")
  )
}

const nativeDynamicImport = (url: string): Promise<TockPackageUiModule> =>
  import(/* @vite-ignore */ url) as Promise<TockPackageUiModule>

export async function loadNativeUiModule(input: {
  readonly id: PackageId
  readonly version: string
  readonly uiPath: string
  readonly fetchImpl?: FetchLike
  readonly importImpl?: (url: string) => Promise<TockPackageUiModule>
}): Promise<TockPackageUiModule> {
  const key = `${input.id}@${input.version}:${input.uiPath}`
  const cached = moduleCache.get(key)
  if (cached) return cached

  const loaderPromise = (async (): Promise<TockPackageUiModule> => {
    const fetchImpl = input.fetchImpl ?? globalThis.fetch
    const response = await fetchImpl(buildPackageAssetUrl(input.id, input.version, input.uiPath), {
      credentials: "same-origin",
    })
    if (!response.ok) {
      throw new Error(`Failed to fetch UI module ${input.id}@${input.version} (${response.status})`)
    }
    const rawSource = await response.text()
    const rewritten = rewritePackageImports(rawSource, input.id)
    ensureUiRuntime()

    const blob = new Blob([rewritten], { type: "text/javascript" })
    const blobUrl = URL.createObjectURL(blob)
    const runImport = input.importImpl ?? nativeDynamicImport
    try {
      try {
        return await runImport(blobUrl)
      } catch (error) {
        if (!input.importImpl && isUnsupportedBlobSchemeError(error)) {
          const dataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(rewritten)}`
          return await nativeDynamicImport(dataUrl)
        }
        throw error
      }
    } finally {
      URL.revokeObjectURL(blobUrl)
    }
  })().catch((error) => {
    moduleCache.delete(key)
    throw error
  })

  moduleCache.set(key, loaderPromise)
  return loaderPromise
}

function resolveSlotComponent(
  mod: TockPackageUiModule,
  exportName: string,
): TockSlotComponent | null {
  const direct = mod[exportName]
  if (typeof direct === "function") {
    // oxlint-disable-next-line kiko/no-as-cast -- verified runtime function export matching TockSlotComponent
    return direct as TockSlotComponent
  }
  if (exportName !== "default" && Predicate.isObject(mod.default)) {
    const nested = mod.default[exportName]
    if (typeof nested === "function") {
      // oxlint-disable-next-line kiko/no-as-cast -- verified runtime function on default export map
      return nested as TockSlotComponent
    }
  }
  if (exportName === "default" && typeof mod.default === "function") {
    // oxlint-disable-next-line kiko/no-as-cast -- verified runtime default function export
    return mod.default as TockSlotComponent
  }
  return null
}

export interface LoadedProfileSlots {
  readonly exclusive: ReadonlyMap<ExclusiveSlotName, TockSlotEntryDescriptor>
  readonly additive: ReadonlyMap<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>
  readonly pages: ReadonlyMap<PackageId, TockSlotEntryDescriptor>
}

export async function loadProfileSlots(
  profile: ResolvedProfile,
  opts?: {
    readonly activeChannelId?: string | null
    readonly navigate?: (path: string) => void
    readonly fetchImpl?: FetchLike
    readonly importImpl?: (url: string) => Promise<TockPackageUiModule>
    readonly isStale?: () => boolean
  },
): Promise<LoadedProfileSlots> {
  const exclusive = new Map<ExclusiveSlotName, TockSlotEntryDescriptor>()
  const additiveMutable = new Map<AdditiveSlotName, TockSlotEntryDescriptor[]>()
  const pages = new Map<PackageId, TockSlotEntryDescriptor>()
  if (opts?.isStale?.()) return { exclusive, additive: new Map(), pages }

  const activeSdks = new Map<string, TockClientSdk>()

  const entries = [...profile.packages]
    .filter((entry) => entry.enabled && !entry.degraded && entry.kind !== "in_box")
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  for (const entry of entries) {
    if (opts?.isStale?.()) return { exclusive, additive: new Map(), pages }

    const uiPath = entry.manifest.tock.entries?.ui?.trim()
    if (!uiPath) continue

    const trust = entry.manifest.tock.trust ?? (entry.kind === "skin" ? "declarative" : "sandboxed")
    if (trust === "declarative") continue

    const exclusiveDecls = (entry.manifest.tock.slots?.exclusive ?? []).filter((decl) => {
      if (BACKEND_ONLY_EXCLUSIVE_SLOTS.has(decl.slot)) return false
      const winner = profile.exclusiveSlots[decl.slot]
      return winner === undefined || winner === entry.id
    })
    const additiveDecls = entry.manifest.tock.slots?.additive ?? []
    if (exclusiveDecls.length === 0 && additiveDecls.length === 0) continue

    const uiAssetUrl = buildPackageAssetUrl(entry.id, entry.version, uiPath)
    const connectAllowlist = entry.grantedPermissions.connect ?? []
    const sdk = createPackageSdk({
      packageId: entry.id,
      version: entry.version,
      config: entry.config,
      scope: profile.scope,
      activeChannelId: opts?.activeChannelId,
      navigate: opts?.navigate,
      register: false,
    })
    activeSdks.set(entry.id, sdk)

    let loadedMod: TockPackageUiModule | null = null
    if (trust === "native") {
      try {
        loadedMod = await loadNativeUiModule({
          id: entry.id,
          version: entry.version,
          uiPath,
          fetchImpl: opts?.fetchImpl,
          importImpl: opts?.importImpl,
        })
      } catch (error) {
        if (opts?.isStale?.()) return { exclusive, additive: new Map(), pages }
        const message = error instanceof Error ? error.message : String(error)
        markPackageCrashed(entry.id, message, entry.version)
        continue
      }
      if (opts?.isStale?.()) return { exclusive, additive: new Map(), pages }
    }

    for (const decl of exclusiveDecls) {
      const exportName = decl.export ?? "default"
      const component =
        trust === "native" && loadedMod ? resolveSlotComponent(loadedMod, exportName) : undefined
      if (trust === "native" && !component) continue
      exclusive.set(decl.slot, {
        packageId: entry.id,
        version: entry.version,
        slot: decl.slot,
        trust,
        exportName,
        order: entry.order,
        scope: profile.scope,
        config: entry.config,
        connectAllowlist,
        uiAssetUrl,
        ...(component ? { component } : {}),
        sdk,
      })
    }

    for (const decl of additiveDecls) {
      const exportName = decl.export ?? "default"
      const component =
        trust === "native" && loadedMod ? resolveSlotComponent(loadedMod, exportName) : undefined
      if (trust === "native" && !component) continue
      const descriptor: TockSlotEntryDescriptor = {
        packageId: entry.id,
        version: entry.version,
        slot: decl.slot,
        trust,
        exportName,
        ...(decl.title ? { title: decl.title } : {}),
        order: entry.order,
        scope: profile.scope,
        config: entry.config,
        connectAllowlist,
        uiAssetUrl,
        ...(component ? { component } : {}),
        sdk,
      }
      const list = additiveMutable.get(decl.slot) ?? []
      list.push(descriptor)
      additiveMutable.set(decl.slot, list)
      if (decl.slot === "sidebar.nav" && !pages.has(entry.id)) {
        pages.set(entry.id, descriptor)
      }
    }
  }

  if (opts?.isStale?.()) return { exclusive, additive: new Map(), pages }

  const registry = getSdkRegistry()
  for (const [id, sdk] of activeSdks) {
    registry.set(id, sdk)
  }
  for (const registeredId of Array.from(registry.keys())) {
    if (!activeSdks.has(registeredId)) {
      registry.delete(registeredId)
    }
  }

  const additive = new Map<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>()
  for (const [slot, list] of additiveMutable) {
    additive.set(
      slot,
      list.sort(
        (a, b) =>
          a.order - b.order ||
          a.packageId.localeCompare(b.packageId) ||
          a.exportName.localeCompare(b.exportName),
      ),
    )
  }

  return { exclusive, additive, pages }
}

export function clearUiModuleCache(): void {
  moduleCache.clear()
}
