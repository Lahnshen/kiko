import { buttonClass } from "~/components/ui/button"
import { prefersReducedMotion } from "~/lib/motion"
import {
  VisualSurfaceLayer,
  tonePillClasses,
  useVisualSurfaceDepth,
} from "./layout"
import { ArrowLeft01Icon, ArrowRight01Icon, ArrowUpRight01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  FormNameContext,
  FormValidationContext,
  parseRules,
  useCreateFormValidation,
  useFormName,
  useFormValidation,
  useIsStreaming,
  useSetFieldValue,
  useTriggerAction,
} from "@openuidev/react-lang"
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { cn } from "~/lib/utils"

type TriggeredAction = Parameters<ReturnType<typeof useTriggerAction>>[2]

/**
 * Registers a form field with the nearest VisualForm's validation context so
 * `validateForm()` on submit actually checks this field's `rules`. Registers
 * under both the field name and label (FormControl looks errors up by label).
 */
export function useFormFieldRegistration(
  keys: readonly (string | undefined)[],
  rules: string | undefined,
  getValue: () => unknown,
): void {
  const validation = useFormValidation()
  const getValueRef = useRef(getValue)
  getValueRef.current = getValue
  const keySig = keys.filter((k): k is string => Boolean(k)).join("\u0000")
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- registers the field with the form validation registry until unmount
  useEffect(() => {
    const keyList = keySig ? keySig.split("\u0000") : []
    if (!validation?.registerField || keyList.length === 0) return
    let parsedRules: ReturnType<typeof parseRules> = []
    if (rules) {
      try {
        parsedRules = parseRules(rules)
      } catch {
        parsedRules = []
      }
    }
    for (const key of keyList) {
      validation.registerField(key, parsedRules, () => getValueRef.current())
    }
    return () => {
      for (const key of keyList) validation.unregisterField?.(key)
    }
  }, [validation, keySig, rules])
}

export { VisualSectionHeader as VisualCardHeader } from "./layout"

