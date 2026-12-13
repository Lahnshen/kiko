import { Add01Icon, MinusSignIcon, Upload01Icon, ViewIcon, ViewOffSlashIcon } from "@hugeicons/core-free-icons"
import { h } from "preact"
import { useMemo, useRef, useState } from "preact/hooks"
import {
  boolAttr,
  ce,
  dataAttr,
  mergeClass,
  pickDomProps,
  readEventDetail,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type UIElement,
} from "./_shared.js"
import { Icon } from "./icon.js"

// ── SegmentedControl ──────────────────────────────────────────────────────────

export interface SegmentedControlProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly disabled?: boolean
  readonly orientation?: "horizontal" | "vertical"
  readonly onValueChange?: (value: string) => void
}

const OMIT_SEG = new Set(["value", "defaultValue", "disabled", "orientation", "onValueChange"])

export function SegmentedControl(props: SegmentedControlProps): UIElement {
  const { value, defaultValue, disabled, orientation = "horizontal", onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") onValueChange(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SEG)

  return ce(
    "ui-segmented-control",
    {
      ref,
      value,
      "default-value": defaultValue,
      disabled: boolAttr(disabled),
      orientation,
      "data-slot": "segmented-control",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-segmented-control-indicator", { "data-slot": "segmented-control-indicator" }),
    props.children,
  )
}

export interface SegmentedControlItemProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_SEG_ITEM = new Set(["value", "disabled"])

export function SegmentedControlItem(props: SegmentedControlItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SEG_ITEM)
  return ce(
    "ui-segmented-control-item",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "segmented-control-item",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── NumberInput ───────────────────────────────────────────────────────────────

export interface NumberInputProps extends BaseProps {
  readonly value?: number
  readonly defaultValue?: number
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly placeholder?: string
  readonly name?: string
  readonly onValueChange?: (value: number | null) => void
}

const OMIT_NUM = new Set(["value", "defaultValue", "min", "max", "step", "disabled", "readOnly", "placeholder", "name", "onValueChange"])

export function NumberInput(props: NumberInputProps): UIElement {
  const { value, defaultValue, min, max, step = 1, disabled, readOnly, placeholder, name, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          onValueChange(typeof raw === "number" ? raw : raw === null ? null : Number(raw))
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_NUM)

  return ce(
    "ui-number-input",
    {
      ref,
      name,
      value: value !== undefined ? String(value) : undefined,
      "default-value": defaultValue !== undefined ? String(defaultValue) : undefined,
      min: min !== undefined ? String(min) : undefined,
      max: max !== undefined ? String(max) : undefined,
      step: String(step),
      disabled: boolAttr(disabled),
      "read-only": boolAttr(readOnly),
      "data-slot": "number-input",
      ...domProps,
      class: mergeClass(props),
    },
    ce(
      "ui-number-input-group",
      { "data-slot": "number-input-group" },
      ce(
        "ui-number-input-decrement",
        null,
        h(
          "button",
          { type: "button", "aria-label": "Decrement", "data-slot": "number-input-decrement" },
          h(Icon, { icon: MinusSignIcon, size: 14 }),
        ),
      ),
      ce(
        "ui-number-input-control",
        null,
        h("input", {
          type: "text",
          inputMode: "decimal",
          placeholder,
          disabled: Boolean(disabled),
          readOnly: Boolean(readOnly),
          "data-slot": "number-input-control",
        }),
      ),
      ce(
        "ui-number-input-increment",
        null,
        h(
          "button",
          { type: "button", "aria-label": "Increment", "data-slot": "number-input-increment" },
          h(Icon, { icon: Add01Icon, size: 14 }),
        ),
      ),
    ),
  )
}

// ── PasswordInput ─────────────────────────────────────────────────────────────

export interface PasswordInputProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly name?: string
  readonly autoComplete?: string
  readonly onValueChange?: (value: string) => void
}

const OMIT_PWD = new Set(["value", "defaultValue", "placeholder", "disabled", "name", "autoComplete", "onValueChange"])

export function PasswordInput(props: PasswordInputProps): UIElement {
  const { value, defaultValue, placeholder, disabled, name, autoComplete = "current-password", onValueChange } = props
  const [visible, setVisible] = useState(false)
  const ref = useRef<HTMLElement | null>(null)
  useElementEvents(ref, {
    visiblechange: (e) => {
      const detail = readEventDetail(e)
      if (typeof detail["visible"] === "boolean") setVisible(detail["visible"])
    },
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_PWD)

  return ce(
    "ui-password-input",
    {
      ref,
      "default-value": defaultValue,
      disabled: boolAttr(disabled),
      "data-slot": "password-input",
      ...domProps,
      class: mergeClass(props),
    },
    h("input", {
      type: visible ? "text" : "password",
      name,
      value,
      defaultValue,
      placeholder,
      disabled: Boolean(disabled),
      autoComplete,
      "data-slot": "password-input-control",
      onInput: onValueChange
        ? (e: Event) => {
            const target = e.currentTarget as HTMLInputElement | null
            if (target) onValueChange(target.value)
          }
        : undefined,
    }),
    ce(
      "ui-password-input-toggle",
      null,
      h(
        "button",
        {
          type: "button",
          "aria-label": visible ? "Hide password" : "Show password",
          "data-slot": "password-input-toggle",
          onClick: () => {
            // If ui-password-input isn't upgraded (e.g. non-browser test DOM), toggle locally.
            if (!customElements.get("ui-password-input")) {
              setVisible((v) => !v)
            }
          },
        },
        h(Icon, { icon: visible ? ViewOffSlashIcon : ViewIcon, size: 15 }),
      ),
    ),
  )
}

// ── DateInput & TimeInput ─────────────────────────────────────────────────────

export interface DateInputProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly min?: string
  readonly max?: string
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly onValueChange?: (value: unknown) => void
}

const OMIT_DT = new Set(["value", "defaultValue", "min", "max", "disabled", "readOnly", "onValueChange"])

export function DateInput(props: DateInputProps): UIElement {
  const { value, defaultValue, min, max, disabled, readOnly, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange ? (e) => onValueChange(readEventDetail(e)["value"]) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DT)

  return ce(
    "ui-date-input",
    {
      ref,
      value,
      "default-value": defaultValue,
      min,
      max,
      disabled: boolAttr(disabled),
      "read-only": boolAttr(readOnly),
      "data-slot": "date-input",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function TimeInput(props: DateInputProps): UIElement {
  const { value, defaultValue, min, max, disabled, readOnly, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange ? (e) => onValueChange(readEventDetail(e)["value"]) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DT)

  return ce(
    "ui-time-input",
    {
      ref,
      value,
      "default-value": defaultValue,
      min,
      max,
      disabled: boolAttr(disabled),
      "read-only": boolAttr(readOnly),
      "data-slot": "time-input",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── Autocomplete ──────────────────────────────────────────────────────────────

export interface AutocompleteProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly disabled?: boolean
  readonly onValueChange?: (value: string) => void
}

const OMIT_AC = new Set(["value", "defaultValue", "disabled", "onValueChange"])

export function Autocomplete(props: AutocompleteProps): UIElement {
  const { value, defaultValue, disabled, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") onValueChange(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_AC)
  return ce(
    "ui-autocomplete",
    {
      ref,
      value,
      "default-value": defaultValue,
      disabled: boolAttr(disabled),
      "data-slot": "autocomplete",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AutocompleteInput(props: BaseProps & { readonly placeholder?: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["placeholder"]))
  return ce(
    "ui-autocomplete-input",
    null,
    h("input", {
      type: "text",
      placeholder: props.placeholder,
      "data-slot": "autocomplete-input",
      ...domProps,
      class: mergeClass(props),
    }),
  )
}

export function AutocompleteContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-autocomplete-content", { "data-slot": "autocomplete-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function AutocompleteList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-autocomplete-list", { "data-slot": "autocomplete-list", ...domProps, class: mergeClass(props) }, props.children)
}

export function AutocompleteItem(props: BaseProps & { readonly value: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["value"]))
  return ce(
    "ui-autocomplete-item",
    { value: props.value, "data-slot": "autocomplete-item", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function AutocompleteEmpty(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-autocomplete-empty", { "data-slot": "autocomplete-empty", ...domProps, class: mergeClass(props) }, props.children)
}

// ── TokenInput ────────────────────────────────────────────────────────────────

export interface TokenInputProps extends BaseProps {
  readonly value?: readonly string[]
  readonly defaultValue?: readonly string[]
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly onValueChange?: (tokens: readonly string[]) => void
}

const OMIT_TOKEN = new Set(["value", "defaultValue", "placeholder", "disabled", "onValueChange"])

export function TokenInput(props: TokenInputProps): UIElement {
  const { value, defaultValue, placeholder, disabled, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          onValueChange(Array.isArray(raw) ? raw.map(String) : [])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOKEN)

  return ce(
    "ui-token-input",
    {
      ref,
      "default-value": defaultValue?.join(","),
      placeholder,
      disabled: boolAttr(disabled),
      "data-slot": "token-input",
      ...domProps,
      class: mergeClass(props),
    },
    props.children ?? ce("ui-token-input-editor", { "data-slot": "token-input-editor" }),
  )
}

export function TokenInputToken(props: BaseProps & { readonly value?: string; readonly token?: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["value", "token"]))
  return ce(
    "ui-token-input-token",
    { token: props.token ?? props.value, "data-slot": "token-input-token", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

// ── FileInput ─────────────────────────────────────────────────────────────────

export interface FileInputProps extends BaseProps {
  readonly accept?: string
  readonly multiple?: boolean
  readonly disabled?: boolean
  readonly onFilesChange?: (files: readonly File[]) => void
}

const OMIT_FILE = new Set(["accept", "multiple", "disabled", "onFilesChange"])

export function FileInput(props: FileInputProps): UIElement {
  const { accept, multiple, disabled, onFilesChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useElementEvents(ref, {
    valuechange: onFilesChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"] ?? detail["files"]
          if (Array.isArray(raw)) onFilesChange(raw as readonly File[])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_FILE)
  return ce(
    "ui-file-input",
    {
      ref,
      accept,
      multiple: boolAttr(multiple),
      disabled: boolAttr(disabled),
      "data-slot": "file-input",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function FileInputTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-file-input-trigger",
    null,
    h(
      "button",
      { type: "button", "data-slot": "file-input-trigger", ...domProps, class: mergeClass(props) },
      h(Icon, { icon: Upload01Icon, size: 15 }),
      props.children ?? "Choose file",
    ),
  )
}

export function FileInputDropzone(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-file-input-dropzone", { "data-slot": "file-input-dropzone", ...domProps, class: mergeClass(props) }, props.children)
}

export function FileInputList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-file-input-list", { "data-slot": "file-input-list", ...domProps, class: mergeClass(props) }, props.children)
}

export function FileInputItem(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-file-input-item", { "data-slot": "file-input-item", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Meter ─────────────────────────────────────────────────────────────────────

export interface MeterProps extends BaseProps {
  readonly value: number
  readonly min?: number
  readonly max?: number
  readonly label?: string
  readonly showValue?: boolean
  readonly tone?: "neutral" | "success" | "warning" | "danger"
}

const OMIT_METER = new Set(["value", "min", "max", "label", "showValue", "tone"])

export function Meter(props: MeterProps): UIElement {
  const { value, min = 0, max = 100, label, showValue, tone } = props
  const clamped = Math.min(max, Math.max(min, value))
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_METER)

  return ce(
    "ui-meter",
    {
      value: String(clamped),
      min: String(min),
      max: String(max),
      "data-slot": "meter",
      "data-tone": tone,
      ...domProps,
      class: mergeClass(props),
    },
    label !== undefined || showValue
      ? h(
          "div",
          { "data-slot": "meter-header" },
          label !== undefined ? ce("ui-meter-label", { "data-slot": "meter-label" }, label) : null,
          showValue ? ce("ui-meter-value", { "data-slot": "meter-value" }) : null,
        )
      : null,
    ce(
      "ui-meter-track",
      { "data-slot": "meter-track" },
      ce("ui-meter-indicator", { "data-slot": "meter-indicator", style: { width: `${pct}%` } }),
    ),
  )
}

// ── Rating ────────────────────────────────────────────────────────────────────

export interface RatingProps extends BaseProps {
  readonly value?: number
  readonly defaultValue?: number
  readonly max?: number
  readonly readOnly?: boolean
  readonly disabled?: boolean
  readonly onValueChange?: (value: number) => void
}

const OMIT_RATING = new Set(["value", "defaultValue", "max", "readOnly", "disabled", "onValueChange"])

export function Rating(props: RatingProps): UIElement {
  const { value, defaultValue, max = 5, readOnly, disabled, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "number") onValueChange(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_RATING)

  return ce(
    "ui-rating",
    {
      ref,
      value: value !== undefined ? String(value) : undefined,
      "default-value": defaultValue !== undefined ? String(defaultValue) : undefined,
      max: String(max),
      "read-only": boolAttr(readOnly),
      disabled: boolAttr(disabled),
      "data-slot": "rating",
      ...domProps,
      class: mergeClass(props),
    },
    props.children ??
      Array.from({ length: max }, (_, idx) =>
        ce("ui-rating-item", { key: idx, index: String(idx + 1), "data-slot": "rating-item" }),
      ),
  )
}

// ── ColorPicker ───────────────────────────────────────────────────────────────

export interface ColorPickerProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly disabled?: boolean
  readonly swatches?: readonly string[]
  readonly onValueChange?: (value: string) => void
}

const OMIT_COLOR = new Set(["value", "defaultValue", "disabled", "swatches", "onValueChange"])

export function ColorPicker(props: ColorPickerProps): UIElement {
  const { value, defaultValue = "#8A7CC0", disabled, swatches, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") onValueChange(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_COLOR)

  return ce(
    "ui-color-picker",
    {
      ref,
      value,
      "default-value": defaultValue,
      disabled: boolAttr(disabled),
      "data-slot": "color-picker",
      ...domProps,
      class: mergeClass(props),
    },
    props.children ?? [
      ce(
        "ui-color-picker-area",
        { key: "area", "data-slot": "color-picker-area" },
        ce("ui-color-picker-area-thumb", { "data-slot": "color-picker-area-thumb" }),
      ),
      ce(
        "ui-color-picker-slider",
        { key: "hue", channel: "hue", "data-slot": "color-picker-slider" },
        ce("ui-color-picker-slider-thumb", { "data-slot": "color-picker-slider-thumb" }),
      ),
      ce("ui-color-picker-input", { key: "input", "data-slot": "color-picker-input" }),
      swatches && swatches.length > 0
        ? ce(
            "ui-color-picker-swatches",
            { key: "swatches", "data-slot": "color-picker-swatches" },
            swatches.map((hex) =>
              ce("ui-color-picker-swatch-item", { key: hex, value: hex, "data-slot": "color-picker-swatch-item" }),
            ),
          )
        : null,
    ],
  )
}

// ── ImageCropper ──────────────────────────────────────────────────────────────

export interface ImageCropperProps extends BaseProps {
  readonly src: string
  readonly alt?: string
  readonly aspectRatio?: number
  readonly onCropChange?: (crop: unknown) => void
}

const OMIT_CROPPER = new Set(["src", "alt", "aspectRatio", "onCropChange"])

export function ImageCropper(props: ImageCropperProps): UIElement {
  const { src, alt = "", aspectRatio, onCropChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useElementEvents(ref, {
    cropchange: onCropChange ? (e) => onCropChange(readEventDetail(e)) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CROPPER)
  return ce(
    "ui-image-cropper",
    {
      ref,
      src,
      "aspect-ratio": aspectRatio !== undefined ? String(aspectRatio) : undefined,
      "data-slot": "image-cropper",
      ...domProps,
      class: mergeClass(props),
    },
    ce(
      "ui-image-cropper-viewport",
      { "data-slot": "image-cropper-viewport" },
      ce("ui-image-cropper-image", null, h("img", { src, alt })),
      ce("ui-image-cropper-selection", { "data-slot": "image-cropper-selection" }),
    ),
    props.children,
  )
}

// ── Listbox ───────────────────────────────────────────────────────────────────

export interface ListboxProps extends BaseProps {
  readonly value?: string | readonly string[]
  readonly defaultValue?: string | readonly string[]
  readonly multiple?: boolean
  readonly disabled?: boolean
  readonly onValueChange?: (value: string | readonly string[]) => void
}

const OMIT_LISTBOX = new Set(["value", "defaultValue", "multiple", "disabled", "onValueChange"])

export function Listbox(props: ListboxProps): UIElement {
  const { value, defaultValue, multiple, disabled, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          if (typeof raw === "string") onValueChange(raw)
          else if (Array.isArray(raw)) onValueChange(raw.map(String))
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_LISTBOX)

  return ce(
    "ui-listbox",
    {
      ref,
      value: Array.isArray(value) ? undefined : value,
      "default-value": Array.isArray(defaultValue) ? defaultValue.join(",") : defaultValue,
      multiple: boolAttr(multiple),
      disabled: boolAttr(disabled),
      "data-slot": "listbox",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function ListboxItem(props: BaseProps & { readonly value: string; readonly disabled?: boolean }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["value", "disabled"]))
  return ce(
    "ui-listbox-item",
    { value: props.value, disabled: boolAttr(props.disabled), "data-slot": "listbox-item", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function ListboxGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-listbox-group", { "data-slot": "listbox-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function ListboxGroupLabel(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-listbox-group-label", { "data-slot": "listbox-group-label", ...domProps, class: mergeClass(props) }, props.children)
}

export function ListboxSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-listbox-separator", { "data-slot": "listbox-separator", ...domProps, class: mergeClass(props) })
}

// ── Tree ──────────────────────────────────────────────────────────────────────

export interface TreeProps extends BaseProps {
  readonly value?: readonly string[]
  readonly defaultValue?: readonly string[]
  readonly expanded?: readonly string[]
  readonly defaultExpanded?: readonly string[]
  readonly multiple?: boolean
  readonly onValueChange?: (value: readonly string[]) => void
  readonly onExpandedChange?: (expanded: readonly string[]) => void
}

const OMIT_TREE = new Set(["value", "defaultValue", "expanded", "defaultExpanded", "multiple", "onValueChange", "onExpandedChange"])

export function Tree(props: TreeProps): UIElement {
  const { value, defaultValue, expanded, defaultExpanded, multiple, onValueChange, onExpandedChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useSyncElementProp(ref, "expanded", expanded)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          onValueChange(Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [])
        }
      : undefined,
    expandedchange: onExpandedChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["expanded"] ?? detail["value"]
          onExpandedChange(Array.isArray(raw) ? raw.map(String) : [])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TREE)

  return ce(
    "ui-tree",
    {
      ref,
      "default-value": defaultValue?.join(","),
      "default-expanded": defaultExpanded?.join(","),
      mode: multiple ? "multiple" : undefined,
      "data-slot": "tree",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface TreeItemProps extends BaseProps {
  readonly value: string
  readonly label?: string
  readonly disabled?: boolean
}

const OMIT_TREE_ITEM = new Set(["value", "label", "disabled"])

export function TreeItem(props: TreeItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TREE_ITEM)
  return ce(
    "ui-tree-item",
    { value: props.value, disabled: boolAttr(props.disabled), "data-slot": "tree-item", ...domProps, class: mergeClass(props) },
    props.label !== undefined ? ce("ui-tree-item-label", { "data-slot": "tree-label" }, props.label) : null,
    props.children,
  )
}

export function TreeGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-tree-group", { "data-slot": "tree-group", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Timeline ──────────────────────────────────────────────────────────────────

export function Timeline(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-timeline", { "data-slot": "timeline", ...domProps, class: mergeClass(props) }, props.children)
}

export interface TimelineItemProps extends BaseProps {
  readonly status?: "complete" | "current" | "upcoming"
}

const OMIT_TL_ITEM = new Set(["status"])

export function TimelineItem(props: TimelineItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TL_ITEM)
  return ce(
    "ui-timeline-item",
    {
      status: props.status,
      "data-slot": "timeline-item",
      "data-complete": dataAttr(props.status === "complete"),
      "data-current": dataAttr(props.status === "current"),
      "data-upcoming": dataAttr(props.status === "upcoming"),
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function TimelineMarker(props: BaseProps & { readonly status?: "complete" | "current" | "upcoming" }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["status"]))
  return ce("ui-timeline-marker", {
    "data-slot": "timeline-marker",
    "data-complete": dataAttr(props.status === "complete"),
    "data-current": dataAttr(props.status === "current"),
    ...domProps,
    class: mergeClass(props),
  })
}

export function TimelineConnector(props: BaseProps & { readonly complete?: boolean }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["complete"]))
  return ce("ui-timeline-connector", {
    "data-slot": "timeline-connector",
    "data-complete": dataAttr(props.complete),
    ...domProps,
    class: mergeClass(props),
  })
}

export function TimelineTime(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-timeline-time", { "data-slot": "timeline-time", ...domProps, class: mergeClass(props) }, props.children)
}

export function TimelineTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-timeline-title", { "data-slot": "timeline-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function TimelineDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-timeline-description", { "data-slot": "timeline-description", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Waterfall ─────────────────────────────────────────────────────────────────

export interface WaterfallProps extends BaseProps {
  readonly min?: number
  readonly max?: number
}

const OMIT_WATERFALL = new Set(["min", "max"])

export function Waterfall(props: WaterfallProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  const range = useMemo<readonly [number, number] | undefined>(
    () => (props.min !== undefined || props.max !== undefined ? [props.min ?? 0, props.max ?? 100] : undefined),
    [props.min, props.max],
  )
  useSyncElementProp(ref, "range", range)
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_WATERFALL)
  return ce(
    "ui-waterfall",
    {
      ref,
      min: props.min !== undefined ? String(props.min) : undefined,
      max: props.max !== undefined ? String(props.max) : undefined,
      "data-slot": "waterfall",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function WaterfallAxis(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-waterfall-axis", { "data-slot": "waterfall-axis", ...domProps, class: mergeClass(props) }, props.children)
}

export function WaterfallTick(props: BaseProps & { readonly value?: number; readonly time?: number }): UIElement {
  const t = props.time ?? props.value
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["value", "time"]))
  return ce(
    "ui-waterfall-tick",
    { time: t !== undefined ? String(t) : undefined, "data-slot": "waterfall-tick", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function WaterfallRow(props: BaseProps & { readonly value?: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["value"]))
  return ce("ui-waterfall-row", { value: props.value, "data-slot": "waterfall-row", ...domProps, class: mergeClass(props) }, props.children)
}

export function WaterfallRowHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-waterfall-row-header", { "data-slot": "waterfall-row-header", ...domProps, class: mergeClass(props) }, props.children)
}

export interface WaterfallBarProps extends BaseProps {
  readonly start: number
  readonly end: number
}

const OMIT_WF_BAR = new Set(["start", "end"])

export function WaterfallBar(props: WaterfallBarProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_WF_BAR)
  return ce(
    "ui-waterfall-bar",
    { start: String(props.start), end: String(props.end), "data-slot": "waterfall-bar", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

// ── Toolbar ───────────────────────────────────────────────────────────────────

export interface ToolbarProps extends BaseProps {
  readonly orientation?: "horizontal" | "vertical"
}

const OMIT_TOOLBAR = new Set(["orientation"])

export function Toolbar(props: ToolbarProps): UIElement {
  const orientation = props.orientation ?? "horizontal"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOOLBAR)
  return ce(
    "ui-toolbar",
    { orientation, "data-slot": "toolbar", "data-orientation": orientation, ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function ToolbarButton(props: BaseProps & { readonly disabled?: boolean; readonly onClick?: (e: MouseEvent) => void }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["disabled", "onClick"]))
  return ce(
    "ui-toolbar-button",
    null,
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(props.disabled),
        "data-slot": "toolbar-button",
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export function ToolbarGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-toolbar-group", { "data-slot": "toolbar-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function ToolbarSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-toolbar-separator", { "data-slot": "toolbar-separator", ...domProps, class: mergeClass(props) })
}

export function ToolbarLink(props: BaseProps & { readonly href?: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["href"]))
  return ce(
    "ui-toolbar-link",
    null,
    h("a", { href: props.href, "data-slot": "toolbar-link", ...domProps, class: mergeClass(props) }, props.children),
  )
}

// ── TriggerMenu ───────────────────────────────────────────────────────────────

export interface TriggerMenuProps extends BaseProps {
  readonly trigger?: string
  readonly onSelect?: (value: string) => void
}

const OMIT_TM = new Set(["trigger", "onSelect"])

export function TriggerMenu(props: TriggerMenuProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  const triggerChar = props.trigger ?? "@"
  const triggersProp = useMemo(() => [{ char: triggerChar }], [triggerChar])
  useSyncElementProp(ref, "triggers", triggersProp)
  useElementEvents(ref, {
    itemselect: props.onSelect
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"] ?? detail["item"]
          if (typeof raw === "string") props.onSelect!(raw)
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TM)
  return ce(
    "ui-trigger-menu",
    { ref, trigger: triggerChar, "data-slot": "trigger-menu", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function TriggerMenuInput(props: BaseProps & { readonly placeholder?: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["placeholder"]))
  return ce(
    "ui-trigger-menu-input",
    null,
    h("textarea", { placeholder: props.placeholder, "data-slot": "trigger-menu-input", ...domProps, class: mergeClass(props) }),
  )
}

export function TriggerMenuContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-trigger-menu-content", { "data-slot": "trigger-menu-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function TriggerMenuList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-trigger-menu-list", { "data-slot": "trigger-menu-list", ...domProps, class: mergeClass(props) }, props.children)
}

export function TriggerMenuItem(props: BaseProps & { readonly value: string }): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set(["value"]))
  return ce(
    "ui-trigger-menu-item",
    { value: props.value, "data-slot": "trigger-menu-item", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function TriggerMenuEmpty(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-trigger-menu-empty", { "data-slot": "trigger-menu-empty", ...domProps, class: mergeClass(props) }, props.children)
}
