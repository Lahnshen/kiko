import type { ReactNode } from "react"

export type AttachmentPictogramFamily =
  | "doc"
  | "text"
  | "zip"
  | "video"
  | "audio"
  | "sheet"
  | "slides"
  | "code"
  | "data"
  | "design"
  | "image"
  | "font"
  | "book"
  | "other"

const FAMILY_EXTENSIONS: Readonly<Record<Exclude<AttachmentPictogramFamily, "other">, readonly string[]>> = {
  doc: ["pdf", "doc", "docx", "pages", "rtf"],
  text: ["txt", "md", "log"],
  zip: ["zip", "rar", "7z", "tar", "gz"],
  video: ["mp4", "mov", "webm", "mkv", "m4v"],
  audio: ["mp3", "wav", "m4a", "aac", "flac", "ogg"],
  sheet: ["csv", "xlsx", "xls", "numbers", "tsv"],
  slides: ["key", "pptx", "ppt"],
  code: ["js", "ts", "tsx", "jsx", "py", "html", "css", "sh", "go", "rs", "rb", "java", "c", "cpp", "h"],
  data: ["json", "yaml", "yml", "xml", "sql", "toml", "ics"],
  design: ["fig", "sketch", "psd", "ai", "svg"],
  image: ["png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "avif", "bmp", "tif", "tiff"],
  font: ["ttf", "otf", "woff", "woff2"],
  book: ["epub", "mobi"],
}

const EXT_TO_FAMILY = new Map<string, AttachmentPictogramFamily>()
for (const [family, exts] of Object.entries(FAMILY_EXTENSIONS) as Array<
  [Exclude<AttachmentPictogramFamily, "other">, readonly string[]]
>) {
  for (const ext of exts) EXT_TO_FAMILY.set(ext, family)
}

const MB = 1048576
const KB = 1024

/** Compact byte label matching the attachment tray & sent file cards ("6.4 MB", "184 KB"). */
export function formatCompactAttachmentSize(bytes: number): string {
  if (bytes <= 0) return "0 KB"
  if (bytes >= MB) return `${(bytes / MB).toFixed(1).replace(/\.0$/, "")} MB`
  return `${Math.max(1, Math.round(bytes / KB))} KB`
}

export function attachmentExtOf(name: string): string {
  const dot = name.lastIndexOf(".")
  if (dot <= 0 || dot === name.length - 1) return ""
  return name.slice(dot + 1).toLowerCase()
}

export function attachmentPictogramFamily(nameOrExt: string): AttachmentPictogramFamily {
  const ext = nameOrExt.includes(".") ? attachmentExtOf(nameOrExt) : nameOrExt.toLowerCase()
  return EXT_TO_FAMILY.get(ext) ?? "other"
}

/**
 * Splits a filename (without its extension, which lives on the pictogram) so long names
 * keep their trailing characters: "Reactions, final En…-html".
 */
export function splitMiddleAttachmentName(name: string): readonly [head: string, tail: string] {
  const dot = name.lastIndexOf(".")
  const base = dot > 0 ? name.slice(0, dot) : name
  if (base.length <= 22) return [base, ""]
  return [`${base.slice(0, 16).trimEnd()}…`, base.slice(-5)]
}

const STROKE_PROPS = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
}

