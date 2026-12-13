export interface CloudflareHeaderRule {
  readonly pattern: string
  readonly regex: RegExp
  readonly set: ReadonlyArray<readonly [name: string, value: string]>
  readonly unset: readonly string[]
}

function patternToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:([A-Za-z0-9_]+)/g, "[^/]+")
    .replace(/\*/g, ".*")
  return new RegExp(`^${escaped}$`)
}

/**
 * Exact Cloudflare Workers Assets / Pages `_headers` parser & evaluator
 * (matches asset-worker `attachCustomHeaders`: matching rules run in order,
 * `! Header` unsets, repeated header names across rules APPEND).
 */
export function parseCloudflareHeaders(raw: string): readonly CloudflareHeaderRule[] {
  const rules: CloudflareHeaderRule[] = []
  let current: { pattern: string; set: Array<readonly [string, string]>; unset: string[] } | null = null

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (!/^\s/.test(rawLine)) {
      current = { pattern: trimmed, set: [], unset: [] }
      rules.push({
        pattern: current.pattern,
        regex: patternToRegex(current.pattern),
        set: current.set,
        unset: current.unset,
      })
      continue
    }
    if (!current) continue
    if (trimmed.startsWith("! ")) {
      current.unset.push(trimmed.slice(2).trim())
      continue
    }
    const colon = trimmed.indexOf(":")
    if (colon > 0) {
      current.set.push([trimmed.slice(0, colon).trim(), trimmed.slice(colon + 1).trim()])
    }
  }
  return rules
}

export function evaluateCloudflareHeaders(rules: readonly CloudflareHeaderRule[], pathname: string): Headers {
  const headers = new Headers()
  const setMap = new Set<string>()
  for (const rule of rules) {
    if (!rule.regex.test(pathname)) continue
    for (const key of rule.unset) {
      headers.delete(key)
    }
    for (const [key, value] of rule.set) {
      const lower = key.toLowerCase()
      if (setMap.has(lower)) {
        headers.append(key, value)
      } else {
        headers.set(key, value)
        setMap.add(lower)
      }
    }
  }
  return headers
}
