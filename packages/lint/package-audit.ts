import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, dirname, join, normalize } from "node:path"
import { stripComments } from "./check"

export interface PackageAuditOptions {
  readonly enforceSlotMounts?: boolean
  readonly enforceRpcGates?: boolean
}

export type PackageAuditCategory = "tools" | "exclusiveSlots" | "additiveSlots" | "rpcHandlers" | "registryIsolation"

export interface PackageAuditIssue {
  readonly category: PackageAuditCategory
  readonly severity: "error" | "warning"
  readonly subject: string
  readonly file?: string
  readonly message: string
}

export interface PackageAuditReport {
  readonly ok: boolean
  readonly options: Required<PackageAuditOptions>
  readonly tools: readonly { readonly name: string; readonly file: string; readonly owner: string | "kernel" | null }[]
  readonly exclusiveSlots: readonly { readonly slot: string; readonly owner: string | null; readonly uiRequired: boolean; readonly mountedIn: readonly string[] }[]
  readonly additiveSlots: readonly { readonly slot: string; readonly mountedIn: readonly string[] }[]
  readonly rpcHandlers: readonly { readonly handler: string; readonly file: string; readonly owner: string | "kernel" | null; readonly gated: boolean }[]
  readonly registryPresent: boolean
  readonly registryFilesScanned: number
  readonly registryViolations: readonly { readonly file: string; readonly specifier: string; readonly reason: string }[]
  readonly errors: readonly PackageAuditIssue[]
  readonly warnings: readonly PackageAuditIssue[]
  readonly problems: readonly string[]
}

const NON_UI_EXCLUSIVE_SLOTS = new Set(["agent.loop"])
const SKIN_SLOTS = new Set(["theme.tokens", "fonts.pack", "icons.pack"])
const ALLOWED_REGISTRY_IMPORTS = [
  "@tock/package-sdk",
  "@tock/sdk",
  "@tock/kernel",
  "@kiko/protocol",
  "react",
  "effect",
] as const
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"])

const toPosix = (p: string): string => p.replace(/\\/g, "/")
const isTestOrDts = (f: string): boolean => f.endsWith(".d.ts") || /\.(?:test|spec)\.tsx?$/.test(f)
const readRel = (root: string, rel: string): string | null =>
  existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null
const extractStrings = (block: string): string[] =>
  [...block.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!).filter(Boolean)

function walkFiles(root: string, relDir: string, keep: (rel: string) => boolean): string[] {
  if (!existsSync(join(root, relDir))) return []
  const out: string[] = []
  const visit = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const next = toPosix(join(dir, entry.name))
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(next)
      } else if (keep(next)) out.push(next)
    }
  }
  visit(toPosix(relDir))
  return out.sort()
}

function skipQuoted(src: string, start: number): number {
  const quote = src[start]
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i]!
    if (ch === "\\") { i++; continue }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      const end = findMatchingDelimiter(src, i + 1, "{", "}")
      if (end > i) { i = end; continue }
    }
    if (ch === quote) return i
  }
  return src.length - 1
}

function findMatchingDelimiter(src: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!
    if (ch === "'" || ch === '"' || ch === "`") { i = skipQuoted(src, i); continue }
    if (ch === openCh) depth++
    else if (ch === closeCh && --depth === 0) return i
  }
  return -1
}

function extractDelimitedAfter(src: string, re: RegExp, openCh: string, closeCh: string): string | null {
  const m = re.exec(src)
  if (!m) return null
  const openIdx = m.index + m[0].length - 1
  const closeIdx = findMatchingDelimiter(src, openIdx, openCh, closeCh)
  return closeIdx > openIdx ? src.slice(openIdx + 1, closeIdx) : null
}

function extractTopLevelObjects(body: string): string[] {
  const objects: string[] = []
  let bracketDepth = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch === "'" || ch === '"' || ch === "`") { i = skipQuoted(body, i); continue }
    if (ch === "{" && bracketDepth === 0) {
      const end = findMatchingDelimiter(body, i, "{", "}")
      if (end > i) { objects.push(body.slice(i + 1, end)); i = end }
    } else if (ch === "[") bracketDepth++
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1)
  }
  return objects
}

