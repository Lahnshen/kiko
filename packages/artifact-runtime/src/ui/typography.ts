import { h } from "preact"
import { ce, mergeClass, pickDomProps, type BaseProps, type UIElement } from "./_shared.js"

const OMIT_HEADING = new Set(["level"])
const OMIT_TEXT = new Set(["as", "size", "tone", "tabular"])
const OMIT_LIST = new Set(["ordered"])
const OMIT_SEPARATOR = new Set(["orientation", "decorative"])

export type HeadingLevel = 1 | 2 | 3 | 4

export interface HeadingProps extends BaseProps {
  readonly level?: HeadingLevel
}

export function Heading(props: HeadingProps): UIElement {
  const level = props.level ?? 2
  const tag = `h${level}` as "h1" | "h2" | "h3" | "h4"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_HEADING)
  return h(
    tag,
    {
      "data-slot": "heading",
      "data-level": String(level),
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export type TextSize = "xs" | "sm" | "md" | "lg"
export type TextTone = "primary" | "secondary" | "muted" | "accent" | "success" | "warning" | "danger" | "info"

export interface TextProps extends BaseProps {
  readonly as?: "p" | "span" | "div"
  readonly size?: TextSize
  readonly tone?: TextTone
  readonly tabular?: boolean
}

export function Text(props: TextProps): UIElement {
  const tag = props.as ?? "p"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TEXT)
  return h(
    tag,
    {
      "data-slot": "text",
      "data-size": props.size,
      "data-tone": props.tone,
      ...domProps,
      class: mergeClass(props, props.tabular && "yk-num"),
    },
    props.children,
  )
}

export function Lead(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "p",
    {
      "data-slot": "lead",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function Muted(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "span",
    {
      "data-slot": "muted",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function InlineCode(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "code",
    {
      "data-slot": "inline-code",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function Blockquote(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "blockquote",
    {
      "data-slot": "blockquote",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ListProps extends BaseProps {
  readonly ordered?: boolean
}

export function List(props: ListProps): UIElement {
  const tag = props.ordered ? "ol" : "ul"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_LIST)
  return h(
    tag,
    {
      "data-slot": "list",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function Kbd(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "kbd",
    {
      "data-slot": "kbd",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function KbdGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "span",
    {
      "data-slot": "kbd-group",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface SeparatorProps extends BaseProps {
  readonly orientation?: "horizontal" | "vertical"
  readonly decorative?: boolean
}

export function Separator(props: SeparatorProps): UIElement {
  const orientation = props.orientation ?? "horizontal"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SEPARATOR)
  return ce("ui-separator", {
    orientation,
    decorative: props.decorative ? "" : undefined,
    "data-slot": "separator",
    "data-orientation": orientation,
    role: props.decorative ? "none" : "separator",
    "aria-orientation": props.decorative ? undefined : orientation,
    ...domProps,
    class: mergeClass(props),
  })
}
