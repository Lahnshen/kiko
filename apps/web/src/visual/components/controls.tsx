import { buttonClass } from "~/components/ui/button"
import { Loading03Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { motion } from "motion/react"
import { useId, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { cn } from "~/lib/utils"
import { useFormFieldRegistration } from "./openui-extras"

export function VisualSegmentedControl({
  label,
  value,
  options,
  size = "sm",
  onValueChange,
  onChange,
}: {
  readonly label?: string
  readonly value?: string
  readonly options: readonly { readonly label: string; readonly value: string; readonly badge?: string }[]
  readonly size?: "sm" | "md"
  readonly onValueChange?: (next: string) => void
  readonly onChange?: () => void
}) {
  const uid = useId()
  const [localValue, setLocalValue] = useState(value ?? options[0]?.value ?? "")
  const active = value !== undefined ? value : localValue

  const select = (next: string) => {
    setLocalValue(next)
    onValueChange?.(next)
    onChange?.()
  }

  return (
    <div className="flex flex-col gap-1.5">
      {label ? <span className="text-caption font-medium text-secondary">{label}</span> : null}
      <div
        role="radiogroup"
        aria-label={label ?? "Segmented control"}
        className="inline-flex w-fit flex-wrap items-center gap-0.5 rounded-[var(--viz-radius-control,8px)] border border-hairline bg-[var(--viz-surface-tile,var(--yk-bg-field))] p-0.5"
      >
        {options.map((opt) => {
          const selected = opt.value === active
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => select(opt.value)}
              className={cn(
                "relative inline-flex cursor-pointer items-center gap-1.5 rounded-[6px] font-medium transition-colors duration-fast",
                size === "md" ? "px-3 py-1.5 text-footnote" : "px-2.5 py-1 text-footnote",
                selected ? "text-primary" : "text-secondary hover:text-primary",
              )}
            >
              {selected ? (
                <motion.span
                  layoutId={`seg-${uid}`}
                  transition={{ type: "spring", stiffness: 450, damping: 34 }}
                  className="absolute inset-0 rounded-[6px] bg-raised shadow-[var(--yk-edge-top)]"
                />
              ) : null}
              <span className="relative z-10">{opt.label}</span>
              {opt.badge ? (
                <span className="relative z-10 rounded-full bg-control px-1.5 text-3xs text-secondary">
                  {opt.badge}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function VisualSelect({
  label,
  name,
  value,
  placeholder = "Select…",
  options,
  rules,
  onValueChange,
  onChange,
}: {
  readonly label?: string
  readonly name?: string
  readonly value?: string
  readonly placeholder?: string
  readonly options: readonly { readonly label: string; readonly value: string; readonly description?: string }[]
  readonly rules?: string
  readonly onValueChange?: (next: string) => void
  readonly onChange?: () => void
}) {
  const [localValue, setLocalValue] = useState(value ?? "")
  const current = value !== undefined ? value : localValue
  const currentRef = useRef(current)
  currentRef.current = current
  useFormFieldRegistration([name, label], rules, () => currentRef.current)

  return (
    <label className="flex flex-col gap-1.5">
      {label ? <span className="text-caption font-medium text-secondary">{label}</span> : null}
      <select
        value={current}
        onChange={(e) => {
          setLocalValue(e.target.value)
          onValueChange?.(e.target.value)
          onChange?.()
        }}
        className="viz-field h-9"
      >
        {!current ? (
          <option value="" disabled>
            {placeholder}
          </option>
        ) : null}
        {(Array.isArray(options) ? options : []).map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  )
}

export function VisualSlider({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  showValue = true,
  onValueChange,
  onChange,
}: {
  readonly label?: string
  readonly value?: number
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly unit?: string
  readonly showValue?: boolean
  readonly onValueChange?: (next: number) => void
  readonly onChange?: () => void
}) {
  const [localValue, setLocalValue] = useState(value ?? min)
  const current = value !== undefined ? value : localValue
  const span = max - min
  const pct = span > 0 ? Math.max(0, Math.min(100, ((current - min) / span) * 100)) : 0

  return (
    <div className="flex flex-col gap-1.5">
      {label || showValue ? (
        <div className="flex items-center justify-between gap-2 text-caption">
          <span className="font-medium text-secondary">{label ?? ""}</span>
          {showValue ? (
            <span className="rounded-md bg-field px-1.5 py-0.5 font-medium tabular-nums text-primary">
              {unit && ["$", "€", "£", "¥"].includes(unit)
                ? unit + current.toLocaleString()
                : current.toLocaleString() + (unit === "%" ? unit : unit ? " " + unit : "")}
            </span>
          ) : null}
        </div>
      ) : null}
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={current}
        aria-label={label ?? "Slider"}
        style={{ "--viz-range-pct": `${pct}%` } as CSSProperties}
        onChange={(e) => {
          const next = Number(e.target.value)
          setLocalValue(next)
          onValueChange?.(next)
          onChange?.()
        }}
        className="viz-range"
      />
    </div>
  )
}

export function VisualSwitch({
  label,
  description,
  checked,
  onValueChange,
  onChange,
}: {
  readonly label: string
  readonly description?: string
  readonly checked?: boolean
  readonly onValueChange?: (next: boolean) => void
  readonly onChange?: () => void
}) {
  const [localChecked, setLocalChecked] = useState(Boolean(checked))
  const isOn = checked !== undefined ? checked : localChecked

  const toggle = () => {
    const next = !isOn
    setLocalChecked(next)
    onValueChange?.(next)
    onChange?.()
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={isOn}
      onClick={toggle}
      className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--viz-radius-control,8px)] px-2 py-1.5 -mx-2 text-left transition-colors duration-fast hover:bg-hover"
    >
      <div className="min-w-0">
        <div className="text-body font-medium text-primary">{label}</div>
        {description ? <div className="text-footnote text-secondary">{description}</div> : null}
      </div>
      <span
        className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors duration-fast"
        style={{
          background: isOn ? "var(--yk-switch-on)" : "var(--yk-switch-off)",
        }}
      >
        <span
          className={cn(
            "size-4 rounded-full shadow-xs transition-transform duration-base ease-snap",
            isOn
              ? "translate-x-4 bg-[var(--yk-switch-knob-on)]"
              : "translate-x-0 bg-[var(--yk-switch-knob-off)]",
          )}
        />
      </span>
    </button>
  )
}

export interface ChecklistItem {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly note?: string
  readonly checked?: boolean
  readonly tag?: string
}

export function VisualChecklist({
  title,
  items,
  showProgress = true,
  selectedIds,
  onValueChange,
  onChange,
}: {
  readonly title?: string
  readonly items: readonly ChecklistItem[]
  readonly showProgress?: boolean
  readonly selectedIds?: readonly string[]
  readonly onValueChange?: (checkedIds: string[]) => void
  readonly onChange?: () => void
}) {
  const [localChecked, setLocalChecked] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(items.map((item) => [item.id, Boolean(item.checked)])),
  )

  const list = items
  const isItemChecked = (item: ChecklistItem) =>
    selectedIds !== undefined
      ? selectedIds.includes(item.id)
      : (localChecked[item.id] ?? Boolean(item.checked))

  const toggleItem = (id: string) => {
    const nextIds = list
      .filter((item) => (item.id === id ? !isItemChecked(item) : isItemChecked(item)))
      .map((item) => item.id)
    setLocalChecked((prev) => ({
      ...prev,
      [id]: !isItemChecked(list.find((i) => i.id === id) ?? { id, label: "" }),
    }))
    onValueChange?.(nextIds)
    onChange?.()
  }

  const doneCount = list.filter(isItemChecked).length

  return (
    <div className="viz-block flex flex-col gap-2 p-3.5" data-visual-checklist="">
      {title || showProgress ? (
        <div className="flex items-center justify-between gap-2 pb-1">
          <span className="text-heading font-medium text-primary">
            {title ?? "Checklist"}
          </span>
          {showProgress ? (
            <span className="rounded-full border border-hairline bg-control px-2 py-0.5 text-2xs font-medium tabular-nums text-secondary">
              {doneCount} / {list.length}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col divide-y divide-hairline">
        {list.map((item) => {
          const checked = isItemChecked(item)
          return (
            <button
              key={item.id}
              type="button"
              role="checkbox"
              aria-checked={checked}
              onClick={() => toggleItem(item.id)}
              className="flex w-full cursor-pointer items-start gap-2.5 py-2.5 text-left transition-colors duration-fast first:pt-1.5 last:pb-0.5 hover:text-primary"
            >
              <span
                className={cn(
                  "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors duration-fast",
                  checked
                    ? "border-transparent bg-[var(--yk-a-400)] text-white"
                    : "border-strong bg-field",
                )}
              >
                {checked ? (
                  <motion.span
                    initial={{ scale: 0.4, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ type: "spring", stiffness: 520, damping: 22 }}
                  >
                    <AppIcon icon={Tick02Icon} className="size-3 stroke-[2.6]" aria-hidden="true" />
                  </motion.span>
                ) : null}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "text-body transition-colors duration-fast",
                      checked ? "text-muted line-through decoration-strong" : "text-primary",
                    )}
                  >
                    {item.label}
                  </span>
                  {item.tag ? (
                    <span className="rounded-full border border-hairline bg-control px-2 py-px text-3xs font-medium text-secondary">
                      {item.tag}
                    </span>
                  ) : null}
                </div>
                {item.detail || item.note ? (
                  <div className="mt-0.5 text-footnote text-secondary">{item.detail ?? item.note}</div>
                ) : null}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function VisualTextInput({
  label,
  name,
  value,
  placeholder,
  multiline = false,
  inputType = "text",
  rules,
  onValueChange,
  onChange,
}: {
  readonly label?: string
  readonly name?: string
  readonly value?: string
  readonly placeholder?: string
  readonly multiline?: boolean
  readonly inputType?: "text" | "number" | "email" | "url" | "search"
  readonly rules?: string
  readonly onValueChange?: (next: string) => void
  readonly onChange?: () => void
}) {
  const [localValue, setLocalValue] = useState(value ?? "")
  const current = value !== undefined ? value : localValue
  const currentRef = useRef(current)
  currentRef.current = current
  useFormFieldRegistration([name, label], rules, () => currentRef.current)

  const handleChange = (next: string) => {
    setLocalValue(next)
    onValueChange?.(next)
    onChange?.()
  }

  return (
    <label className="flex flex-col gap-1.5">
      {label ? <span className="text-caption font-medium text-secondary">{label}</span> : null}
      {multiline ? (
        <textarea
          rows={3}
          value={current}
          placeholder={placeholder}
          onChange={(e) => handleChange(e.target.value)}
          className="viz-field py-2"
        />
      ) : (
        <input
          type={inputType}
          value={current}
          placeholder={placeholder}
          onChange={(e) => handleChange(e.target.value)}
          className="viz-field h-9"
        />
      )}
    </label>
  )
}

export function VisualActionBar({
  align = "end",
  children,
}: {
  readonly align?: "start" | "end" | "between"
  readonly children?: ReactNode
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 pt-1",
        align === "end" ? "justify-end" : align === "between" ? "justify-between" : "justify-start",
      )}
    >
      {children}
    </div>
  )
}

export function VisualButton({
  label,
  variant = "secondary",
  size = "sm",
  disabled = false,
  loading = false,
  onPress,
}: {
  readonly label: string
  readonly variant?: "primary" | "secondary" | "ghost" | "danger"
  readonly size?: "sm" | "md"
  readonly disabled?: boolean
  readonly loading?: boolean
  readonly onPress?: () => void
}) {
  return (
    <motion.button
      type="button"
      disabled={disabled || loading}
      onClick={onPress}
      whileTap={{ scale: 0.97 }}
      className={buttonClass(
        variant === "ghost" ? "quiet" : variant,
        size === "md" ? "md" : "default",
        cn(
          "rounded-[var(--viz-radius-control,8px)] whitespace-normal",
          variant === "secondary" && "border border-hairline shadow-[var(--yk-edge-top)]",
          variant === "danger" && "bg-[var(--yk-tint-orange-soft)] text-tint-orange hover:bg-[color-mix(in_srgb,var(--yk-tint-orange)_22%,transparent)]",
        ),
      )}
    >
      {loading ? <AppIcon icon={Loading03Icon} className="size-3.5 animate-spin" aria-hidden="true" /> : null}
      <span>{label}</span>
    </motion.button>
  )
}
