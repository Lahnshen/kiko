import { ArrowDown01Icon, Calendar03Icon, Search01Icon } from "@hugeicons/core-free-icons"
import { h } from "preact"
import { useRef } from "preact/hooks"
import {
  boolAttr,
  ce,
  mergeClass,
  pickDomProps,
  readEventBool,
  readEventDetail,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type UIElement,
} from "./_shared.js"
import { Icon } from "./icon.js"

// ── Select (ui-select) ────────────────────────────────────────────────────────

export interface SelectProps extends BaseProps {
  readonly value?: string | readonly string[]
  readonly defaultValue?: string | readonly string[]
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly multiple?: boolean
  readonly disabled?: boolean
  readonly name?: string
  readonly onValueChange?: (value: string | readonly string[]) => void
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_SELECT = new Set([
  "value",
  "defaultValue",
  "open",
  "defaultOpen",
  "multiple",
  "disabled",
  "name",
  "onValueChange",
  "onOpenChange",
])

export function Select(props: SelectProps): UIElement {
  const { value, defaultValue, open, defaultOpen, multiple, disabled, name, onValueChange, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          if (typeof raw === "string") onValueChange(raw)
          else if (Array.isArray(raw)) onValueChange(raw.map(String))
        }
      : undefined,
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SELECT)

  return ce(
    "ui-select",
    {
      ref,
      name,
      value: Array.isArray(value) ? undefined : value,
      "default-value": Array.isArray(defaultValue) ? defaultValue.join(",") : defaultValue,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      multiple: boolAttr(multiple),
      disabled: boolAttr(disabled),
      "data-slot": "select",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function SelectTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-select-trigger",
    null,
    h(
      "button",
      {
        type: "button",
        "data-slot": "select-trigger",
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
      h(Icon, { icon: ArrowDown01Icon, size: 14, "data-slot": "select-trigger-icon" }),
    ),
  )
}

export interface SelectValueProps extends BaseProps {
  readonly placeholder?: string
}

const OMIT_SELECT_VALUE = new Set(["placeholder"])

export function SelectValue(props: SelectValueProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SELECT_VALUE)
  return ce(
    "ui-select-value",
    {
      placeholder: props.placeholder,
      "data-slot": "select-value",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function SelectContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-select-content",
    {
      "data-slot": "select-content",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-select-list", { "data-slot": "select-list" }, props.children),
  )
}

export function SelectGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-select-group", { "data-slot": "select-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function SelectLabel(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-select-group-label", { "data-slot": "select-group-label", ...domProps, class: mergeClass(props) }, props.children)
}

export interface SelectItemProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_SELECT_ITEM = new Set(["value", "disabled"])

export function SelectItem(props: SelectItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SELECT_ITEM)
  return ce(
    "ui-select-item",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "select-item",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-select-item-text", { "data-slot": "select-item-text" }, props.children),
    ce("ui-select-item-indicator", { "data-slot": "select-item-indicator" }),
  )
}

export function SelectSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-select-separator", { "data-slot": "select-separator", ...domProps, class: mergeClass(props) })
}

// ── Combobox (ui-combobox) ────────────────────────────────────────────────────

export interface ComboboxProps extends BaseProps {
  readonly value?: string | readonly string[]
  readonly defaultValue?: string | readonly string[]
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly multiple?: boolean
  readonly disabled?: boolean
  readonly name?: string
  readonly onValueChange?: (value: string | readonly string[]) => void
  readonly onInputValueChange?: (value: string) => void
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_COMBOBOX = new Set([
  "value",
  "defaultValue",
  "open",
  "defaultOpen",
  "multiple",
  "disabled",
  "name",
  "onValueChange",
  "onInputValueChange",
  "onOpenChange",
])

export function Combobox(props: ComboboxProps): UIElement {
  const {
    value,
    defaultValue,
    open,
    defaultOpen,
    multiple,
    disabled,
    name,
    onValueChange,
    onInputValueChange,
    onOpenChange,
  } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          if (typeof raw === "string") onValueChange(raw)
          else if (Array.isArray(raw)) onValueChange(raw.map(String))
        }
      : undefined,
    querychange: onInputValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["query"] ?? detail["value"]
          if (typeof raw === "string") onInputValueChange(raw)
        }
      : undefined,
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COMBOBOX)

  return ce(
    "ui-combobox",
    {
      ref,
      name,
      value: Array.isArray(value) ? undefined : value,
      "default-value": Array.isArray(defaultValue) ? defaultValue.join(",") : defaultValue,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      multiple: boolAttr(multiple),
      disabled: boolAttr(disabled),
      "data-slot": "combobox",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ComboboxInputProps extends BaseProps {
  readonly placeholder?: string
  readonly value?: string
  readonly disabled?: boolean
}

const OMIT_COMBOBOX_INPUT = new Set(["placeholder", "value", "disabled"])

export function ComboboxInput(props: ComboboxInputProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COMBOBOX_INPUT)
  return ce(
    "ui-combobox-input",
    null,
    h("input", {
      type: "text",
      placeholder: props.placeholder,
      value: props.value,
      disabled: Boolean(props.disabled),
      "data-slot": "combobox-input",
      ...domProps,
      class: mergeClass(props),
    }),
  )
}

export function ComboboxTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-combobox-trigger",
    null,
    h(
      "button",
      {
        type: "button",
        "aria-label": props["aria-label"] ?? "Toggle options",
        "data-slot": "combobox-trigger",
        ...domProps,
        class: mergeClass(props),
      },
      props.children ?? h(Icon, { icon: ArrowDown01Icon, size: 14 }),
    ),
  )
}