function findTopLevelProp(objectBody: string, prop: string): string | null {
  let depth = 0
  const propRe = new RegExp(`^${prop}\\s*:\\s*`)
  for (let i = 0; i < objectBody.length; i++) {
    const ch = objectBody[i]!
    if (ch === "'" || ch === '"' || ch === "`") { i = skipQuoted(objectBody, i); continue }
    if (ch === "{" || ch === "[" || ch === "(") depth++
    else if (ch === "}" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1)
    else if (depth === 0 && (i === 0 || !/[A-Za-z0-9_$]/.test(objectBody[i - 1]!))) {
      const slice = objectBody.slice(i)
      const m = propRe.exec(slice)
      if (m) return slice.slice(m[0].length)
    }
  }
  return null
}

function parseDirectStringMap(src: string, constName: string): Map<string, string> {
  const map = new Map<string, string>()
  const body = extractDelimitedAfter(src, new RegExp(`\\bconst\\s+${constName}\\b[^=]*=\\s*\\{`), "{", "}")
  if (!body) return map
  for (const m of body.matchAll(/(?:["']([^"']+)["']|\b([A-Za-z_$][A-Za-z0-9_$-]*))\s*:\s*["']([^"']+)["']/g)) {
    const k = m[1] ?? m[2]
    if (k && m[3]) map.set(k, m[3])
  }
  return map
}

