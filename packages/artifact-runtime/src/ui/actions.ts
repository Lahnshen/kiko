import { h } from "preact"
import { useRef } from "preact/hooks"
import {
  boolAttr,
  ce,
  dataAttr,
  mergeClass,
  pickDomProps,
  readEventDetail,
  toStringList,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type UIElement,
} from "./_shared.js"

export type ButtonVariant =
  | "default"
  | "solid"
  | "secondary"
  | "ghost"
  | "outline"
  | "destructive"
  | "link"

export type ButtonSize = "xs" | "sm" | "default" | "lg" | "icon" | "icon-sm"

export interface ButtonProps extends BaseProps {
  readonly variant?: ButtonVariant
  readonly size?: ButtonSize
  readonly type?: "button" | "submit" | "reset"
  readonly disabled?: boolean
  readonly pending?: boolean
  readonly name?: string
  readonly value?: string
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_BUTTON = new Set(["variant", "size", "type", "disabled", "pending", "name", "value", "onClick"])

export function Button(props: ButtonProps): UIElement {
  const {
    variant = "default",
    size = "default",
    type = "button",
    disabled,
    pending,
    name,
    value,
    onClick,
  } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_BUTTON)
  const isDisabled = Boolean(disabled || pending)

  return ce(
    "ui-button",
    {
      disabled: boolAttr(isDisabled),
    },
    h(
      "button",
      {
        type,
        name,
        value,
        disabled: isDisabled,
        "data-slot": "button",
        "data-variant": variant,
        "data-size": size,
        "data-disabled": dataAttr(disabled),
        "data-pending": dataAttr(pending),
        "aria-busy": pending ? "true" : props["aria-busy"],
        "aria-disabled": isDisabled ? "true" : props["aria-disabled"],
        onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}
;(Button as { displayName?: string }).displayName = "Button"

export interface ButtonGroupProps extends BaseProps {
  readonly orientation?: "horizontal" | "vertical"
}

const OMIT_BUTTON_GROUP = new Set(["orientation"])

export function ButtonGroup(props: ButtonGroupProps): UIElement {
  const orientation = props.orientation ?? "horizontal"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_BUTTON_GROUP)
  return h(
    "div",
    {
      role: props.role ?? "group",
      "data-slot": "button-group",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function ButtonGroupText(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "span",
    {
      "data-slot": "button-group-text",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ButtonGroupSeparatorProps extends BaseProps {
  readonly orientation?: "horizontal" | "vertical"
}

export function ButtonGroupSeparator(props: ButtonGroupSeparatorProps): UIElement {
  const orientation = props.orientation ?? "vertical"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_BUTTON_GROUP)
  return h("span", {
    role: "separator",
    "aria-orientation": orientation,
    "data-slot": "button-group-separator",
    "data-orientation": orientation,
    ...domProps,
    class: mergeClass(props),
  })
}

export interface ToggleProps extends BaseProps {
  readonly pressed?: boolean
  readonly defaultPressed?: boolean
  readonly disabled?: boolean
  readonly value?: string
  readonly size?: "sm" | "default" | "lg"
  readonly variant?: "default" | "outline"
  readonly onPressedChange?: (pressed: boolean) => void
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_TOGGLE = new Set([
  "pressed",
  "defaultPressed",
  "disabled",
  "value",
  "size",
  "variant",
  "onPressedChange",
  "onClick",
])

export function Toggle(props: ToggleProps): UIElement {
  const { pressed, defaultPressed, disabled, value, size = "default", variant = "default", onPressedChange, onClick } =
    props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "pressed", pressed)
  useElementEvents(ref, {
    pressedchange: onPressedChange
      ? (e) => {
          const detail = readEventDetail(e)
          const next = typeof detail["pressed"] === "boolean" ? detail["pressed"] : Boolean(detail["value"])
          onPressedChange(next)
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOGGLE)

  return ce(
    "ui-toggle",
    {
      ref,
      value,
      pressed: boolAttr(pressed),
      "default-pressed": boolAttr(defaultPressed),
      disabled: boolAttr(disabled),
    },
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(disabled),
        "data-slot": "toggle",
        "data-size": size,
        "data-variant": variant,
        ...(pressed !== undefined ? { "data-pressed": dataAttr(pressed) } : {}),
        "data-disabled": dataAttr(disabled),
        onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export interface ToggleGroupProps extends BaseProps {
  readonly type?: "single" | "multiple"
  readonly multiple?: boolean
  readonly value?: string | readonly string[]
  readonly defaultValue?: string | readonly string[]
  readonly disabled?: boolean
  readonly orientation?: "horizontal" | "vertical"
  readonly onValueChange?: (value: readonly string[]) => void
}

const OMIT_TOGGLE_GROUP = new Set([
  "type",
  "multiple",
  "value",
  "defaultValue",
  "disabled",
  "orientation",
  "onValueChange",
])

function toValueList(v: string | readonly string[] | undefined): readonly string[] | undefined {
  return toStringList(v)
}

export function ToggleGroup(props: ToggleGroupProps): UIElement {
  const { type, multiple, value, defaultValue, disabled, orientation = "horizontal", onValueChange } = props
  const isMultiple = multiple ?? type === "multiple"
  const ref = useRef<HTMLElement | null>(null)
  const valueList = toValueList(value)
  useSyncElementProp(ref, "value", valueList)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const next = detail["value"]
          if (Array.isArray(next)) {
            onValueChange(next.map(String))
          } else if (typeof next === "string") {
            onValueChange([next])
          } else {
            onValueChange([])
          }
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOGGLE_GROUP)
  const defaultList = toValueList(defaultValue)

  return ce(
    "ui-toggle-group",
    {
      ref,
      multiple: boolAttr(isMultiple),
      disabled: boolAttr(disabled),
      orientation,
      "default-value": defaultList?.join(","),
      "data-slot": "toggle-group",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ToggleGroupItemProps extends ToggleProps {
  readonly value: string
}

export function ToggleGroupItem(props: ToggleGroupItemProps): UIElement {
  return Toggle(props)
}