export function ComboboxContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-content", { "data-slot": "combobox-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function ComboboxList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-list", { "data-slot": "combobox-list", ...domProps, class: mergeClass(props) }, props.children)
}

export interface ComboboxItemProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_COMBOBOX_ITEM = new Set(["value", "disabled"])

export function ComboboxItem(props: ComboboxItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COMBOBOX_ITEM)
  return ce(
    "ui-combobox-item",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "combobox-item",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-combobox-item-text", { "data-slot": "combobox-item-text" }, props.children),
    ce("ui-combobox-item-indicator", { "data-slot": "combobox-item-indicator" }),
  )
}

export function ComboboxEmpty(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-empty", { "data-slot": "combobox-empty", ...domProps, class: mergeClass(props) }, props.children)
}

export function ComboboxGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-group", { "data-slot": "combobox-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function ComboboxLabel(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-group-label", { "data-slot": "combobox-group-label", ...domProps, class: mergeClass(props) }, props.children)
}

export function ComboboxSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-separator", { "data-slot": "combobox-separator", ...domProps, class: mergeClass(props) })
}

export function ComboboxChips(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-combobox-chips", { "data-slot": "combobox-chips", ...domProps, class: mergeClass(props) }, props.children)
}

export interface ComboboxChipProps extends BaseProps {
  readonly value?: string
}

const OMIT_COMBOBOX_CHIP = new Set(["value"])

