import { ArrowLeft01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons"
import { h } from "preact"
import { useRef } from "preact/hooks"
import {
  boolAttr,
  ce,
  mergeClass,
  pickDomProps,
  readEventBool,
  readEventDetail,
  renderTriggerChild,
  toStringList,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type UIElement,
} from "./_shared.js"
import { Icon } from "./icon.js"

// ── Accordion ─────────────────────────────────────────────────────────────────

export interface AccordionProps extends BaseProps {
  readonly type?: "single" | "multiple"
  readonly multiple?: boolean
  readonly collapsible?: boolean
  readonly value?: string | readonly string[]
  readonly defaultValue?: string | readonly string[]
  readonly disabled?: boolean
  readonly onValueChange?: (value: readonly string[]) => void
}

const OMIT_ACCORDION = new Set([
  "type",
  "multiple",
  "collapsible",
  "value",
  "defaultValue",
  "disabled",
  "onValueChange",
])

function normalizeStringArray(v: string | readonly string[] | undefined): readonly string[] | undefined {
  return toStringList(v)
}

export function Accordion(props: AccordionProps): UIElement {
  const { type, multiple, collapsible = true, value, defaultValue, disabled, onValueChange } = props
  const isMultiple = multiple ?? type === "multiple"
  const ref = useRef<HTMLElement | null>(null)
  const normalizedValue = normalizeStringArray(value)
  useSyncElementProp(ref, "value", normalizedValue)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          onValueChange(Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ACCORDION)
  const normalizedDefault = normalizeStringArray(defaultValue)

  return ce(
    "ui-accordion",
    {
      ref,
      multiple: boolAttr(isMultiple),
      collapsible: collapsible ? "" : "false",
      disabled: boolAttr(disabled),
      "default-value": normalizedDefault?.join(","),
      "data-slot": "accordion",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface AccordionItemProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_ACCORDION_ITEM = new Set(["value", "disabled"])

export function AccordionItem(props: AccordionItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ACCORDION_ITEM)
  return ce(
    "ui-accordion-item",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "accordion-item",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AccordionTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-accordion-header",
    { "data-slot": "accordion-header" },
    ce(
      "ui-accordion-trigger",
      null,
      h(
        "button",
        {
          type: "button",
          "data-slot": "accordion-trigger",
          ...domProps,
          class: mergeClass(props),
        },
        props.children,
      ),
    ),
  )
}

export function AccordionContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-accordion-panel",
    {
      "data-slot": "accordion-panel",
      ...domProps,
      class: mergeClass(props),
    },
    h("div", null, props.children),
  )
}

// ── Collapsible ───────────────────────────────────────────────────────────────

export interface CollapsibleProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly disabled?: boolean
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_COLLAPSIBLE = new Set(["open", "defaultOpen", "disabled", "onOpenChange"])

export function Collapsible(props: CollapsibleProps): UIElement {
  const { open, defaultOpen, disabled, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COLLAPSIBLE)

  return ce(
    "ui-collapsible",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      disabled: boolAttr(disabled),
      "data-slot": "collapsible",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function CollapsibleTrigger(props: BaseProps & { readonly asChild?: boolean }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["asChild"]))
  return ce(
    "ui-collapsible-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "collapsible-trigger",
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export function CollapsibleContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-collapsible-panel",
    {
      "data-slot": "collapsible-panel",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── Tabs ──────────────────────────────────────────────────────────────────────

export interface TabsProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly orientation?: "horizontal" | "vertical"
  readonly onValueChange?: (value: string) => void
}

const OMIT_TABS = new Set(["value", "defaultValue", "orientation", "onValueChange"])

export function Tabs(props: TabsProps): UIElement {
  const { value, defaultValue, orientation = "horizontal", onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") {
            onValueChange(detail["value"])
          }
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABS)

  return ce(
    "ui-tabs",
    {
      ref,
      value,
      "default-value": defaultValue,
      orientation,
      "data-slot": "tabs",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface TabsListProps extends BaseProps {
  readonly indicator?: boolean
}

const OMIT_TABS_LIST = new Set(["indicator"])

export function TabsList(props: TabsListProps): UIElement {
  const showIndicator = props.indicator ?? true
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABS_LIST)
  return ce(
    "ui-tabs-list",
    {
      "data-slot": "tabs-list",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
    showIndicator ? ce("ui-tabs-indicator", { "data-slot": "tabs-indicator" }) : null,
  )
}

export interface TabsTriggerProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_TABS_TRIGGER = new Set(["value", "disabled"])

export function TabsTrigger(props: TabsTriggerProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABS_TRIGGER)
  return ce(
    "ui-tabs-tab",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
    },
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(props.disabled),
        "data-slot": "tabs-tab",
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export interface TabsContentProps extends BaseProps {
  readonly value: string
}

const OMIT_TABS_CONTENT = new Set(["value"])

export function TabsContent(props: TabsContentProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABS_CONTENT)
  return ce(
    "ui-tabs-panel",
    {
      value: props.value,
      "data-slot": "tabs-panel",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── Carousel ──────────────────────────────────────────────────────────────────

export interface CarouselProps extends BaseProps {
  readonly orientation?: "horizontal" | "vertical"
  readonly loop?: boolean
  readonly autoplay?: boolean
}

const OMIT_CAROUSEL = new Set(["orientation", "loop", "autoplay"])

export function Carousel(props: CarouselProps): UIElement {
  const orientation = props.orientation ?? "horizontal"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CAROUSEL)
  return ce(
    "ui-carousel",
    {
      orientation,
      loop: boolAttr(props.loop),
      "default-playing": boolAttr(props.autoplay),
      "data-slot": "carousel",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function CarouselContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-carousel-viewport",
    { "data-slot": "carousel-viewport" },
    ce(
      "ui-carousel-content",
      {
        "data-slot": "carousel-content",
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export function CarouselItem(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-carousel-item",
    {
      "data-slot": "carousel-item",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function CarouselPrevious(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-carousel-previous",
    null,
    h(
      "button",
      {
        type: "button",
        "aria-label": props["aria-label"] ?? "Previous slide",
        "data-slot": "carousel-previous",
        ...domProps,
        class: mergeClass(props),
      },
      props.children ?? h(Icon, { icon: ArrowLeft01Icon, size: 16 }),
    ),
  )
}

export function CarouselNext(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-carousel-next",
    null,
    h(
      "button",
      {
        type: "button",
        "aria-label": props["aria-label"] ?? "Next slide",
        "data-slot": "carousel-next",
        ...domProps,
        class: mergeClass(props),
      },
      props.children ?? h(Icon, { icon: ArrowRight01Icon, size: 16 }),
    ),
  )
}

export interface CarouselIndicatorsProps extends BaseProps {
  readonly count?: number
}

const OMIT_CAROUSEL_IND = new Set(["count"])

export function CarouselIndicators(props: CarouselIndicatorsProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CAROUSEL_IND)
  const items =
    props.count !== undefined
      ? Array.from({ length: props.count }, (_, idx) =>
          ce(
            "ui-carousel-indicator",
            {
              key: idx,
              page: String(idx),
              "data-slot": "carousel-indicator",
            },
            h("button", { type: "button", "aria-label": `Go to slide ${idx + 1}` }),
          ),
        )
      : props.children

  return ce(
    "ui-carousel-indicator-group",
    {
      "data-slot": "carousel-indicator-group",
      ...domProps,
      class: mergeClass(props),
    },
    items,
  )
}
