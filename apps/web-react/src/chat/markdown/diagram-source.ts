/**
 * The app themes every diagram (index.css .tk-pele, the design's Yuki theme), so a diagram's own styling is dropped
 * before it renders: `classDef`, `style`, `linkStyle`, `%%{init}%%` directives and front matter. A node keeps one of
 * the four tones the theme knows (`:::ok`, `:::warn`, `:::fail`, `:::info`); any other class goes. What the model
 * wrote is still what the Code view shows and copies.
 */
const TONES = new Set(["ok", "warn", "fail", "info"])

export function themedDiagramSource(source: string): string {
  let text = source.replace(/%%\{[\s\S]*?\}%%\s*\n?/g, "")
  text = text.replace(/^---\n[\s\S]*?\n---\n/, "")
  const lines = text.split("\n").filter((line) => {
    const trimmed = line.trim()
    if (/^(?:classDef|style|linkStyle)\s/.test(trimmed)) return false
    // `class A,B fail` assigns a class: keep it for a tone, drop it otherwise.
    const assignment = /^class\s+[^\s]+\s+([\w-]+)\s*;?$/.exec(trimmed)
    if (assignment && !TONES.has(assignment[1]!)) return false
    return true
  })
  return lines.join("\n").replace(/:::([\w-]+)/g, (match, name: string) => (TONES.has(name) ? match : ""))
}

/** A diagram's kind, for its card's label. */
export function diagramKind(source: string): string {
  const first = source.trimStart().split(/\s/, 1)[0]?.toLowerCase() ?? ""
  if (first.startsWith("flowchart") || first === "graph") return "Flowchart"
  if (first.startsWith("sequence")) return "Sequence"
  if (first.startsWith("state")) return "State"
  if (first.startsWith("class")) return "Class"
  if (first.startsWith("er")) return "Entity relationship"
  if (first.startsWith("gantt")) return "Timeline"
  if (first.startsWith("timeline")) return "Timeline"
  if (first.startsWith("journey")) return "Journey"
  if (first.startsWith("mindmap")) return "Mind map"
  if (first.startsWith("pie")) return "Pie"
  return "Diagram"
}