export function ComboboxChip(props: ComboboxChipProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COMBOBOX_CHIP)
  return ce(
    "ui-combobox-chip",
    { value: props.value, "data-slot": "combobox-chip", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

// ── Command (ui-command) ──────────────────────────────────────────────────────

export interface CommandProps extends BaseProps {
  readonly loop?: boolean
  readonly onSelect?: (value: string) => void
}

const OMIT_COMMAND = new Set(["loop", "onSelect"])

export function Command(props: CommandProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  useElementEvents(ref, {
    action: props.onSelect
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") props.onSelect!(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COMMAND)

  return ce(
    "ui-command",
    {
      ref,
      loop: props.loop === false ? "false" : "",
      "data-slot": "command",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface CommandDialogProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly title?: string
  readonly onOpenChange?: (open: boolean) => void
  readonly onSelect?: (value: string) => void
}

const OMIT_CMD_DIALOG = new Set(["open", "defaultOpen", "title", "onOpenChange", "onSelect"])

export function CommandDialog(props: CommandDialogProps): UIElement {
  const { open, defaultOpen, title = "Command Palette", onOpenChange, onSelect } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CMD_DIALOG)

  return ce(
    "ui-dialog",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      "data-slot": "command-dialog",
    },
    ce("ui-dialog-backdrop", { "data-slot": "dialog-backdrop" }),
    ce(
      "ui-dialog-content",
      {
        "aria-label": title,
        "data-slot": "dialog-content",
        "data-command-dialog": "",
        ...domProps,
        class: mergeClass(props),
      },
      h(Command, { onSelect }, props.children),
    ),
  )
}

export interface CommandInputProps extends BaseProps {
  readonly placeholder?: string
  readonly value?: string
  readonly onValueChange?: (value: string) => void
}

const OMIT_CMD_INPUT = new Set(["placeholder", "value", "onValueChange"])

export function CommandInput(props: CommandInputProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CMD_INPUT)
  return h(
    "div",
    { "data-slot": "command-input-wrapper" },
    h(Icon, { icon: Search01Icon, size: 15, "data-slot": "command-input-icon" }),
    ce(
      "ui-command-input",
      null,
      h("input", {
        type: "text",
        placeholder: props.placeholder ?? "Type a command or search...",
        value: props.value,
        "data-slot": "command-input",
        onInput: props.onValueChange
          ? (e: Event) => {
              const target = e.currentTarget as HTMLInputElement | null
              if (target) props.onValueChange!(target.value)
            }
          : undefined,
        ...domProps,
        class: mergeClass(props),
      }),
    ),
  )
}

export function CommandList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-command-list", { "data-slot": "command-list", ...domProps, class: mergeClass(props) }, props.children)
}

export function CommandEmpty(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-command-empty", { "data-slot": "command-empty", ...domProps, class: mergeClass(props) }, props.children)
}

export interface CommandGroupProps extends BaseProps {
  readonly heading?: string
}

const OMIT_CMD_GROUP = new Set(["heading"])

export function CommandGroup(props: CommandGroupProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CMD_GROUP)
  return ce(
    "ui-command-group",
    { "data-slot": "command-group", ...domProps, class: mergeClass(props) },
    props.heading ? ce("ui-command-group-label", { "data-slot": "command-group-label" }, props.heading) : null,
    props.children,
  )
}

export interface CommandItemProps extends BaseProps {
  readonly value?: string
  readonly disabled?: boolean
  readonly onSelect?: (value: string) => void
}

const OMIT_CMD_ITEM = new Set(["value", "disabled", "onSelect"])

export function CommandItem(props: CommandItemProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  useElementEvents(ref, {
    select: props.onSelect
      ? (e) => {
          const detail = readEventDetail(e)
          props.onSelect!(typeof detail["value"] === "string" ? detail["value"] : (props.value ?? ""))
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CMD_ITEM)

  return ce(
    "ui-command-item",
    {
      ref,
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "command-item",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function CommandShortcut(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-command-shortcut", { "data-slot": "command-shortcut", ...domProps, class: mergeClass(props) }, props.children)
}

export function CommandSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-command-separator", { "data-slot": "command-separator", ...domProps, class: mergeClass(props) })
}

// ── Calendar (ui-calendar) ────────────────────────────────────────────────────

export interface CalendarProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly mode?: "single" | "range" | "multiple"
  readonly min?: string
  readonly max?: string
  readonly disabled?: boolean
  readonly onValueChange?: (value: unknown) => void
}

const OMIT_CALENDAR = new Set(["value", "defaultValue", "mode", "min", "max", "disabled", "onValueChange"])

export function Calendar(props: CalendarProps): UIElement {
  const { value, defaultValue, mode, min, max, disabled, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          onValueChange(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CALENDAR)

  return ce(
    "ui-calendar",
    {
      ref,
      value,
      "default-value": defaultValue,
      mode,
      min,
      max,
      disabled: boolAttr(disabled),
      "data-slot": "calendar",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── DatePicker (ui-date-picker) ───────────────────────────────────────────────

export interface DatePickerProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly mode?: "single" | "range"
  readonly disabled?: boolean
  readonly onValueChange?: (value: unknown) => void
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_DATE_PICKER = new Set(["value", "defaultValue", "open", "defaultOpen", "mode", "disabled", "onValueChange", "onOpenChange"])

export function DatePicker(props: DatePickerProps): UIElement {
  const { value, defaultValue, open, defaultOpen, mode, disabled, onValueChange, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          onValueChange(detail["value"])
        }
      : undefined,
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DATE_PICKER)

  return ce(
    "ui-date-picker",
    {
      ref,
      value,
      "default-value": defaultValue,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      mode,
      disabled: boolAttr(disabled),
      "data-slot": "date-picker",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function DatePickerTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-date-picker-trigger",
    null,
    h(
      "button",
      {
        type: "button",
        "data-slot": "date-picker-trigger",
        ...domProps,
        class: mergeClass(props),
      },
      h(Icon, { icon: Calendar03Icon, size: 15 }),
      props.children,
    ),
  )
}

export function DatePickerContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-date-picker-content",
    { "data-slot": "date-picker-content", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export interface DatePickerPresetProps extends BaseProps {
  readonly value: string
}

const OMIT_DP_PRESET = new Set(["value"])

export function DatePickerPreset(props: DatePickerPresetProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DP_PRESET)
  return ce(
    "ui-date-picker-preset",
    { value: props.value },
    h(
      "button",
      {
        type: "button",
        "data-slot": "date-picker-preset",
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}