export function VisualCarousel({
  title,
  itemWidth = "md",
  children,
}: {
  readonly title?: string
  readonly itemWidth?: "sm" | "md" | "lg"
  readonly children?: ReactNode
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const slide = (dir: -1 | 1) => {
    const el = scrollerRef.current
    if (!el) return
    const item = el.firstElementChild
    if (!item) return
    const step = item.clientWidth + parseFloat(getComputedStyle(el).columnGap)
    el.scrollBy({ left: dir * step, behavior: prefersReducedMotion() ? "instant" : "smooth" })
  }
  const widthClass =
    itemWidth === "sm"
      ? "[&>*]:w-52 [&>*]:shrink-0"
      : itemWidth === "lg"
        ? "[&>*]:w-80 [&>*]:shrink-0"
        : "[&>*]:w-64 [&>*]:shrink-0"

  return (
    <VisualSurfaceLayer>
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          {title ? (
            <div className="text-heading font-medium text-primary">{title}</div>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label="Previous items"
              onClick={() => slide(-1)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--viz-radius-control,8px)] border border-hairline bg-[var(--viz-surface-block)] text-secondary transition-colors duration-fast hover:border-line hover:bg-raised hover:text-primary"
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label="Next items"
              onClick={() => slide(1)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--viz-radius-control,8px)] border border-hairline bg-[var(--viz-surface-block)] text-secondary transition-colors duration-fast hover:border-line hover:bg-raised hover:text-primary"
            >
              <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
            </button>
          </div>
        </div>
        <div
          ref={scrollerRef}
          className={cn(
            "flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&>*]:max-w-full [&>*]:snap-start",
            widthClass,
          )}
        >
          {children}
        </div>
      </div>
    </VisualSurfaceLayer>
  )
}

export function VisualListBlock({
  title,
  items,
  compact = false,
}: {
  readonly title?: string
  readonly items: readonly {
    readonly title?: string
    readonly name?: string
    readonly label?: string
    readonly subtitle?: string
    readonly description?: string
    readonly meta?: string
    readonly badge?: string
    readonly enabled?: boolean
    readonly tone?: string
    readonly url?: string
    readonly action?: TriggeredAction
  }[]
  readonly compact?: boolean
}) {
  const triggerAction = useTriggerAction()
  const safeItems = Array.isArray(items) ? items : []
  return (
    <div className="viz-block flex flex-col overflow-hidden">
      {title ? (
        <div className="border-b border-hairline px-3.5 py-2.5 text-heading font-medium text-primary">
          {title}
        </div>
      ) : null}
      <div className="divide-y divide-hairline">
        {safeItems.map((item, idx) => {
          const displayTitle = item.title ?? item.name ?? item.label ?? ""
          const displaySubtitle = item.subtitle ?? item.description
          const displayBadge =
            item.badge ??
            (typeof item.enabled === "boolean" ? (item.enabled ? "on" : "off") : undefined)
          const clickable = Boolean(item.action || item.url)
          const content = (
            <>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  {displayTitle ? (
                    <span className="text-body font-medium text-primary">{displayTitle}</span>
                  ) : null}
                  {displayBadge ? (
                    <span
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-2xs font-medium",
                        tonePillClasses(item.tone),
                      )}
                    >
                      {displayBadge}
                    </span>
                  ) : null}
                </div>
                {displaySubtitle ? (
                  <div className="mt-0.5 text-footnote text-secondary">{displaySubtitle}</div>
                ) : null}
              </div>
              {item.meta ? (
                <span className="shrink-0 text-caption tabular-nums text-muted">{item.meta}</span>
              ) : null}
              {item.url ? <AppIcon icon={ArrowUpRight01Icon} className="size-3.5 shrink-0 text-muted" /> : null}
            </>
          )
          const rowClass = cn(
            "flex w-full items-center gap-3 px-3.5 text-left transition-colors duration-fast",
            compact ? "py-2" : "py-2.5",
            clickable && "cursor-pointer hover:bg-hover",
          )
          if (item.url && !item.action) {
            return (
              <a
                key={idx}
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(rowClass, "no-underline")}
              >
                {content}
              </a>
            )
          }
          if (item.action) {
            return (
              <button
                key={idx}
                type="button"
                onClick={() => void triggerAction(displayTitle, undefined, item.action)}
                className={rowClass}
              >
                {content}
              </button>
            )
          }
          return (
            <div key={idx} className={rowClass}>
              {content}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function VisualImageCard({
  src,
  alt,
  caption,
  aspect = "auto",
}: {
  readonly src: string
  readonly alt: string
  readonly caption?: string
  readonly aspect?: "auto" | "16:9" | "4:3" | "1:1"
}) {
  const aspectClass =
    aspect === "16:9"
      ? "aspect-video"
      : aspect === "4:3"
        ? "aspect-[4/3]"
        : aspect === "1:1"
          ? "aspect-square"
          : ""
  return (
    <figure className="viz-block m-0 overflow-hidden">
      <img
        src={src}
        alt={alt}
        loading="lazy"
        className={cn("block w-full bg-field object-cover", aspectClass || "max-h-80")}
      />
      {caption ? (
        <figcaption className="border-t border-hairline px-3.5 py-2 text-caption text-secondary">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  )
}

export function VisualForm({
  name,
  title,
  description,
  submitLabel = "Submit",
  action,
  children,
}: {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly submitLabel?: string
  readonly action?: TriggeredAction
  readonly children?: ReactNode
}) {
  const validation = useCreateFormValidation()
  const triggerAction = useTriggerAction()
  const isStreaming = useIsStreaming()
  const depth = useVisualSurfaceDepth()
  const isNested = depth > 0

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isStreaming) return
    if (!validation.validateForm()) return
    void triggerAction(title ? `Submitted ${title}` : `Submitted ${name}`, name, action)
  }

  return (
    <FormNameContext.Provider value={name}>
      <FormValidationContext.Provider value={validation}>
        <VisualSurfaceLayer>
          <form
            onSubmit={handleSubmit}
            className={cn("flex flex-col gap-4", isNested && "viz-block p-4")}
          >
            {title || description ? (
              <div className="border-b border-hairline pb-3">
                {title ? (
                  <div className="text-heading font-medium text-primary">
                    {title}
                  </div>
                ) : null}
                {description ? (
                  <div className="mt-0.5 text-footnote text-secondary">{description}</div>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-col gap-3.5">{children}</div>
            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={isStreaming}
                className={buttonClass("primary", "md", "rounded-[var(--viz-radius-control,8px)]")}
              >
                {submitLabel}
              </button>
            </div>
          </form>
        </VisualSurfaceLayer>
      </FormValidationContext.Provider>
    </FormNameContext.Provider>
  )
}

export function VisualFormControl({
  label,
  hint,
  required,
  children,
}: {
  readonly label: string
  readonly hint?: string
  readonly required?: boolean
  readonly children?: ReactNode
}) {
  const validation = useFormValidation()
  const fieldError = validation?.getFieldError(label)
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-caption font-medium text-secondary">
        {label}
        {required ? <span className="ms-0.5 text-[var(--yk-a-300)]">*</span> : null}
      </label>
      {children}
      {fieldError ? (
        <span className="text-caption text-tint-orange">{fieldError}</span>
      ) : hint ? (
        <span className="text-caption text-muted">{hint}</span>
      ) : null}
    </div>
  )
}

export function VisualTextArea({
  name,
  label,
  value,
  placeholder,
  rows = 3,
  rules,
  onValueChange,
}: {
  readonly name?: string
  readonly label?: string
  readonly value?: string
  readonly placeholder?: string
  readonly rows?: number
  readonly rules?: string
  readonly onValueChange?: (next: string) => void
}) {
  const id = useId()
  const formName = useFormName()
  const setFieldValue = useSetFieldValue()
  const [local, setLocal] = useState(value ?? "")
  const current = value !== undefined ? value : local
  const currentRef = useRef(current)
  currentRef.current = current
  useFormFieldRegistration([name, label], rules, () => currentRef.current)

  const handleChange = (next: string) => {
    setLocal(next)
    onValueChange?.(next)
    if (formName && (name || label)) {
      setFieldValue(formName, "TextArea", name || label || "textarea", next, false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      {label ? (
        <label htmlFor={id} className="text-caption font-medium text-secondary">
          {label}
        </label>
      ) : null}
      <textarea
        id={id}
        rows={rows}
        style={{ minHeight: `calc(${rows}lh + 1rem)` }}
        value={current}
        placeholder={placeholder}
        onChange={(e) => handleChange(e.target.value)}
        className="viz-field w-full py-2"
      />
    </div>
  )
}

export function VisualDatePicker({
  name,
  label,
  value,
  min,
  max,
  rules,
  onValueChange,
}: {
  readonly name?: string
  readonly label?: string
  readonly value?: string
  readonly min?: string
  readonly max?: string
  readonly rules?: string
  readonly onValueChange?: (next: string) => void
}) {
  const id = useId()
  const formName = useFormName()
  const setFieldValue = useSetFieldValue()
  const [local, setLocal] = useState(value ?? "")
  const current = value !== undefined ? value : local
  const currentRef = useRef(current)
  currentRef.current = current
  useFormFieldRegistration([name, label], rules, () => currentRef.current)

  const handleChange = (next: string) => {
    setLocal(next)
    onValueChange?.(next)
    if (formName && (name || label)) {
      setFieldValue(formName, "DatePicker", name || label || "date", next, false)
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {label ? (
        <label htmlFor={id} className="text-caption font-medium text-secondary">
          {label}
        </label>
      ) : null}
      <input
        id={id}
        type="date"
        value={current}
        min={min}
        max={max}
        onChange={(e) => handleChange(e.target.value)}
        className="viz-field h-9 w-full"
      />
    </div>
  )
}

export function VisualRadioGroup({
  name,
  label,
  options,
  value,
  rules,
  onValueChange,
}: {
  readonly name?: string
  readonly label?: string
  readonly options: readonly { readonly value: string; readonly label: string; readonly description?: string }[]
  readonly value?: string
  readonly rules?: string
  readonly onValueChange?: (next: string) => void
}) {
  const formName = useFormName()
  const setFieldValue = useSetFieldValue()
  const [local, setLocal] = useState(value ?? "")
  const current = value !== undefined ? value : local
  const currentRef = useRef(current)
  currentRef.current = current
  useFormFieldRegistration([name, label], rules, () => currentRef.current)
  const safeOptions = Array.isArray(options) ? options : []

  const select = (next: string) => {
    setLocal(next)
    onValueChange?.(next)
    if (formName && (name || label)) {
      setFieldValue(formName, "RadioGroup", name || label || "radio", next, false)
    }
  }

  return (
    <div role="radiogroup" aria-label={label} className="flex flex-col gap-1.5">
      {label ? <span className="text-caption font-medium text-secondary">{label}</span> : null}
      <div className="flex flex-col gap-1">
        {safeOptions.map((opt) => {
          const checked = current === opt.value
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={checked}
              onClick={() => select(opt.value)}
              className={cn(
                "flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--viz-radius-control,8px)] border px-3 py-2 text-left transition-colors duration-fast",
                checked
                  ? "border-[color-mix(in_srgb,var(--yk-a-300)_42%,transparent)] bg-[var(--yk-accent-faint)]"
                  : "border-hairline bg-[var(--viz-surface-tile,var(--yk-bg-field))] hover:border-line",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-fast",
                  checked
                    ? "border-[var(--yk-a-300)] bg-[var(--yk-a-400)]"
                    : "border-strong bg-transparent",
                )}
              >
                {checked ? <span className="size-1.5 rounded-full bg-white" /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-primary">{opt.label}</span>
                {opt.description ? (
                  <span className="mt-0.5 block text-caption text-secondary">{opt.description}</span>
                ) : null}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function VisualCheckBoxGroup({
  name,
  label,
  options,
  value,
  rules,
  onValueChange,
}: {
  readonly name?: string
  readonly label?: string
  readonly options: readonly { readonly value: string; readonly label: string; readonly description?: string }[]
  readonly value?: readonly string[]
  readonly rules?: string
  readonly onValueChange?: (next: string[]) => void
}) {
  const formName = useFormName()
  const setFieldValue = useSetFieldValue()
  const [local, setLocal] = useState<string[]>(Array.isArray(value) ? [...value] : [])
  const current = Array.isArray(value) ? value : local
  const currentRef = useRef(current)
  currentRef.current = current
  useFormFieldRegistration([name, label], rules, () => currentRef.current)
  const safeOptions = Array.isArray(options) ? options : []

  const toggle = (optValue: string) => {
    const exists = current.includes(optValue)
    const next = exists ? current.filter((v) => v !== optValue) : [...current, optValue]
    setLocal(next)
    onValueChange?.(next)
    if (formName && (name || label)) {
      setFieldValue(formName, "CheckBoxGroup", name || label || "checkboxes", next, false)
    }
  }

  return (
    <div role="group" aria-label={label} className="flex flex-col gap-1.5">
      {label ? <span className="text-caption font-medium text-secondary">{label}</span> : null}
      <div className="flex flex-col gap-1">
        {safeOptions.map((opt) => {
          const checked = current.includes(opt.value)
          return (
            <button
              key={opt.value}
              type="button"
              role="checkbox"
              aria-checked={checked}
              onClick={() => toggle(opt.value)}
              className={cn(
                "flex w-full cursor-pointer items-start gap-2.5 rounded-[var(--viz-radius-control,8px)] border px-3 py-2 text-left transition-colors duration-fast",
                checked
                  ? "border-[color-mix(in_srgb,var(--yk-a-300)_42%,transparent)] bg-[var(--yk-accent-faint)]"
                  : "border-hairline bg-[var(--viz-surface-tile,var(--yk-bg-field))] hover:border-line",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors duration-fast",
                  checked
                    ? "border-transparent bg-[var(--yk-a-400)] text-white"
                    : "border-strong bg-transparent",
                )}
              >
                {checked ? <AppIcon icon={Tick02Icon} className="size-3 stroke-[2.6]" /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-primary">{opt.label}</span>
                {opt.description ? (
                  <span className="mt-0.5 block text-caption text-secondary">{opt.description}</span>
                ) : null}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function VisualFollowUpBlock({
  title,
  items,
}: {
  readonly title?: string
  readonly items: readonly (string | { readonly label: string; readonly prompt?: string })[]
}) {
  const triggerAction = useTriggerAction()
  const isStreaming = useIsStreaming()
  const safeItems = Array.isArray(items) ? items : []
  if (safeItems.length === 0) return null

  return (
    <div className="flex flex-col gap-2 border-t border-hairline pt-3">
      {title ? <div className="text-caption font-medium text-muted">{title}</div> : null}
      <div className="flex flex-wrap items-center gap-2">
        {safeItems.map((raw, idx) => {
          const label = typeof raw === "string" ? raw : raw.label
          const prompt = typeof raw === "string" ? raw : (raw.prompt ?? raw.label)
          return (
            <button
              key={`${label}-${idx}`}
              type="button"
              disabled={isStreaming}
              onClick={() =>
                void triggerAction(prompt, undefined, { type: "continue_conversation" })
              }
              className="group/follow inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-[var(--viz-surface-tile,var(--yk-bg-field))] px-3 py-1.5 text-left text-footnote font-medium text-secondary transition-colors duration-fast hover:border-line hover:bg-raised hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>{label}</span>
              <AppIcon
                icon={ArrowRight01Icon}
                className="size-3.5 shrink-0 text-muted transition-transform duration-fast group-hover/follow:translate-x-0.5 group-hover/follow:text-primary"
                aria-hidden="true"
              />
            </button>
          )
        })}
      </div>
    </div>
  )
}
