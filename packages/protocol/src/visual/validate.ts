import { createParser, type ParseResult } from "@openuidev/lang-core"
import { getKikoProtocolLibrary } from "./catalog"
import { isVisualSpec, type VisualSpec } from "./patch"
import { repairOpenUIWithReport } from "./repair"

export interface VisualProblem {
  readonly path: string
  readonly message: string
}

export type OpenUIValidationResult =
  | {
      readonly ok: true
      readonly code: string
      readonly parsed: ParseResult
      readonly warnings: readonly string[]
    }
  | {
      readonly ok: false
      readonly problems: readonly VisualProblem[]
    }

let cachedParser: ReturnType<typeof createParser> | null = null

function getParser() {
  if (!cachedParser) {
    cachedParser = createParser(getKikoProtocolLibrary().toJSONSchema())
  }
  return cachedParser
}

/**
 * Validate an OpenUI Lang program against Kiko's component library schema.
 * Fatal errors reject the program with actionable messages; non-fatal warnings are preserved.
 */
export function validateOpenUI(raw: unknown): OpenUIValidationResult {
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      problems: [{ path: "/code", message: "OpenUI program must be a non-empty string." }],
    }
  }

  const report = repairOpenUIWithReport(raw)
  const code = report.code
  if (!code) {
    return {
      ok: false,
      problems: [{ path: "/code", message: "OpenUI program must be a non-empty string." }],
    }
  }
  const parsed = getParser().parse(code)
  const errors = parsed.meta.errors ?? []
  const fatal = errors.filter((e) => e.severity !== "warning")
  const warnings = errors.filter((e) => e.severity === "warning").map((e) => e.message)

  // Reject when dangling-reference pruning removed the only children of a titleless root layout.
  if (report.emptiedArrays > 0 && parsed.root && typeof parsed.root === "object") {
    const rootNode = parsed.root as { readonly props?: Record<string, unknown> }
    const rootChildren = rootNode.props?.children
    const rootTitle = rootNode.props?.title
    if (Array.isArray(rootChildren) && rootChildren.length === 0 && !rootTitle) {
      const uniqueRefs = [...new Set(report.prunedRefs)]
      return {
        ok: false,
        problems: uniqueRefs.map((name) => ({
          path: "/code",
          message: `Unresolved reference "${name}" in OpenUI program; define it before use.`,
        })),
      }
    }
  }

  const incompleteProblems: VisualProblem[] = []
  if (parsed.meta.incomplete) {
    incompleteProblems.push({
      path: "/code",
      message: "OpenUI program is incomplete (truncated); finish the program before rendering.",
    })
  }
  for (const name of parsed.meta.unresolved ?? []) {
    incompleteProblems.push({
      path: "/code",
      message: `Unresolved reference "${name}" in OpenUI program; define it before use.`,
    })
  }
  if (incompleteProblems.length > 0) {
    return {
      ok: false,
      problems: [
        ...fatal.map((e) => ({
          path: e.statementId ? `/${e.statementId}` : "/code",
          message: e.message,
        })),
        ...incompleteProblems,
      ],
    }
  }

  if (!parsed.root && fatal.length === 0) {
    return {
      ok: false,
      problems: [
        {
          path: "/root",
          message: 'OpenUI program has no root statement. Start with `root = Stack([...])` or `root = Card(...)`.',
        },
      ],
    }
  }

  if (fatal.length > 0) {
    return {
      ok: false,
      problems: fatal.map((e) => ({
        path: e.statementId ? `/${e.statementId}` : "/code",
        message: e.message,
      })),
    }
  }

  return { ok: true, code, parsed, warnings }
}

export interface InlineVisualParseResult {
  readonly openui?: string
  readonly legacySpec?: VisualSpec
  readonly error?: string
}

/**
 * Inspect an inline fenced code block (```openui, ```openui-lang, or historical ```visual JSON).
 */
export function parseInlineVisualBlock(raw: string, language = "openui"): InlineVisualParseResult {
  const trimmed = raw.trim()
  if (!trimmed) return {}

  const lower = language.toLowerCase()
  if (lower.startsWith("openui") || !trimmed.startsWith("{")) {
    return { openui: trimmed }
  }

  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isVisualSpec(parsed)) return { legacySpec: parsed }
    return { error: "Legacy visual JSON is missing root or elements." }
  } catch {
    return { openui: trimmed }
  }
}

export {
  isOpenUICode,
  isVisualSpec,
  mergeOpenUI,
  type VisualDocument,
  type VisualElement,
  type VisualSpec,
  type VisualSpecPatch,
  type VisualStatePatch,
} from "./patch"
export { repairOpenUI, type RepairOpenUIOptions } from "./repair"
