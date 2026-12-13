import { normalizeArtifactPath, type ArtifactFileMap } from "@kiko/protocol/artifacts"

const IMPORT_RE =
  /((?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|import\s*\(\s*)(["'])(\.[^"']+)\2/g

function resolveRelativePath(fromPath: string, specifier: string, files: ReadonlyMap<string, string>): string | null {
  const fromParts = fromPath.split("/").slice(0, -1)
  const rawParts = specifier.split("/")
  const resolved: string[] = [...fromParts]

  for (const part of rawParts) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (resolved.length === 0) return null
      resolved.pop()
    } else {
      resolved.push(part)
    }
  }

  const base = resolved.join("/")
  const candidates = [base, `${base}.js`, `${base}.mjs`, `${base}/index.js`, `${base}/index.mjs`]
  for (const candidate of candidates) {
    const normalized = normalizeArtifactPath(candidate)
    if (normalized && files.has(normalized)) return normalized
  }
  return null
}

export interface LinkedArtifactModules {
  readonly entryUrl: string
  readonly cssBlocks: readonly { readonly path: string; readonly css: string }[]
  readonly dispose: () => void
}

export function extractRelativeImports(fromPath: string, source: string, files: ReadonlyMap<string, string>): readonly string[] {
  const deps: string[] = []
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[3]
    if (!spec) continue
    const target = resolveRelativePath(fromPath, spec, files)
    if (target) deps.push(target)
  }
  return deps
}

export function linkArtifactModules(
  entryPath: string,
  fileMap: ArtifactFileMap,
  createUrl: (blob: Blob) => string = (blob) => URL.createObjectURL(blob),
  revokeUrl: (url: string) => void = (url) => URL.revokeObjectURL(url),
): LinkedArtifactModules {
  const normalizedEntry = normalizeArtifactPath(entryPath)
  if (!normalizedEntry) {
    throw new Error(`Invalid artifact entry path: ${entryPath}`)
  }

  const files = new Map<string, string>()
  const cssBlocks: { readonly path: string; readonly css: string }[] = []

  for (const [rawPath, content] of Object.entries(fileMap)) {
    const normalized = normalizeArtifactPath(rawPath)
    if (!normalized) throw new Error(`Invalid artifact file path: ${rawPath}`)
    if (normalized.endsWith(".css")) {
      cssBlocks.push({ path: normalized, css: content })
    } else {
      files.set(normalized, content)
    }
  }

  if (!files.has(normalizedEntry)) {
    throw new Error(`Artifact entry file not found: ${normalizedEntry}`)
  }

  const urls = new Map<string, string>()
  const visiting = new Set<string>()
  const createdUrls: string[] = []

  const buildModule = (path: string): string => {
    const existing = urls.get(path)
    if (existing) return existing
    if (visiting.has(path)) {
      throw new Error(`Circular relative import detected involving ${path}`)
    }
    visiting.add(path)

    const raw = files.get(path)
    if (raw === undefined) {
      throw new Error(`Missing module: ${path}`)
    }

    const rewritten = raw.replace(IMPORT_RE, (full, prefix: string, quote: string, spec: string) => {
      const target = resolveRelativePath(path, spec, files)
      if (!target) {
        if (spec.endsWith(".css")) {
          // CSS files are injected directly into the document head by the bootstrap;
          // use a blob: URL (never data:) so strict sandbox CSP script-src allows it.
          let stubUrl = urls.get("__css_stub__")
          if (!stubUrl) {
            stubUrl = createUrl(new Blob(["export default undefined"], { type: "text/javascript;charset=utf-8" }))
            urls.set("__css_stub__", stubUrl)
            createdUrls.push(stubUrl)
          }
          return `${prefix}${quote}${stubUrl}${quote}`
        }
        throw new Error(`Unresolved relative import "${spec}" in ${path}`)
      }
      const targetUrl = buildModule(target)
      return `${prefix}${quote}${targetUrl}${quote}`
    })

    visiting.delete(path)
    const blob = new Blob([rewritten], { type: "text/javascript;charset=utf-8" })
    const url = createUrl(blob)
    urls.set(path, url)
    createdUrls.push(url)
    return url
  }

  try {
    const entryUrl = buildModule(normalizedEntry)
    return {
      entryUrl,
      cssBlocks,
      dispose: () => {
        for (const url of createdUrls) revokeUrl(url)
      },
    }
  } catch (error) {
    for (const url of createdUrls) revokeUrl(url)
    throw error
  }
}
