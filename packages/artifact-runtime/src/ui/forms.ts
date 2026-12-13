import { ArrowDown01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { computed, signal, type ReadonlySignal, type Signal } from "@preact/signals"
import { createContext, h } from "preact"
import { useContext, useMemo, useRef } from "preact/hooks"
import {
  boolAttr,
  ce,
  dataAttr,
  mergeClass,
  pickDomProps,
  readEventBool,
  readEventDetail,
  toNumberList,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type ComponentChildren,
  type UIElement,
} from "./_shared.js"
import { Button, type ButtonProps } from "./actions.js"
import { Icon } from "./icon.js"

// ── Label ─────────────────────────────────────────────────────────────────────

export interface LabelProps extends BaseProps {
  readonly htmlFor?: string
  readonly for?: string
}

const OMIT_LABEL = new Set(["htmlFor", "for"])

export function Label(props: LabelProps): UIElement {
  const target = props.htmlFor ?? props.for
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_LABEL)
  return ce(
    "ui-label",
    {
      for: target,
      "data-slot": "label",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── Input ─────────────────────────────────────────────────────────────────────

export interface InputProps extends BaseProps {
  readonly type?: string
  readonly name?: string
  readonly value?: string
  readonly defaultValue?: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly required?: boolean
  readonly invalid?: boolean
  readonly autoComplete?: string
  readonly min?: number | string
  readonly max?: number | string
  readonly step?: number | string
  readonly maxLength?: number
  readonly onInput?: (event: Event) => void
  readonly onChange?: (event: Event) => void
  readonly onValueChange?: (value: string) => void
  readonly onBlur?: (event: FocusEvent) => void
  readonly onFocus?: (event: FocusEvent) => void
  readonly onKeyDown?: (event: KeyboardEvent) => void
}

const OMIT_INPUT = new Set([
  "type",
  "name",
  "value",
  "defaultValue",
  "placeholder",
  "disabled",
  "readOnly",
  "required",
  "invalid",
  "autoComplete",
  "min",
  "max",
  "step",
  "maxLength",
  "onInput",
  "onChange",
  "onValueChange",
  "onBlur",
  "onFocus",
  "onKeyDown",
])

export function Input(props: InputProps): UIElement {
  const {
    type = "text",
    name,
    value,
    defaultValue,
    placeholder,
    disabled,
    readOnly,
    required,
    invalid,
    autoComplete,
    min,
    max,
    step,
    maxLength,
    onInput,
    onChange,
    onValueChange,
    onBlur,
    onFocus,
    onKeyDown,
  } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_INPUT)

  return ce(
    "ui-input",
    { ref },
    h("input", {
      type,
      name,
      value,
      defaultValue,
      placeholder,
      disabled: Boolean(disabled),
      readOnly: Boolean(readOnly),
      required: Boolean(required),
      autoComplete,
      min,
      max,
      step,
      maxLength,
      "data-slot": "input",
      "data-invalid": dataAttr(invalid),
      "data-readonly": dataAttr(readOnly),
      "data-disabled": dataAttr(disabled),
      "aria-invalid": invalid ? "true" : props["aria-invalid"],
      onInput: (e: Event) => {
        onInput?.(e)
        if (onValueChange) {
          const target = e.currentTarget as HTMLInputElement | null
          if (target) onValueChange(target.value)
        }
      },
      onChange,
      onBlur,
      onFocus,
      onKeyDown,
      ...domProps,
      class: mergeClass(props),
    }),
  )
}

// ── Textarea ──────────────────────────────────────────────────────────────────

export interface TextareaProps extends BaseProps {
  readonly name?: string
  readonly value?: string
  readonly defaultValue?: string
  readonly placeholder?: string
  readonly rows?: number
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly required?: boolean
  readonly invalid?: boolean
  readonly maxLength?: number
  readonly onInput?: (event: Event) => void
  readonly onChange?: (event: Event) => void
  readonly onValueChange?: (value: string) => void
  readonly onBlur?: (event: FocusEvent) => void
  readonly onFocus?: (event: FocusEvent) => void
}

const OMIT_TEXTAREA = new Set([
  "name",
  "value",
  "defaultValue",
  "placeholder",
  "rows",
  "disabled",
  "readOnly",
  "required",
  "invalid",
  "maxLength",
  "onInput",
  "onChange",
  "onValueChange",
  "onBlur",
  "onFocus",
])

export function Textarea(props: TextareaProps): UIElement {
  const {
    name,
    value,
    defaultValue,
    placeholder,
    rows,
    disabled,
    readOnly,
    required,
    invalid,
    maxLength,
    onInput,
    onChange,
    onValueChange,
    onBlur,
    onFocus,
  } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TEXTAREA)

  return ce(
    "ui-textarea",
    { ref },
    h("textarea", {
      name,
      value,
      defaultValue,
      placeholder,
      rows,
      disabled: Boolean(disabled),
      readOnly: Boolean(readOnly),
      required: Boolean(required),
      maxLength,
      "data-slot": "textarea",
      "data-invalid": dataAttr(invalid),
      "data-readonly": dataAttr(readOnly),
      "data-disabled": dataAttr(disabled),
      "aria-invalid": invalid ? "true" : props["aria-invalid"],
      onInput: (e: Event) => {
        onInput?.(e)
        if (onValueChange) {
          const target = e.currentTarget as HTMLTextAreaElement | null
          if (target) onValueChange(target.value)
        }
      },
      onChange,
      onBlur,
      onFocus,
      ...domProps,
      class: mergeClass(props),
    }),
  )
}

// ── InputGroup ────────────────────────────────────────────────────────────────

export function InputGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-input-group",
    {
      role: props.role ?? "group",
      "data-slot": "input-group",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface InputGroupAddonProps extends BaseProps {
  readonly align?: "inline-start" | "inline-end" | "block-start" | "block-end"
}

const OMIT_ADDON = new Set(["align"])

export function InputGroupAddon(props: InputGroupAddonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ADDON)
  return h(
    "div",
    {
      "data-slot": "input-group-addon",
      "data-align": props.align ?? "inline-start",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function InputGroupButton(props: ButtonProps): UIElement {
  return Button({
    variant: props.variant ?? "ghost",
    size: props.size ?? "xs",
    ...props,
    "data-slot": "input-group-button",
  })
}

export function InputGroupText(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("span", { "data-slot": "input-group-text", ...domProps, class: mergeClass(props) }, props.children)
}

export function InputGroupInput(props: InputProps): UIElement {
  return Input({ ...props, "data-slot": "input-group-input" })
}

export function InputGroupTextarea(props: TextareaProps): UIElement {
  return Textarea({ ...props, "data-slot": "input-group-textarea" })
}

// ── InputOTP ──────────────────────────────────────────────────────────────────

export interface InputOTPProps extends BaseProps {
  readonly maxLength?: number
  readonly length?: number
  readonly value?: string
  readonly defaultValue?: string
  readonly disabled?: boolean
  readonly onChange?: (value: string) => void
  readonly onValueChange?: (value: string) => void
  readonly onComplete?: (value: string) => void
}

const OMIT_OTP = new Set(["maxLength", "length", "value", "defaultValue", "disabled", "onChange", "onValueChange", "onComplete"])

export function InputOTP(props: InputOTPProps): UIElement {
  const { maxLength, length, value, defaultValue, disabled, onChange, onValueChange, onComplete } = props
  const count = maxLength ?? length ?? 6
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange:
      onChange || onValueChange
        ? (e) => {
            const detail = readEventDetail(e)
            if (typeof detail["value"] === "string") {
              onChange?.(detail["value"])
              onValueChange?.(detail["value"])
            }
          }
        : undefined,
    valuecommit: onComplete
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") onComplete(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OTP)

  return ce(
    "ui-otp-input",
    {
      ref,
      "max-length": String(count),
      value,
      "default-value": defaultValue,
      disabled: boolAttr(disabled),
      "data-slot": "otp-input",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function InputOTPGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-otp-input-group", { "data-slot": "otp-input-group", ...domProps, class: mergeClass(props) }, props.children)
}

export interface InputOTPSlotProps extends BaseProps {
  readonly index: number
}

const OMIT_OTP_SLOT = new Set(["index"])

export function InputOTPSlot(props: InputOTPSlotProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OTP_SLOT)
  return ce("ui-otp-input-slot", {
    index: String(props.index),
    "data-slot": "otp-input-slot",
    ...domProps,
    class: mergeClass(props),
  })
}

export function InputOTPSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-otp-input-separator",
    { role: "separator", "data-slot": "otp-input-separator", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

// ── Checkbox & CheckboxGroup ──────────────────────────────────────────────────

export interface CheckboxProps extends BaseProps {
  readonly checked?: boolean | "indeterminate"
  readonly defaultChecked?: boolean
  readonly disabled?: boolean
  readonly required?: boolean
  readonly invalid?: boolean
  readonly name?: string
  readonly value?: string
  readonly onCheckedChange?: (checked: boolean | "indeterminate") => void
}

const OMIT_CHECKBOX = new Set([
  "checked",
  "defaultChecked",
  "disabled",
  "required",
  "invalid",
  "name",
  "value",
  "onCheckedChange",
])

export function Checkbox(props: CheckboxProps): UIElement {
  const { checked, defaultChecked, disabled, required, invalid, name, value, onCheckedChange } = props
  const ref = useRef<HTMLElement | null>(null)
  const resolvedChecked = checked === "indeterminate" ? "indeterminate" : checked
  useSyncElementProp(ref, "checked", resolvedChecked)
  useElementEvents(ref, {
    checkedchange: onCheckedChange
      ? (e) => {
          const detail = readEventDetail(e)
          const next = detail["value"] ?? detail["checked"]
          if (next === "indeterminate" || typeof next === "boolean") {
            onCheckedChange(next)
          }
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CHECKBOX)

  return ce(
    "ui-checkbox",
    {
      ref,
      name,
      value,
      indeterminate: checked === "indeterminate" ? "" : undefined,
      "default-checked": boolAttr(defaultChecked),
      disabled: boolAttr(disabled),
      required: boolAttr(required),
      "data-slot": "checkbox",
      "data-invalid": dataAttr(invalid),
      ...domProps,
      class: mergeClass(props),
    },
    ce(
      "ui-checkbox-indicator",
      { "data-slot": "checkbox-indicator" },
      h(Icon, { icon: Tick02Icon, size: 12, strokeWidth: 2 }),
    ),
    props.children,
  )
}

export interface CheckboxGroupProps extends BaseProps {
  readonly value?: readonly string[]
  readonly defaultValue?: readonly string[]
  readonly disabled?: boolean
  readonly name?: string
  readonly onValueChange?: (value: readonly string[]) => void
}

const OMIT_CHECKBOX_GROUP = new Set(["value", "defaultValue", "disabled", "name", "onValueChange"])

export function CheckboxGroup(props: CheckboxGroupProps): UIElement {
  const { value, defaultValue, disabled, name, onValueChange } = props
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
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CHECKBOX_GROUP)

  return ce(
    "ui-checkbox-group",
    {
      ref,
      name,
      disabled: boolAttr(disabled),
      "default-value": defaultValue?.join(","),
      "data-slot": "checkbox-group",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── RadioGroup ────────────────────────────────────────────────────────────────

export interface RadioGroupProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly name?: string
  readonly disabled?: boolean
  readonly orientation?: "horizontal" | "vertical"
  readonly onValueChange?: (value: string) => void
}

const OMIT_RADIO_GROUP = new Set(["value", "defaultValue", "name", "disabled", "orientation", "onValueChange"])

export function RadioGroup(props: RadioGroupProps): UIElement {
  const { value, defaultValue, name, disabled, orientation = "vertical", onValueChange } = props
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
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_RADIO_GROUP)

  return ce(
    "ui-radio-group",
    {
      ref,
      name,
      value,
      "default-value": defaultValue,
      disabled: boolAttr(disabled),
      "data-slot": "radio-group",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface RadioGroupItemProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_RADIO_ITEM = new Set(["value", "disabled"])

export function RadioGroupItem(props: RadioGroupItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_RADIO_ITEM)
  return ce(
    "ui-radio",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "radio",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-radio-indicator", { "data-slot": "radio-indicator" }),
    props.children,
  )
}

// ── Switch ────────────────────────────────────────────────────────────────────

export interface SwitchProps extends BaseProps {
  readonly checked?: boolean
  readonly defaultChecked?: boolean
  readonly disabled?: boolean
  readonly name?: string
  readonly value?: string
  readonly onCheckedChange?: (checked: boolean) => void
}

const OMIT_SWITCH = new Set(["checked", "defaultChecked", "disabled", "name", "value", "onCheckedChange"])

export function Switch(props: SwitchProps): UIElement {
  const { checked, defaultChecked, disabled, name, value, onCheckedChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "checked", checked)
  useElementEvents(ref, {
    checkedchange: onCheckedChange ? (e) => onCheckedChange(readEventBool(e, "checked")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SWITCH)

  return ce(
    "ui-switch",
    {
      ref,
      name,
      value,
      checked: boolAttr(checked),
      "default-checked": boolAttr(defaultChecked),
      disabled: boolAttr(disabled),
      "data-slot": "switch",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-switch-thumb", { "data-slot": "switch-thumb" }),
  )
}

// ── Slider ────────────────────────────────────────────────────────────────────

export interface SliderProps extends BaseProps {
  readonly value?: number | readonly number[]
  readonly defaultValue?: number | readonly number[]
  readonly min?: number
  readonly max?: number
  readonly step?: number
  readonly disabled?: boolean
  readonly orientation?: "horizontal" | "vertical"
  readonly showValue?: boolean
  readonly onValueChange?: (value: readonly number[]) => void
}

const OMIT_SLIDER = new Set([
  "value",
  "defaultValue",
  "min",
  "max",
  "step",
  "disabled",
  "orientation",
  "showValue",
  "onValueChange",
])

function normalizeNumbers(v: number | readonly number[] | undefined): readonly number[] | undefined {
  return toNumberList(v)
}

export function Slider(props: SliderProps): UIElement {
  const {
    value,
    defaultValue,
    min = 0,
    max = 100,
    step = 1,
    disabled,
    orientation = "horizontal",
    showValue,
    onValueChange,
  } = props
  const ref = useRef<HTMLElement | null>(null)
  const valArr = normalizeNumbers(value)
  const defArr = normalizeNumbers(defaultValue)
  const thumbCount = Math.max(1, valArr?.length ?? defArr?.length ?? 1)

  useSyncElementProp(ref, "value", valArr)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          const raw = detail["value"]
          if (Array.isArray(raw)) {
            onValueChange(raw.map(Number))
          } else if (typeof raw === "number") {
            onValueChange([raw])
          }
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SLIDER)

  return ce(
    "ui-slider",
    {
      ref,
      min: String(min),
      max: String(max),
      step: String(step),
      "default-value": defArr?.join(","),
      disabled: boolAttr(disabled),
      orientation,
      "data-slot": "slider",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    showValue ? ce("ui-slider-value", { "data-slot": "slider-value" }) : null,
    ce(
      "ui-slider-control",
      { "data-slot": "slider-control" },
      ce(
        "ui-slider-track",
        { "data-slot": "slider-track" },
        ce("ui-slider-indicator", { "data-slot": "slider-indicator" }),
        Array.from({ length: thumbCount }, (_, idx) =>
          ce("ui-slider-thumb", { key: idx, index: String(idx), "data-slot": "slider-thumb" }),
        ),
      ),
    ),
  )
}

// ── NativeSelect ──────────────────────────────────────────────────────────────

export interface NativeSelectProps extends BaseProps {
  readonly name?: string
  readonly value?: string
  readonly defaultValue?: string
  readonly disabled?: boolean
  readonly required?: boolean
  readonly invalid?: boolean
  readonly onChange?: (event: Event) => void
  readonly onValueChange?: (value: string) => void
}

const OMIT_NATIVE_SELECT = new Set([
  "name",
  "value",
  "defaultValue",
  "disabled",
  "required",
  "invalid",
  "onChange",
  "onValueChange",
])

export function NativeSelect(props: NativeSelectProps): UIElement {
  const { name, value, defaultValue, disabled, required, invalid, onChange, onValueChange } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_NATIVE_SELECT)
  return h(
    "span",
    {
      "data-slot": "native-select-wrapper",
      "data-disabled": dataAttr(disabled),
      "data-invalid": dataAttr(invalid),
      class: mergeClass(props),
    },
    h(
      "select",
      {
        name,
        value,
        defaultValue,
        disabled: Boolean(disabled),
        required: Boolean(required),
        "data-slot": "native-select",
        "data-invalid": dataAttr(invalid),
        "aria-invalid": invalid ? "true" : props["aria-invalid"],
        onChange: (e: Event) => {
          onChange?.(e)
          if (onValueChange) {
            const target = e.currentTarget as HTMLSelectElement | null
            if (target) onValueChange(target.value)
          }
        },
        ...domProps,
      },
      props.children,
    ),
    h(Icon, { icon: ArrowDown01Icon, size: 14, "data-slot": "native-select-icon" }),
  )
}

export interface NativeSelectOptionProps extends BaseProps {
  readonly value?: string
  readonly disabled?: boolean
}

const OMIT_OPT = new Set(["value", "disabled"])

export function NativeSelectOption(props: NativeSelectOptionProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OPT)
  return h(
    "option",
    {
      value: props.value,
      disabled: Boolean(props.disabled),
      "data-slot": "native-select-option",
      ...domProps,
    },
    props.children,
  )
}

export interface NativeSelectOptGroupProps extends BaseProps {
  readonly label: string
  readonly disabled?: boolean
}

const OMIT_OPTGROUP = new Set(["label", "disabled"])

export function NativeSelectOptGroup(props: NativeSelectOptGroupProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OPTGROUP)
  return h(
    "optgroup",
    {
      label: props.label,
      disabled: Boolean(props.disabled),
      "data-slot": "native-select-optgroup",
      ...domProps,
    },
    props.children,
  )
}

// ── Attachment (ui-file-input) ────────────────────────────────────────────────

export interface AttachmentProps extends BaseProps {
  readonly accept?: string
  readonly multiple?: boolean
  readonly disabled?: boolean
  readonly maxFiles?: number
  readonly maxSize?: number
  readonly onFilesChange?: (files: readonly File[]) => void
}

const OMIT_ATTACHMENT = new Set(["accept", "multiple", "disabled", "maxFiles", "maxSize", "onFilesChange"])

export function Attachment(props: AttachmentProps): UIElement {
  const { accept, multiple, disabled, maxFiles, maxSize, onFilesChange } = props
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
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ATTACHMENT)

  return ce(
    "ui-file-input",
    {
      ref,
      accept,
      multiple: boolAttr(multiple),
      disabled: boolAttr(disabled),
      "max-files": maxFiles !== undefined ? String(maxFiles) : undefined,
      "max-size": maxSize !== undefined ? String(maxSize) : undefined,
      "data-slot": "file-input",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AttachmentDropzone(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-file-input-dropzone",
    { "data-slot": "file-input-dropzone", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function AttachmentList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-file-input-list",
    { "data-slot": "file-input-list", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

// ── Field (ui-field) ──────────────────────────────────────────────────────────

export interface FieldProps extends BaseProps {
  readonly invalid?: boolean
  readonly disabled?: boolean
  readonly required?: boolean
  readonly orientation?: "vertical" | "horizontal"
}

const OMIT_FIELD = new Set(["invalid", "disabled", "required", "orientation"])

export function Field(props: FieldProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_FIELD)
  return ce(
    "ui-field",
    {
      invalid: boolAttr(props.invalid),
      disabled: boolAttr(props.disabled),
      "data-slot": "field",
      "data-invalid": dataAttr(props.invalid),
      "data-required": dataAttr(props.required),
      "data-orientation": props.orientation ?? "vertical",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function FieldSet(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-field-set", { "data-slot": "field-set", ...domProps, class: mergeClass(props) }, props.children)
}

export function FieldLegend(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-field-legend", { "data-slot": "field-legend", ...domProps, class: mergeClass(props) }, props.children)
}

export function FieldGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-field-group", { "data-slot": "field-group", ...domProps, class: mergeClass(props) }, props.children)
}

export interface FieldLabelProps extends BaseProps {
  readonly htmlFor?: string
}

const OMIT_FIELD_LABEL = new Set(["htmlFor"])

export function FieldLabel(props: FieldLabelProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_FIELD_LABEL)
  return ce(
    "ui-field-label",
    {
      for: props.htmlFor,
      "data-slot": "field-label",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function FieldDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-field-description", { "data-slot": "field-description", ...domProps, class: mergeClass(props) }, props.children)
}

export function FieldError(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  if (!props.children) return h("span", { hidden: true, "data-slot": "field-error" })
  return ce(
    "ui-field-error",
    {
      role: "alert",
      "data-slot": "field-error",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function FieldSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { role: "separator", "data-slot": "field-separator", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Form (Signals-backed) ─────────────────────────────────────────────────────

export type FieldValidator<TValues extends Record<string, unknown>, K extends keyof TValues> = (
  value: TValues[K],
  values: Readonly<TValues>,
) => string | undefined | null

export type FormValidators<TValues extends Record<string, unknown>> = {
  readonly [K in keyof TValues]?: FieldValidator<TValues, K>
}

export interface FormOptions<TValues extends Record<string, unknown>> {
  readonly defaultValues: TValues
  readonly validators?: FormValidators<TValues>
  readonly onSubmit?: (values: Readonly<TValues>) => void | Promise<void>
}

export interface FormStore<TValues extends Record<string, unknown>> {
  readonly values: Signal<TValues>
  readonly errors: Signal<Partial<Record<keyof TValues, string>>>
  readonly touched: Signal<Partial<Record<keyof TValues, boolean>>>
  readonly submitting: Signal<boolean>
  readonly isDirty: ReadonlySignal<boolean>
  readonly isValid: ReadonlySignal<boolean>
  readonly setValue: <K extends keyof TValues>(name: K, value: TValues[K]) => void
  readonly setTouched: <K extends keyof TValues>(name: K, isTouched?: boolean) => void
  readonly setError: <K extends keyof TValues>(name: K, message: string | undefined) => void
  readonly validateField: <K extends keyof TValues>(name: K) => string | undefined
  readonly validateAll: () => boolean
  readonly reset: (nextValues?: TValues) => void
  readonly handleSubmit: (event?: Event) => Promise<boolean>
}

export function createForm<TValues extends Record<string, unknown>>(options: FormOptions<TValues>): FormStore<TValues> {
  let initial: TValues = (options?.defaultValues && typeof options.defaultValues === "object"
    ? { ...options.defaultValues }
    : {}) as TValues
  const values = signal<TValues>({ ...initial })
  const errors = signal<Partial<Record<keyof TValues, string>>>({})
  const touched = signal<Partial<Record<keyof TValues, boolean>>>({})
  const submitting = signal<boolean>(false)

  const isDirty = computed(() => {
    const current = values.value
    const keys = Object.keys(initial) as Array<keyof TValues>
    return keys.some((k) => !Object.is(current[k], initial[k]))
  })

  const isValid = computed(() => {
    const currentErrors = errors.value
    return Object.values(currentErrors).every((msg) => !msg)
  })

  function validateField<K extends keyof TValues>(name: K): string | undefined {
    const validator = options.validators?.[name]
    const message = validator ? (validator(values.value[name], values.value) ?? undefined) : undefined
    const nextErrors = { ...errors.value }
    if (message) {
      nextErrors[name] = message
    } else {
      delete nextErrors[name]
    }
    errors.value = nextErrors
    return message
  }

  function validateAll(): boolean {
    const nextErrors: Partial<Record<keyof TValues, string>> = {}
    const nextTouched: Partial<Record<keyof TValues, boolean>> = { ...touched.value }
    let valid = true
    const keys = new Set<keyof TValues>([
      ...(Object.keys(values.value) as Array<keyof TValues>),
      ...(options.validators ? (Object.keys(options.validators) as Array<keyof TValues>) : []),
    ])
    for (const key of keys) {
      nextTouched[key] = true
      const validator = options.validators?.[key]
      const msg = validator ? (validator(values.value[key], values.value) ?? undefined) : undefined
      if (msg) {
        nextErrors[key] = msg
        valid = false
      }
    }
    touched.value = nextTouched
    errors.value = nextErrors
    return valid
  }

  function setValue<K extends keyof TValues>(name: K, value: TValues[K]): void {
    values.value = { ...values.value, [name]: value }
    if (touched.value[name] || errors.value[name]) {
      validateField(name)
    }
  }

  function setTouched<K extends keyof TValues>(name: K, isTouched = true): void {
    touched.value = { ...touched.value, [name]: isTouched }
    if (isTouched) {
      validateField(name)
    }
  }

  function setError<K extends keyof TValues>(name: K, message: string | undefined): void {
    const nextErrors = { ...errors.value }
    if (message) {
      nextErrors[name] = message
    } else {
      delete nextErrors[name]
    }
    errors.value = nextErrors
  }

  function reset(nextValues?: TValues): void {
    if (nextValues) {
      initial = { ...nextValues }
    }
    values.value = { ...initial }
    errors.value = {}
    touched.value = {}
    submitting.value = false
  }

  async function handleSubmit(event?: Event): Promise<boolean> {
    event?.preventDefault()
    if (!validateAll()) {
      return false
    }
    if (!options.onSubmit) {
      return true
    }
    submitting.value = true
    try {
      await options.onSubmit(values.value)
      return true
    } finally {
      submitting.value = false
    }
  }

  return {
    values,
    errors,
    touched,
    submitting,
    isDirty,
    isValid,
    setValue,
    setTouched,
    setError,
    validateField,
    validateAll,
    reset,
    handleSubmit,
  }
}

export function useForm<TValues extends Record<string, unknown>>(options: FormOptions<TValues>): FormStore<TValues> {
  const optionsRef = useRef(options)
  optionsRef.current = options
  const validatorsProxy = useMemo(
    () =>
      new Proxy({} as FormValidators<TValues>, {
        get(_target, prop) {
          return optionsRef.current.validators?.[prop as keyof TValues]
        },
        ownKeys() {
          return optionsRef.current.validators ? Reflect.ownKeys(optionsRef.current.validators) : []
        },
        getOwnPropertyDescriptor(_target, prop) {
          if (!optionsRef.current.validators || !(prop in optionsRef.current.validators)) return undefined
          return { configurable: true, enumerable: true, value: optionsRef.current.validators[prop as keyof TValues] }
        },
      }),
    [],
  )
  return useMemo(
    () =>
      createForm<TValues>({
        defaultValues: optionsRef.current.defaultValues,
        validators: validatorsProxy,
        onSubmit: (vals) => optionsRef.current.onSubmit?.(vals),
      }),
    [validatorsProxy],
  )
}

const FormContext = createContext<FormStore<Record<string, unknown>> | null>(null)

export interface FormProps<TValues extends Record<string, unknown>> extends BaseProps {
  readonly form: FormStore<TValues>
  readonly onSubmit?: (values: Readonly<TValues>) => void | Promise<void>
}

const OMIT_FORM = new Set(["form", "onSubmit"])

export function Form<TValues extends Record<string, unknown>>(props: FormProps<TValues>): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_FORM)
  return h(
    FormContext.Provider,
    { value: props.form as unknown as FormStore<Record<string, unknown>> },
    h(
      "form",
      {
        noValidate: true,
        "data-slot": "form",
        onSubmit: async (event: Event) => {
          event.preventDefault()
          if (props.onSubmit) {
            if (props.form.validateAll()) {
              props.form.submitting.value = true
              try {
                await props.onSubmit(props.form.values.value)
              } finally {
                props.form.submitting.value = false
              }
            }
          } else {
            await props.form.handleSubmit(event)
          }
        },
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export interface FormFieldRenderProps<TValue> {
  readonly name: string
  readonly value: TValue
  readonly error: string | undefined
  readonly touched: boolean
  readonly onChange: (value: TValue) => void
  readonly onBlur: () => void
}

export interface FormFieldProps<TValues extends Record<string, unknown>, K extends keyof TValues & string>
  extends Omit<BaseProps, "children"> {
  readonly form?: FormStore<TValues>
  readonly name: K
  readonly label?: string
  readonly description?: string
  readonly required?: boolean
  readonly render: (field: FormFieldRenderProps<TValues[K]>) => ComponentChildren
}

const OMIT_FORM_FIELD = new Set(["form", "name", "label", "description", "required", "render"])

export function FormField<TValues extends Record<string, unknown>, K extends keyof TValues & string>(
  props: FormFieldProps<TValues, K>,
): UIElement {
  const ctxForm = useContext(FormContext) as unknown as FormStore<TValues> | null
  const form = props.form ?? ctxForm
  if (!form) {
    throw new Error("FormField must receive a `form` prop or be rendered inside <Form>")
  }
  const value = form.values.value[props.name]
  const error = form.errors.value[props.name]
  const isTouched = Boolean(form.touched.value[props.name])
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_FORM_FIELD)

  return Field({
    ...domProps,
    class: mergeClass(props),
    invalid: Boolean(error),
    required: props.required,
    "data-slot": "form-field",
    children: [
      props.label ? FieldLabel({ key: "label", children: props.label }) : null,
      props.render({
        name: props.name,
        value,
        error,
        touched: isTouched,
        onChange: (next) => form.setValue(props.name, next),
        onBlur: () => form.setTouched(props.name, true),
      }),
      props.description ? FieldDescription({ key: "desc", children: props.description }) : null,
      error ? FieldError({ key: "err", children: error }) : null,
    ],
  })
}
