import { CheckmarkCircle02Icon, Clock01Icon, Folder01Icon, Globe02Icon, HashtagIcon, Plug01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { formatAttachmentSize, middleTruncateAttachmentName } from "@kiko/client/chat/attachmentFormat"
import { fileParts, MAIN_THREAD_ID, type MentionKind } from "@kiko/protocol"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { createElement, Fragment, useState, type ComponentType, type ReactNode } from "react"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import { useAdditiveSlotEntries, usePackageSlotSnapshot } from "~/packages/slot-store"
import {
  APP_BRAND_SVG_PATHS,
  AppBrandIcon,
  chipLead,
  contextChipClass,
  contextChipLabelClass,
  contextChipStateClass,
  documentChipKind,
  FILE_CHIP_LABEL_CLASS,
  FILE_CHIP_NAME_CLASS,
  FILE_CHIP_SIZE_CLASS,
  type ContextChipKind,
} from "~/components/chat/ContextChip"
import { loadPierreIcons, PierreEntryIcon, pierreIcons } from "~/components/chat/PierreEntryIcon"
import { cn } from "~/lib/utils"
import { titleOf, useAppStore } from "~/state/app-store"
import { skillList, skillsLoaded } from "~/state/skills"
import { fileUrl, isImage } from "./attachments"

/**
 * Ported from t3code / apps/web/src/chat/mention.tsx:
 * Chips and tokens (TDS ChipSystem): one shape for everything you can drop into a message that stands for
 * something bigger. On the wire every chip is plain text (@kiko/protocol mentions.ts), so the editor and the
 * bubbles rebuild the same chip from the same text.
 */
export type Look = MentionKind | "image" | "code" | "link"

export type MentionIconKey =
  | "hash"
  | "check-circle"
  | "folder-simple"
  | "plug"
  | "clock"
  | "github-logo"
  | "notion-logo"
  | "google-drive-logo"
  | "globe"
  | "file"

export type Lead =
  | { readonly type: "avatar"; readonly text: string }
  | { readonly type: "icon"; readonly icon: MentionIconKey }
  | { readonly type: "slash" }
  | { readonly type: "thumb"; readonly src: string }
  | { readonly type: "mark"; readonly icon: MentionIconKey }
  | { readonly type: "favicon"; readonly host: string }
  | { readonly type: "pierre"; readonly path: string }
  | { readonly type: "none" }

export interface View {
  readonly look: Look
  readonly label: string
  readonly lead: Lead
  readonly gone?: boolean
  readonly kind: MentionKind | "code" | "link"
  readonly value: string
}

/** Connected apps Kiko knows by name (populated dynamically from live MCP servers, never fake defaults). */
export const APPS: Record<string, { label: string; icon: MentionIconKey; href: string; note: string }> = {}

/** Helpers on the crew (no fake/hardcoded defaults). */
export const HELPERS: Record<string, { label: string; note: string }> = {}


const webHost = (href: string | undefined): string | null => {
  if (!href) return null
  try {
    const base = typeof location !== "undefined" ? location.href : "https://kiko.local"
    const url = new URL(href, base)
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname : null
  } catch {
    return null
  }
}

const iconUrl = (host: string) => `/api/link/icon?host=${encodeURIComponent(host)}`

const LEAD = /^https?:\/\//i

/** A bare URL reads as host and path, cut at 26 characters with one ellipsis. */
function shortUrl(href: string) {
  const bare = href.replace(LEAD, "").replace(/^www\./, "").replace(/\/$/, "")
  return bare.length > 26 ? `${bare.slice(0, 26).replace(/[./-]+$/, "")}…` : bare
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((part) => Array.from(part)[0] ?? "")
    .join("")
    .slice(0, 2)

/** "Fri 9:00" for a date mention, or the value when it isn't one. */
function dateLabel(value: string) {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return value
  return `${at.toLocaleDateString("en-US", { weekday: "short" })} ${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`
}

const MAX_UPLOADED_FILE_CACHE = 256
const uploadedFileSizes = new Map<string, number>()
const uploadedFilePreviews = new Map<string, string>()

export const rememberFileSize = (id: string, size: number, preview?: string | null) => {
  if (!id) return
  if (size > 0) {
    if (uploadedFileSizes.size >= MAX_UPLOADED_FILE_CACHE && !uploadedFileSizes.has(id)) {
      const oldest = uploadedFileSizes.keys().next().value
      if (oldest !== undefined) uploadedFileSizes.delete(oldest)
    }
    uploadedFileSizes.set(id, size)
  }
  if (preview) {
    if (uploadedFilePreviews.size >= MAX_UPLOADED_FILE_CACHE && !uploadedFilePreviews.has(id)) {
      const oldest = uploadedFilePreviews.keys().next().value
      if (oldest !== undefined) uploadedFilePreviews.delete(oldest)
    }
    uploadedFilePreviews.set(id, preview)
  }
}

/** What a mention looks like, from its kind and value: its label, its lead, and whether what it names is gone. */
export function viewOf(kind: MentionKind | "code" | "link", value: string): View {
  switch (kind) {
    case "helper":
      return {
        look: kind,
        kind,
        value,
        label: HELPERS[value]?.label ?? value,
        lead: { type: "avatar", text: initials(HELPERS[value]?.label ?? value).toUpperCase() },
      }
    case "person":
      return { look: kind, kind, value, label: value, lead: { type: "avatar", text: initials(value).toUpperCase() } }
    case "channel": {
      if (value === MAIN_THREAD_ID) {
        return {
          look: kind,
          kind,
          value,
          label: "Yuki",
          lead: { type: "icon", icon: "hash" },
        }
      }
      const sessions = useAppStore.getState().sessions
      const session = sessions.find((entry) => entry.id === value)
      return {
        look: kind,
        kind,
        value,
        label: session ? titleOf(session) : "Deleted chat",
        lead: { type: "icon", icon: "hash" },
        gone: !session && sessions.length > 0,
      }
    }
    case "task":
      return { look: kind, kind, value, label: value, lead: { type: "icon", icon: "check-circle" } }
    case "skill":
      return {
        look: kind,
        kind,
        value,
        label: value,
        lead: { type: "slash" },
        gone: skillsLoaded() && !skillList().some((skill) => skill.name === value),
      }
    case "file": {
      const { id, name } = fileParts(value)
      const preview = uploadedFilePreviews.get(id)
      if (isImage(name)) {
        return { look: "image", kind, value, label: name, lead: { type: "thumb", src: preview ?? fileUrl(id) } }
      }
      return { look: kind, kind, value, label: name, lead: { type: "pierre", path: name } }
    }
    case "folder":
      return { look: kind, kind, value, label: value, lead: { type: "icon", icon: "folder-simple" } }
    case "app":
      return {
        look: kind,
        kind,
        value,
        label: APPS[value]?.label ?? value,
        lead: { type: "mark", icon: APPS[value]?.icon ?? "plug" },
      }
    case "date":
      return { look: kind, kind, value, label: dateLabel(value), lead: { type: "icon", icon: "clock" } }
    case "code":
      return { look: kind, kind, value, label: value, lead: { type: "none" } }
    case "link":
      return {
        look: kind,
        kind,
        value,
        label: shortUrl(value),
        lead: { type: "favicon", host: (webHost(value) ?? "").replace(/^www\./, "") },
      }
  }
}

/** A file chip's size as t3code writes it (formatAttachmentSize), from the upload that made it. */
const fileSizeLabel = (view: Pick<View, "kind" | "value" | "label" | "gone">): string | undefined => {
  if (view.gone || view.kind !== "file") return undefined
  const id = view.value.split("/", 1)[0]
  const bytes = id ? uploadedFileSizes.get(id) : undefined
  return bytes ? formatAttachmentSize(bytes) : undefined
}

/** Tooltip text for a chip: full address, file name + size, helper/app note, skill description. */
function tipOf(view: Pick<View, "kind" | "value" | "label" | "gone">): string | undefined {
  if (view.gone) return `${view.label} is gone`
  switch (view.kind) {
    case "link":
      return view.value
    case "helper":
      return HELPERS[view.value]?.note
    case "app":
      return APPS[view.value]?.note
    case "skill":
      return skillList().find((skill) => skill.name === view.value)?.description || undefined
    case "date":
      return new Date(view.value).toLocaleString()
    case "code":
      return undefined
    case "file": {
      const size = fileSizeLabel(view)
      return size ? `${view.label}\n${size}` : view.label
    }
    default:
      return view.label
  }
}

/** t3code's ContextChip kind for each of Kiko's chips. */
const chipKind = (view: Pick<View, "kind" | "label">): ContextChipKind => {
  switch (view.kind) {
    case "file":
      return documentChipKind(view.label) ?? (isImage(view.label) ? "image" : "file")
    case "folder":
      return "file"
    case "channel":
    case "task":
      return "thread"
    case "skill":
      return "skill"
    case "helper":
      return "model"
    case "link":
    case "code":
      return "neutral"
    default:
      return "mention"
  }
}

const SVG_NS = "http://www.w3.org/2000/svg"
const SVG_TAG = `${SVG_NS} svg`
const PATH_TAG = `${SVG_NS} path`
const CIRCLE_TAG = `${SVG_NS} circle`
const LINE_TAG = `${SVG_NS} line`

/** Crisp inline icon paths for ProseMirror's static DOMOutputSpec, which cannot render React components. */
function inlineIconSpec(icon: MentionIconKey, extraAttrs: Record<string, string> = {}): [string, Record<string, string>, ...unknown[]] {
  const base = {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    class: "size-3.5 shrink-0",
    ...extraAttrs,
  }
  switch (icon) {
    case "hash":
      return [
        SVG_TAG,
        base,
        [LINE_TAG, { x1: "4", x2: "20", y1: "9", y2: "9" }],
        [LINE_TAG, { x1: "4", x2: "20", y1: "15", y2: "15" }],
        [LINE_TAG, { x1: "10", x2: "8", y1: "3", y2: "21" }],
        [LINE_TAG, { x1: "16", x2: "14", y1: "3", y2: "21" }],
      ]
    case "check-circle":
      return [
        SVG_TAG,
        base,
        [CIRCLE_TAG, { cx: "12", cy: "12", r: "10" }],
        [PATH_TAG, { d: "m9 12 2 2 4-4" }],
      ]
    case "folder-simple":
      return [
        SVG_TAG,
        base,
        [PATH_TAG, { d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" }],
      ]
    case "clock":
      return [
        SVG_TAG,
        base,
        [CIRCLE_TAG, { cx: "12", cy: "12", r: "10" }],
        [PATH_TAG, { d: "M12 6v6l4 2" }],
      ]
    case "globe":
      return [
        SVG_TAG,
        base,
        [CIRCLE_TAG, { cx: "12", cy: "12", r: "10" }],
        [PATH_TAG, { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" }],
        [PATH_TAG, { d: "M2 12h20" }],
      ]
    case "file":
      return [
        SVG_TAG,
        base,
        [PATH_TAG, { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }],
        [PATH_TAG, { d: "M14 2v4a2 2 0 0 0 2 2h4" }],
      ]
    case "github-logo":
    case "notion-logo":
    case "google-drive-logo": {
      const appKey = icon === "github-logo" ? "github" : icon === "notion-logo" ? "notion" : "drive"
      return [
        SVG_TAG,
        {
          viewBox: "0 0 256 256",
          fill: "currentColor",
          class: "size-3.5 shrink-0",
          ...extraAttrs,
        },
        [PATH_TAG, { d: APP_BRAND_SVG_PATHS[appKey]! }],
      ]
    }
    default:
      return [
        SVG_TAG,
        base,
        [PATH_TAG, { d: "M12 22v-5" }],
        [PATH_TAG, { d: "M9 8V2" }],
        [PATH_TAG, { d: "M15 8V2" }],
        [PATH_TAG, { d: "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" }],
      ]
  }
}

/**
 * The ProseMirror spec of a chip in the editor: the same markup as ContextChip, built once when the node renders.
 * The label is stored on the node so a draft restores without waiting for any list.
 */
export function mentionSpec(
  kind: MentionKind | "link",
  value: string,
  label: string,
): [string, Record<string, string>, ...unknown[]] {
  const view = viewOf(kind, value)
  const lead = view.lead
  const pierreSlot = (path: string, entryKind: "file" | "directory") => {
    void loadPierreIcons()
    const mod = pierreIcons()
    const resolved = mod?.resolvePierreIconForEntry(path, entryKind)
    if (resolved) {
      const colors = mod!.ICON_COLORS[resolved.token ?? "default"] ?? mod!.ICON_COLORS.default!
      return [
        "span",
        { class: chipLead.slot, "data-lead": "pierre", "aria-hidden": "true" },
        [
          SVG_TAG,
          {
            viewBox: "0 0 16 16",
            "data-pierre-icon": resolved.name,
            ...(resolved.token ? { "data-icon-token": resolved.token } : {}),
            class: "size-3.5 shrink-0",
            style: `color: ${colors}`,
          },
          ["use", { href: `#${resolved.name}` }],
        ],
      ]
    }
    return [
      "span",
      {
        class: chipLead.slot,
        "data-lead": "pierre",
        "data-pierre-pending-path": path,
        "data-pierre-pending-kind": entryKind,
        "aria-hidden": "true",
      },
      inlineIconSpec(entryKind === "directory" ? "folder-simple" : "file", { class: "size-3.5 shrink-0 opacity-85" }),
    ]
  }
  const slot =
    lead.type === "avatar"
      ? ["span", { class: `${chipLead.slot} ${chipLead.avatar}`, "aria-hidden": "true" }, lead.text]
      : lead.type === "thumb"
        ? ["img", { class: `${chipLead.slot} ${chipLead.thumb}`, src: lead.src, alt: "", draggable: "false" }]
        : lead.type === "slash"
          ? ["span", { class: "inline-flex flex-none items-center text-secondary", "aria-hidden": "true" }, "/"]
          : lead.type === "favicon"
            ? [
                "span",
                { class: `${chipLead.slot} ${chipLead.favicon}`, "aria-hidden": "true" },
                inlineIconSpec("globe", { "data-fav-glyph": "" }),
                ["img", { src: iconUrl(lead.host), alt: "", draggable: "false", decoding: "async" }],
              ]
            : lead.type === "pierre"
              ? pierreSlot(lead.path, kind === "folder" ? "directory" : "file")
              : lead.type === "icon" || lead.type === "mark"
                ? [
                    "span",
                    { class: chipLead.slot, "data-lead": lead.type, "aria-hidden": "true" },
                    inlineIconSpec(lead.icon),
                  ]
                : null
  const tip = tipOf(view)
  const size = fileSizeLabel(view)
  const displayLabel = label || view.label
  const chipPillClass = cn(
    "rounded-md border border-hairline bg-fill-secondary px-1.5 align-baseline [--context-chip-ink:var(--cds-text-primary)]",
    kind === "skill" ? "gap-0" : "gap-1",
    contextChipStateClass,
    chipLead.selected,
  )
  const attrs: Record<string, string> = {
    class: contextChipClass(chipKind({ kind, label: displayLabel }), chipPillClass),
    "data-slot": "context-chip",
    ...(view.gone ? { "data-state": "unresolved" } : {}),
    "data-mention": "",
    "data-k": view.look,
    "data-kind": kind,
    "data-value": value,
    ...(kind === "file" ? { "data-label": displayLabel } : {}),
    contenteditable: "false",
    ...(tip ? { title: tip } : {}),
    ...(view.gone ? { "data-gone": "" } : {}),
  }
  // t3code's composer file chips (composerContextPresentation.tsx over ImageChipButton and FileChip):
  // middle-truncated name, size, and a suffix slot the composer fills with the upload's percentage.
  const text =
    kind === "file"
      ? [
          "span",
          { class: `${contextChipLabelClass} ${FILE_CHIP_LABEL_CLASS}`, "data-slot": "context-chip-label" },
          ["span", { class: FILE_CHIP_NAME_CLASS }, middleTruncateAttachmentName(displayLabel)],
          ...(size ? [["span", { class: FILE_CHIP_SIZE_CLASS }, size]] : []),
          ["span", { class: "text-3xs text-current empty:hidden", "data-slot": "context-chip-suffix" }],
        ]
      : ["span", { class: contextChipLabelClass, "data-slot": "context-chip-label" }, displayLabel]
  return ["span", attrs, ...(slot ? [slot] : []), text]
}

/** Upgrades any inline Pierre chips that rendered before the Pierre icons chunk finished loading. */
export function upgradePendingPierreChips(root: HTMLElement | null | undefined): void {
  if (!root) return
  const mod = pierreIcons()
  if (!mod) return
  for (const el of root.querySelectorAll<HTMLElement>("[data-pierre-pending-path]")) {
    const path = el.dataset.pierrePendingPath
    const entryKind = (el.dataset.pierrePendingKind as "file" | "directory" | undefined) ?? "file"
    if (!path) continue
    const resolved = mod.resolvePierreIconForEntry(path, entryKind)
    delete el.dataset.pierrePendingPath
    delete el.dataset.pierrePendingKind
    if (!resolved) continue
    const colors = mod.ICON_COLORS[resolved.token ?? "default"] ?? mod.ICON_COLORS.default!
    const svg = document.createElementNS(SVG_NS, "svg")
    svg.setAttribute("viewBox", "0 0 16 16")
    svg.setAttribute("data-pierre-icon", resolved.name)
    if (resolved.token) svg.setAttribute("data-icon-token", resolved.token)
    svg.setAttribute("class", "size-3.5 shrink-0")
    svg.setAttribute("style", `color: ${colors}`)
    const use = document.createElementNS(SVG_NS, "use")
    use.setAttribute("href", `#${resolved.name}`)
    svg.appendChild(use)
    el.replaceChildren(svg)
  }
}

/** Lists for the composer's menu, grouped as the prototype: @ helpers, people, files, apps; # channels, tasks; / skills. */
export const GROUP_NAMES: Record<string, string> = {
  helper: "Helpers",
  person: "People",
  file: "Files",
  folder: "Folders",
  app: "Apps",
  channel: "Chats",
  task: "Tasks",
  skill: "Skills",
}

function MentionLeadIcon({ icon }: { readonly icon: MentionIconKey }) {
  switch (icon) {
    case "hash":
      return <AppIcon icon={HashtagIcon} className="size-[1em] shrink-0" />
    case "check-circle":
      return <AppIcon icon={CheckmarkCircle02Icon} className="size-[1em] shrink-0" />
    case "folder-simple":
      return <AppIcon icon={Folder01Icon} className="size-[1em] shrink-0" />
    case "clock":
      return <AppIcon icon={Clock01Icon} className="size-[1em] shrink-0" />
    case "globe":
      return <AppIcon icon={Globe02Icon} className="size-[1em] shrink-0" />
    case "github-logo":
      return <AppBrandIcon app="github" />
    case "notion-logo":
      return <AppBrandIcon app="notion" />
    case "google-drive-logo":
      return <AppBrandIcon app="drive" />
    default:
      return <AppIcon icon={Plug01Icon} className="size-[1em] shrink-0" />
  }
}

function LeadSlot({ lead }: { readonly lead: Lead }) {
  const [faviconFailed, setFaviconFailed] = useState(false)
  switch (lead.type) {
    case "avatar":
      return (
        <span className={cn(chipLead.slot, chipLead.avatar)} aria-hidden="true">
          {lead.text}
        </span>
      )
    case "thumb":
      return (
        <img
          className={cn(chipLead.slot, chipLead.thumb)}
          src={lead.src}
          alt=""
          draggable={false}
          decoding="async"
        />
      )
    case "slash":
      return (
        <span className="inline-flex flex-none items-center text-secondary" aria-hidden="true">
          /
        </span>
      )
    case "favicon":
      return (
        <span className={cn(chipLead.slot, chipLead.favicon)} aria-hidden="true">
          <AppIcon icon={Globe02Icon} className="pointer-events-none block size-[1em] shrink-0" data-fav-glyph="" />
          {!faviconFailed && lead.host ? (
            <img
              src={iconUrl(lead.host)}
              alt=""
              decoding="async"
              draggable={false}
              onLoad={(event) => {
                event.currentTarget.parentElement
                  ?.querySelector<SVGElement>("[data-fav-glyph]")
                  ?.style.setProperty("opacity", "0")
              }}
              onError={() => setFaviconFailed(true)}
            />
          ) : null}
        </span>
      )
    case "pierre":
      return (
        <span className={chipLead.slot} data-lead="pierre" aria-hidden="true">
          <PierreEntryIcon pathValue={lead.path} className="size-[1em]" />
        </span>
      )
    case "icon":
    case "mark":
      return (
        <span className={chipLead.slot} data-lead={lead.type} aria-hidden="true">
          <MentionLeadIcon icon={lead.icon} />
        </span>
      )
    case "none":
      return null
  }
}

type MentionSlotComponent = ComponentType<{
  readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
  readonly slot: TockSlotEntryDescriptor["slot"]
  readonly props: Readonly<Record<string, unknown>>
  readonly defaultContent?: ReactNode
}>

function selectMentionLeadRenderer(
  entries: readonly TockSlotEntryDescriptor[],
  kind: string,
  crashed: ReadonlyMap<string, string>,
): TockSlotEntryDescriptor | undefined {
  const target = kind.toLowerCase()
  let wildcard: TockSlotEntryDescriptor | undefined
  for (const entry of entries) {
    if (crashed.has(entry.packageId)) continue
    if (!entry.component || !entry.sdk) continue
    if (entry.config.mode === "suggestions") continue
    const single = entry.config.kind
    const list = entry.config.kinds
    const hasSingle = typeof single === "string" && single.trim().length > 0
    const hasList = Array.isArray(list)
    if (!hasSingle && !hasList) {
      wildcard ??= entry
      continue
    }
    if (hasSingle) {
      const normalized = single.trim().toLowerCase()
      if (normalized === target) return entry
      if (normalized === "*") wildcard ??= entry
    }
    if (hasList) {
      for (const item of list) {
        if (typeof item !== "string") continue
        const normalized = item.trim().toLowerCase()
        if (normalized === target) return entry
        if (normalized === "*") wildcard ??= entry
      }
    }
  }
  return wildcard
}

function PackageMentionLead({
  entries,
  view,
  defaultLead,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly view: View
  readonly defaultLead: ReactNode
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const matched = selectMentionLeadRenderer(entries, view.kind, crashed)
  if (!matched || !matched.component || !matched.sdk) return defaultLead
  const ComponentFn = matched.component as MentionSlotComponent
  const key = `${matched.packageId}@${matched.version}:${matched.exportName}`
  return (
    <PackageErrorBoundary
      packageId={matched.packageId}
      slot="composer.mention"
      resetKey={key}
      fallback={defaultLead}
    >
      {createElement(ComponentFn, {
        sdk: matched.sdk,
        slot: "composer.mention",
        props: { view, kind: view.kind, value: view.value, label: view.label },
        defaultContent: defaultLead,
      })}
    </PackageErrorBoundary>
  )
}

export function PackageMentionSuggestions({
  query,
  close,
  onInsert,
}: {
  readonly query: string
  readonly close: () => void
  readonly onInsert: (text: string) => void
}): ReactNode {
  const entries = useAdditiveSlotEntries("composer.mention")
  if (entries.length === 0) return null
  return (
    <PackageMentionSuggestionsInner
      entries={entries}
      query={query}
      close={close}
      onInsert={onInsert}
    />
  )
}

function PackageMentionSuggestionsInner({
  entries,
  query,
  close,
  onInsert,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly query: string
  readonly close: () => void
  readonly onInsert: (text: string) => void
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const normalizedQuery = query.trim().toLowerCase()
  const active = entries.filter((entry) => {
    if (crashed.has(entry.packageId)) return false
    if (!entry.component || !entry.sdk) return false
    if (entry.config.mode === "lead") return false
    if (normalizedQuery) {
      const mentionName = typeof entry.config.mention === "string" ? entry.config.mention : undefined
      const title = entry.title
      if (mentionName && !mentionName.toLowerCase().includes(normalizedQuery) && !(title && title.toLowerCase().includes(normalizedQuery))) {
        return false
      }
    }
    return true
  })
  if (active.length === 0) return null
  return (
    <div role="group" aria-label="Package mentions">
      <div className="mt-1 px-2 py-1 text-footnote font-medium text-muted">Packages</div>
      {active.map((entry) => {
        const ComponentFn = entry.component as MentionSlotComponent
        const key = `${entry.packageId}@${entry.version}:${entry.exportName}`
        return (
          <Fragment key={key}>
            <PackageErrorBoundary
              packageId={entry.packageId}
              slot="composer.mention"
              resetKey={key}
              fallback={null}
            >
              {createElement(ComponentFn, {
                sdk: entry.sdk!,
                slot: "composer.mention",
                props: { query, char: "@", close, insert: onInsert },
              })}
            </PackageErrorBoundary>
          </Fragment>
        )
      })}
    </div>
  )
}

export function LeadOnly({ view }: { readonly view: View }) {
  const mentionEntries = useAdditiveSlotEntries("composer.mention")
  const defaultLead = (
    <span className={contextChipClass(chipKind(view), "text-secondary")} data-k={view.look}>
      <LeadSlot lead={view.lead} />
    </span>
  )
  if (mentionEntries.length === 0) return defaultLead
  return <PackageMentionLead entries={mentionEntries} view={view} defaultLead={defaultLead} />
}