function parseProtocol(repoRoot: string) {
  const missingFiles: string[] = []
  const indexRel = "packages/protocol/src/packages/index.ts"
  const builtinsRel = "packages/protocol/src/packages/builtins.ts"
  const indexRaw = readRel(repoRoot, indexRel)
  const builtinsRaw = readRel(repoRoot, builtinsRel)
  if (indexRaw === null) missingFiles.push(indexRel)
  if (builtinsRaw === null) missingFiles.push(builtinsRel)

  const indexSrc = indexRaw ? stripComments(indexRaw) : ""
  const builtinsSrc = builtinsRaw ? stripComments(builtinsRaw) : ""
  const parseList = (src: string, re: RegExp) => [...new Set(extractStrings(extractDelimitedAfter(src, re, "[", "]") ?? ""))]

  const exclusiveSlots = parseList(indexSrc, /\bconst\s+ExclusiveSlotName\b[^=]*=\s*(?:Schema\.Literals\s*\(\s*)?\[/)
  const additiveSlots = parseList(indexSrc, /\bconst\s+AdditiveSlotName\b[^=]*=\s*(?:Schema\.Literals\s*\(\s*)?\[/)
  const kernelCoreTools = new Set(parseList(builtinsSrc, /\bconst\s+KERNEL_CORE_TOOLS\b[^=]*=\s*new\s+Set\s*(?:<[^>]*>)?\s*\(\s*\[/))
  const kernelRpcHandlers = new Set(parseList(builtinsSrc, /\bconst\s+KERNEL_RPC_HANDLERS\b[^=]*=\s*new\s+Set\s*(?:<[^>]*>)?\s*\(\s*\[/))

  const toolToPackage = new Map<string, string>()
  const rpcHandlerToPackage = new Map<string, string>()
  const defaultExclusiveSlots = new Map<string, string>()

  const specsBody = extractDelimitedAfter(builtinsSrc, /\bconst\s+BUILTIN_PACKAGE_SPECS\b[^=]*=\s*\[/, "[", "]")
  for (const objBody of extractTopLevelObjects(specsBody ?? "")) {
    const id = findTopLevelProp(objBody, "id")?.match(/^["']([^"']+)["']/)?.[1]
    if (!id) continue
    const arrOf = (prop: string) => {
      const val = findTopLevelProp(objBody, prop)
      const end = val?.startsWith("[") ? findMatchingDelimiter(val, 0, "[", "]") : -1
      return end > 0 ? val!.slice(1, end) : ""
    }
    for (const t of extractStrings(arrOf("tools"))) toolToPackage.set(t, id)
    for (const h of extractStrings(arrOf("rpcHandlers"))) rpcHandlerToPackage.set(h, id)
    for (const sObj of extractTopLevelObjects(arrOf("exclusiveSlots"))) {
      const slot = findTopLevelProp(sObj, "slot")?.match(/^["']([^"']+)["']/)?.[1]
      if (slot) defaultExclusiveSlots.set(slot, id)
    }
  }

  for (const [k, v] of parseDirectStringMap(builtinsSrc, "BUILTIN_TOOL_TO_PACKAGE")) toolToPackage.set(k, v)
  for (const [k, v] of parseDirectStringMap(builtinsSrc, "BUILTIN_RPC_HANDLER_TO_PACKAGE")) rpcHandlerToPackage.set(k, v)
  for (const [k, v] of parseDirectStringMap(builtinsSrc, "DEFAULT_EXCLUSIVE_SLOTS")) defaultExclusiveSlots.set(k, v)

  return { exclusiveSlots, additiveSlots, toolToPackage, rpcHandlerToPackage, defaultExclusiveSlots, kernelCoreTools, kernelRpcHandlers, missingFiles }
}

function collectStringConstants(src: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of src.matchAll(/\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=]+)?\s*=\s*["']([^"']+)["'](?:\s+as\s+const)?/g)) {
    if (m[1] && m[2]) out.set(m[1], m[2])
  }
  return out
}

function collectImportAliases(src: string): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const blk of src.matchAll(/\bimport\s+\{([^}]+)\}\s+from\s+["'][^"']+["']/g)) {
    for (const part of blk[1]!.split(",")) {
      const m = part.trim().match(/^(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/)
      if (m?.[1] && m[2]) aliases.set(m[2], m[1])
    }
  }
  return aliases
}

function extractImportSpecifiers(src: string): string[] {
  const specs: string[] = []
  const patterns = [
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[A-Za-z0-9_$*,\s{}]|\bas\b)+\bfrom\s+["']([^"']+)["']/gm,
    /(?:^|[;\n])\s*import\s+["']([^"']+)["']/gm,
    /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]
  for (const re of patterns) for (const m of src.matchAll(re)) if (m[1]) specs.push(m[1])
  return specs
}

function findRegistryPackageRoot(repoRoot: string, relFile: string): string {
  let cur = toPosix(dirname(relFile))
  while (cur.startsWith("registry/")) {
    if (existsSync(join(repoRoot, cur, "package.json"))) return cur
    const parent = toPosix(dirname(cur))
    if (parent === cur || parent === "registry") break
    cur = parent
  }
  const parts = relFile.split("/")
  return parts[1]?.startsWith("@") && parts[2] ? `registry/${parts[1]}/${parts[2]}` : parts[1] ? `registry/${parts[1]}` : "registry"
}

function isHandlerGatedForPackage(src: string, handler: string, owner: string): boolean {
  const localConsts = collectStringConstants(src)
  const builtinRefRe = new RegExp(
    `\\bconst\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?::[^=]+)?=\\s*BUILTIN_RPC_HANDLER_TO_PACKAGE(?:\\.${handler}\\b|\\[["']${handler}["']\\])`,
    "g",
  )
  for (const m of src.matchAll(builtinRefRe)) {
    if (m[1]) localConsts.set(m[1], owner)
  }
  for (const m of src.matchAll(/\b(?:requireInBoxEnabled|isEnabled)\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1
    const closeIdx = findMatchingDelimiter(src, openIdx, "(", ")")
    if (closeIdx <= openIdx) continue
    const args = src.slice(openIdx + 1, closeIdx)
    if (extractStrings(args).includes(owner)) return true
    for (const id of args.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) if (localConsts.get(id[1]!) === owner) return true
    if (
      args.includes(`BUILTIN_RPC_HANDLER_TO_PACKAGE.${handler}`) ||
      args.includes(`BUILTIN_RPC_HANDLER_TO_PACKAGE["${handler}"]`) ||
      args.includes(`BUILTIN_RPC_HANDLER_TO_PACKAGE['${handler}']`)
    ) return true
  }
  return false
}

export function auditPackageCompleteness(repoRoot: string, opts?: PackageAuditOptions): PackageAuditReport {
  const options: Required<PackageAuditOptions> = {
    enforceSlotMounts: opts?.enforceSlotMounts ?? true,
    enforceRpcGates: opts?.enforceRpcGates ?? true,
  }
  const errors: PackageAuditIssue[] = []
  const warnings: PackageAuditIssue[] = []
  const addIssue = (category: PackageAuditCategory, severity: "error" | "warning", subject: string, message: string, file?: string) => {
    const issue: PackageAuditIssue = file ? { category, severity, subject, file, message } : { category, severity, subject, message }
    ;(severity === "error" ? errors : warnings).push(issue)
  }

  const protocol = parseProtocol(repoRoot)
  for (const missing of protocol.missingFiles) addIssue("exclusiveSlots", "error", missing, `Missing protocol file: ${missing}`, missing)

  // (a) Tool Ownership
  const globalConsts = new Map<string, string>()
  const protocolFiles = walkFiles(repoRoot, "packages/protocol/src", (f) => f.endsWith(".ts") && !isTestOrDts(f))
  const serverFiles = walkFiles(repoRoot, "apps/server/src", (f) => f.endsWith(".ts") && !isTestOrDts(f))
  for (const file of [...protocolFiles, ...serverFiles]) {
    const raw = readRel(repoRoot, file)
    if (raw) for (const [k, v] of collectStringConstants(stripComments(raw))) globalConsts.set(k, v)
  }

  const tools: { readonly name: string; readonly file: string; readonly owner: string | "kernel" | null }[] = []
  for (const file of serverFiles) {
    const raw = readRel(repoRoot, file)
    if (!raw || !raw.includes("defineTool")) continue
    const cleaned = stripComments(raw)
    const localConsts = collectStringConstants(cleaned)
    const aliases = collectImportAliases(cleaned)
    for (const m of cleaned.matchAll(/\bdefineTool\s*(?:<[^>]*>)?\s*\(\s*\{/g)) {
      const openIdx = m.index + m[0].length - 1
      const closeIdx = findMatchingDelimiter(cleaned, openIdx, "{", "}")
      if (closeIdx <= openIdx) continue
      const nameExpr = findTopLevelProp(cleaned.slice(openIdx + 1, closeIdx), "name")
      if (!nameExpr) continue
      const lit = nameExpr.match(/^["']([^"']+)["']/)?.[1]
      const ident = lit ? null : nameExpr.match(/^(?:[A-Za-z_$][A-Za-z0-9_$]*\.)?([A-Za-z_$][A-Za-z0-9_$]*)\b/)?.[1]
      const toolName = lit ?? (ident ? localConsts.get(ident) ?? globalConsts.get(aliases.get(ident) ?? ident) ?? null : null)
      if (!toolName) {
        if (ident) addIssue("tools", "error", ident, `${file}: defineTool({ name: ${ident} }) could not be resolved to a string constant.`, file)
        continue
      }
      const owner = protocol.toolToPackage.get(toolName) ?? (protocol.kernelCoreTools.has(toolName) ? "kernel" : null)
      tools.push({ name: toolName, file, owner })
      if (!owner) addIssue("tools", "error", toolName, `${file}: orphan tool "${toolName}" is not in BUILTIN_TOOL_TO_PACKAGE or KERNEL_CORE_TOOLS.`, file)
    }
  }

  // (b) Exclusive Slot Coverage & (c) Additive Slot Coverage
  const webFiles = walkFiles(repoRoot, "apps/web/src", (f) => /\.tsx?$/.test(f) && !isTestOrDts(f))
  const exclusiveMounts = new Map<string, Set<string>>()
  const additiveMounts = new Map<string, Set<string>>()
  const addMount = (target: Map<string, Set<string>>, slot: string, file: string) => {
    const set = target.get(slot)
    if (set) set.add(file)
    else target.set(slot, new Set([file]))
  }

  const exTagRe = /<ExclusiveSlot\b(?:[^<>]|=>)*?\bname\s*=\s*(?:\{\s*)?["']([^"']+)["'](?:\s*\})?/g
  const exHookRe = /\buseExclusiveSlotEntry\s*\(\s*["']([^"']+)["']\s*\)/g
  const addTagRe = /<AdditiveSlot\b(?:[^<>]|=>)*?\bname\s*=\s*(?:\{\s*)?["']([^"']+)["'](?:\s*\})?/g
  const addHookRe = /\buseAdditiveSlotEntries\s*\(\s*["']([^"']+)["']\s*\)/g
  const iconCallRe = /(?<!function\s+)\b(?:useIconOverride|useRegisteredIconOverride)\s*\(/

  for (const file of webFiles) {
    const raw = readRel(repoRoot, file)
    if (!raw) continue
    const cleaned = stripComments(raw)
    for (const m of cleaned.matchAll(exTagRe)) addMount(exclusiveMounts, m[1]!, file)
    for (const m of cleaned.matchAll(exHookRe)) addMount(exclusiveMounts, m[1]!, file)
    for (const m of cleaned.matchAll(addTagRe)) addMount(additiveMounts, m[1]!, file)
    for (const m of cleaned.matchAll(addHookRe)) addMount(additiveMounts, m[1]!, file)
    if (file.endsWith("/skins.ts")) {
      const tierBody = extractDelimitedAfter(cleaned, /\bconst\s+SKIN_SLOT_TIER\b[^=]*=\s*\{/, "{", "}")
      for (const m of (tierBody ?? "").matchAll(/["']?(theme\.tokens|fonts\.pack|icons\.pack)["']?\s*:/g)) {
        if (SKIN_SLOTS.has(m[1]!)) addMount(exclusiveMounts, m[1]!, file)
      }
    }
    if (iconCallRe.test(cleaned)) addMount(exclusiveMounts, "icons.pack", file)
  }

  const slotSeverity = options.enforceSlotMounts ? "error" : "warning"
  const exclusiveSlots = protocol.exclusiveSlots.map((slot) => {
    const owner = protocol.defaultExclusiveSlots.get(slot) ?? null
    const uiRequired = !NON_UI_EXCLUSIVE_SLOTS.has(slot)
    const mountedIn = [...(exclusiveMounts.get(slot) ?? [])].sort()
    if (!owner) addIssue("exclusiveSlots", "error", slot, `Exclusive slot "${slot}" has no default owner in DEFAULT_EXCLUSIVE_SLOTS.`)
    if (uiRequired && mountedIn.length === 0) addIssue("exclusiveSlots", slotSeverity, slot, `UI exclusive slot "${slot}" has no mount in apps/web/src/.`)
    return { slot, owner, uiRequired, mountedIn }
  })
  const additiveSlots = protocol.additiveSlots.map((slot) => {
    const mountedIn = [...(additiveMounts.get(slot) ?? [])].sort()
    if (mountedIn.length === 0) addIssue("additiveSlots", slotSeverity, slot, `Additive slot "${slot}" has no mount in apps/web/src/.`)
    return { slot, mountedIn }
  })

  // (d) DO RPC Handler Coverage & Gating
  const handlersDir = "apps/server/src/do/handlers"
  const handlerAbs = join(repoRoot, handlersDir)
  const handlerFiles = existsSync(handlerAbs)
    ? readdirSync(handlerAbs, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".ts") && !isTestOrDts(e.name) && e.name !== "inbox-gate.ts")
        .map((e) => toPosix(join(handlersDir, e.name)))
        .sort()
    : []

  const rpcHandlers = handlerFiles.map((file) => {
    const handler = basename(file, ".ts")
    const owner = protocol.rpcHandlerToPackage.get(handler) ?? (protocol.kernelRpcHandlers.has(handler) ? "kernel" : null)
    if (!owner) {
      addIssue("rpcHandlers", "error", handler, `${file}: DO RPC handler "${handler}" is not in BUILTIN_RPC_HANDLER_TO_PACKAGE or KERNEL_RPC_HANDLERS.`, file)
      return { handler, file, owner: null, gated: false }
    }
    if (owner === "kernel") return { handler, file, owner: "kernel" as const, gated: true }
    const gated = isHandlerGatedForPackage(stripComments(readRel(repoRoot, file) ?? ""), handler, owner)
    if (!gated) {
      addIssue("rpcHandlers", options.enforceRpcGates ? "error" : "warning", handler, `${file}: DO RPC handler "${handler}" (owner ${owner}) does not reference requireInBoxEnabled or isEnabled for "${owner}".`, file)
    }
    return { handler, file, owner, gated }
  })

  // (e) External Registry Boundary Isolation
  const registryPresent = existsSync(join(repoRoot, "registry"))
  const registryFiles = registryPresent ? walkFiles(repoRoot, "registry", (f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts")) : []
  const registryViolations: { readonly file: string; readonly specifier: string; readonly reason: string }[] = []

  for (const file of registryFiles) {
    const raw = readRel(repoRoot, file)
    if (!raw) continue
    const pkgRoot = findRegistryPackageRoot(repoRoot, file)
    for (const specifier of extractImportSpecifiers(stripComments(raw))) {
      if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
        const resolved = toPosix(normalize(join(dirname(file), specifier)))
        if (resolved !== pkgRoot && !resolved.startsWith(`${pkgRoot}/`)) {
          const targetsApps = resolved === "apps" || resolved.startsWith("apps/") || resolved.includes("/apps/")
          const reason = targetsApps ? `imports from apps/ (${resolved})` : `escapes own package root ${pkgRoot} (${resolved})`
          registryViolations.push({ file, specifier, reason })
          addIssue("registryIsolation", "error", specifier, `${file}: disallowed relative import "${specifier}" (${reason}).`, file)
        }
        continue
      }
      if (!ALLOWED_REGISTRY_IMPORTS.some((pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`))) {
        const reason = specifier.startsWith("apps/") || specifier.includes("/apps/")
          ? "imports from apps/"
          : `only ${ALLOWED_REGISTRY_IMPORTS.join(", ")} or package-local relative imports are allowed`
        registryViolations.push({ file, specifier, reason })
        addIssue("registryIsolation", "error", specifier, `${file}: disallowed registry import "${specifier}" (${reason}).`, file)
      }
    }
  }

  return {
    ok: errors.length === 0,
    options,
    tools,
    exclusiveSlots,
    additiveSlots,
    rpcHandlers,
    registryPresent,
    registryFilesScanned: registryFiles.length,
    registryViolations,
    errors,
    warnings,
    problems: errors.map((i) => `package-audit[${i.category}]: ${i.message}`),
  }
}

export function formatPackageAuditReport(report: PackageAuditReport): string {
  const ownedTools = report.tools.filter((t) => t.owner !== null).length
  const ownedExclusive = report.exclusiveSlots.filter((s) => s.owner !== null).length
  const uiExclusive = report.exclusiveSlots.filter((s) => s.uiRequired)
  const mountedExclusive = uiExclusive.filter((s) => s.mountedIn.length > 0).length
  const mountedAdditive = report.additiveSlots.filter((s) => s.mountedIn.length > 0).length
  const ownedRpc = report.rpcHandlers.filter((h) => h.owner !== null).length
  const builtinRpc = report.rpcHandlers.filter((h) => h.owner !== null && h.owner !== "kernel")
  const gatedRpc = builtinRpc.filter((h) => h.gated).length
  const statusOf = (cat: PackageAuditCategory): string =>
    report.errors.some((e) => e.category === cat) ? "FAIL" : report.warnings.some((w) => w.category === cat) ? "WARN" : "PASS"

  const rows: readonly [string, string, string][] = [
    ["Tool Ownership", statusOf("tools"), `${ownedTools}/${report.tools.length} owned`],
    ["Exclusive Slots", statusOf("exclusiveSlots"), `${ownedExclusive}/${report.exclusiveSlots.length} owners, ${mountedExclusive}/${uiExclusive.length} UI mounted`],
    ["Additive Slots", statusOf("additiveSlots"), `${mountedAdditive}/${report.additiveSlots.length} mounted`],
    ["DO RPC Handlers", statusOf("rpcHandlers"), `${ownedRpc}/${report.rpcHandlers.length} owned, ${gatedRpc}/${builtinRpc.length} gated`],
    ["Registry Isolation", statusOf("registryIsolation"), report.registryPresent ? `${report.registryFilesScanned} files, ${report.registryViolations.length} violations` : "no registry/ dir (skipped)"],
  ]

  const lines: string[] = [
    "Tock Package Completeness Audit",
    `Flags: enforceSlotMounts=${report.options.enforceSlotMounts}, enforceRpcGates=${report.options.enforceRpcGates}`,
    "",
    `${"Invariant".padEnd(20)}  ${"Status".padEnd(6)}  Summary`,
    `${"-".repeat(20)}  ${"-".repeat(6)}  ${"-".repeat(44)}`,
    ...rows.map(([name, status, summary]) => `${name.padEnd(20)}  ${status.padEnd(6)}  ${summary}`),
  ]
  if (report.errors.length > 0) lines.push("", `Errors (${report.errors.length}):`, ...report.errors.map((i) => `  [ERROR][${i.category}] ${i.message}`))
  if (report.warnings.length > 0) lines.push("", `Warnings (${report.warnings.length}):`, ...report.warnings.map((i) => `  [WARN][${i.category}] ${i.message}`))
  lines.push("", report.ok ? `Result: PASS (0 errors, ${report.warnings.length} warnings)` : `Result: FAIL (${report.errors.length} errors, ${report.warnings.length} warnings)`)
  return lines.join("\n")
}