function renderFamilyGlyph(family: AttachmentPictogramFamily): ReactNode {
  switch (family) {
    case "doc":
      return <path {...STROKE_PROPS} d="M10 16h9 M10 20.5h16 M10 25h16 M10 29.5h11" />
    case "text":
      return <path {...STROKE_PROPS} d="M10 16h16 M10 20.5h13 M10 25h16 M10 29.5h8" />
    case "zip":
      return (
        <>
          <path {...STROKE_PROPS} d="M18 12v3 M16 15h2 M18 17.5h2 M16 20h2 M18 22.5h2" />
          <rect x="15.5" y="25" width="5" height="6" rx="1.4" {...STROKE_PROPS} />
        </>
      )
    case "video":
      return (
        <>
          <rect x="8.5" y="15" width="19" height="15" rx="3" {...STROKE_PROPS} />
          <path d="M16 19.2v6.6l5.4-3.3z" fill="currentColor" />
        </>
      )
    case "audio":
      return <path {...STROKE_PROPS} d="M10 21v3 M13.5 18.5v8 M17 15.5v14 M20.5 19v7 M24 17v11 M27.5 21.5v2" />
    case "sheet":
      return (
        <>
          <rect x="8.5" y="15" width="19" height="15" rx="2.5" {...STROKE_PROPS} />
          <path {...STROKE_PROPS} d="M8.5 20h19 M8.5 25h19 M15 15v15" />
        </>
      )
    case "slides":
      return (
        <>
          <rect x="8" y="15" width="20" height="13" rx="2.5" {...STROKE_PROPS} />
          <path {...STROKE_PROPS} d="M18 28v3 M14.5 31h7 M12.5 24.5v-2 M16 24.5v-4.5 M19.5 24.5v-3" />
        </>
      )
    case "code":
      return <path {...STROKE_PROPS} d="M14 18l-4.5 4.5 4.5 4.5 M22 18l4.5 4.5-4.5 4.5 M19.6 16.5l-3.2 12" />
    case "data":
      return (
        <>
          <path
            {...STROKE_PROPS}
            d="M14.5 15.5c-2 0-2.7.9-2.7 2.7v1.6c0 1.2-.6 2-1.9 2.4 1.3.4 1.9 1.2 1.9 2.4v1.6c0 1.8.7 2.7 2.7 2.7 M21.5 15.5c2 0 2.7.9 2.7 2.7v1.6c0 1.2.6 2 1.9 2.4-1.3.4-1.9 1.2-1.9 2.4v1.6c0 1.8-.7 2.7-2.7 2.7"
          />
          <circle cx="18" cy="22.4" r="1.1" fill="currentColor" />
        </>
      )
    case "design":
      return (
        <>
          <path {...STROKE_PROPS} d="M18 14.5l5.5 5.5-4 9h-3l-4-9z M18 14.5v7" />
          <circle cx="18" cy="23" r="1.4" fill="currentColor" />
          <path {...STROKE_PROPS} d="M15.5 31.5h5" />
        </>
      )
    case "image":
      return (
        <>
          <rect x="8.5" y="15" width="19" height="15" rx="2.5" {...STROKE_PROPS} />
          <circle cx="22.5" cy="19.6" r="1.7" fill="currentColor" />
          <path {...STROKE_PROPS} d="M9 28l5.5-5.5 4 4 2.5-2.5 6 5" />
        </>
      )
    case "font":
      return (
        <>
          <path {...STROKE_PROPS} d="M10 30l5-14 5 14 M11.8 25.2h6.4" />
          <path
            {...STROKE_PROPS}
            d="M26.5 22.5v7.5 M26.5 25.3c0-1.7-1.1-2.8-2.6-2.8s-2.6 1.2-2.6 3.3 1.1 3.3 2.6 3.3 2.6-1.1 2.6-2.8"
          />
        </>
      )
    case "book":
      return (
        <path
          {...STROKE_PROPS}
          d="M18 18c-2.2-1.5-5-1.9-8-1.5v12.5c3-.4 5.8 0 8 1.5 2.2-1.5 5-1.9 8-1.5V16.5c-3-.4-5.8 0-8 1.5z M18 18v12.5"
        />
      )
    default:
      return (
        <>
          <path {...STROKE_PROPS} d="M14.5 19.5a3.5 3.5 0 1 1 5 3.1c-.9.5-1.5 1.1-1.5 2.1v.6" opacity="0.7" />
          <circle cx="18" cy="29" r="1" fill="currentColor" opacity="0.7" />
        </>
      )
  }
}

/**
 * Round-5 mono folded-page file pictogram (36x46 viewBox). Used for non-media files in both
 * the composer attachment tray and sent message file cards.
 */
export function AttachmentPictogram({
  name,
  labelOverride,
  className,
}: {
  readonly name: string
  readonly labelOverride?: string
  readonly className?: string
}) {
  const ext = attachmentExtOf(name)
  const family = attachmentPictogramFamily(ext)
  const label = (labelOverride || ext || "file").toUpperCase().slice(0, 4)

  return (
    <svg viewBox="0 0 36 46" aria-hidden="true" className={className ? `tk-pg-svg ${className}` : "tk-pg-svg"}>
      <path
        className="tk-pg-pp"
        d="M6 1.5h16.8a3 3 0 0 1 2.1.9l8.2 8.2a3 3 0 0 1 .9 2.1V40.5a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4v-35a4 4 0 0 1 4-4z"
      />
      <path className="tk-pg-pf" d="M23 1.8v6.7a3 3 0 0 0 3 3h7.7" />
      <g className="tk-pg-gl">{renderFamilyGlyph(family)}</g>
      <text className="tk-pg-lb" x="18" y="40.6" textAnchor="middle">
        {label}
      </text>
    </svg>
  )
}
