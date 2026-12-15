import {
  BubbleChatQuestionIcon,
  CodeIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons"
import type {
  ScriptInterruptDecision,
  ScriptRunStatus,
  ScriptRunView,
} from "@kiko/protocol"
export { selectActiveScriptRun } from "./script-selection"
import { memo, useCallback, useMemo, useState, type FormEvent } from "react"
import {
  ComposerBannerActions,
  ComposerBannerAttachment,
  ComposerBannerBody,
  ComposerBannerContent,
  ComposerBannerIcon,
  ComposerBannerRoot,
  ComposerBannerRow,
  ComposerBannerScroll,
} from "~/components/chat/composer-banner"
import { Button } from "~/components/ui/button"
import {
  Badge,
  Checkbox,
  Input,
  Select,
  Textarea,
  type BadgeVariant,
} from "~/components/ui/controls"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"

export interface ScriptInputFieldSpec {
  readonly name: string
  readonly label: string
  readonly description?: string
  readonly type: "string" | "number" | "integer" | "boolean" | "enum" | "textarea"
  readonly required: boolean
  readonly enumValues?: readonly string[]
  readonly defaultValue?: unknown
  readonly placeholder?: string
}

export interface ScriptResolveSubmission {
  readonly runId: string
  readonly decision: ScriptInterruptDecision
  readonly values?: Record<string, unknown>
}

export interface ScriptApprovalCardProps {
  readonly run: ScriptRunView
  readonly disabled?: boolean
  readonly isSubmitting?: boolean
  readonly onResolve: (submission: ScriptResolveSubmission) => void | Promise<unknown>
  readonly onCancel?: (runId: string) => void | Promise<unknown>
}

const STATUS_META: Record<
  ScriptRunStatus,
  { readonly label: string; readonly badge: BadgeVariant }
> = {
  running: { label: "Running", badge: "accent" },
  yielded: { label: "Resuming slice", badge: "accent" },
  waiting_approval: { label: "Waiting for approval", badge: "warning" },
  waiting_input: { label: "Input needed", badge: "accent" },
  completed: { label: "Completed", badge: "success" },
  failed: { label: "Failed", badge: "danger" },
  cancelled: { label: "Cancelled", badge: "secondary" },
}

export function formatScriptStatusLabel(status: ScriptRunStatus): string {
  return STATUS_META[status].label
}

function humanizeKey(key: string): string {
  const spaced = key.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2")
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/**
 * Extract typed form fields from a JSON-Schema-like object passed to `kiko.askInput(prompt, schema)`.
 * Returns an empty array for free-form prompts without object `properties`.
 */
export function extractSchemaFields(
  schema: Readonly<Record<string, unknown>> | undefined,
): readonly ScriptInputFieldSpec[] {
  if (!schema || typeof schema !== "object") return []
  const rawProps = schema.properties
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return []
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  )

  const fields: ScriptInputFieldSpec[] = []
  for (const [name, rawDef] of Object.entries(rawProps as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue
    const def = rawDef as Record<string, unknown>
    const enumValues = Array.isArray(def.enum)
      ? def.enum.filter((v): v is string => typeof v === "string")
      : undefined
    const rawType = typeof def.type === "string" ? def.type : "string"
    const format = typeof def.format === "string" ? def.format : undefined
    let type: ScriptInputFieldSpec["type"] = "string"
    if (enumValues && enumValues.length > 0) {
      type = "enum"
    } else if (rawType === "boolean") {
      type = "boolean"
    } else if (rawType === "integer") {
      type = "integer"
    } else if (rawType === "number") {
      type = "number"
    } else if (format === "textarea" || def.multiline === true) {
      type = "textarea"
    }

    fields.push({
      name,
      label: typeof def.title === "string" && def.title.trim() ? def.title : humanizeKey(name),
      ...(typeof def.description === "string" && def.description.trim()
        ? { description: def.description }
        : {}),
      type,
      required: requiredSet.has(name),
      ...(enumValues && enumValues.length > 0 ? { enumValues } : {}),
      ...(def.default !== undefined ? { defaultValue: def.default } : {}),
      ...(typeof def.placeholder === "string" ? { placeholder: def.placeholder } : {}),
    })
  }
  return fields
}

export function buildInitialFormState(
  fields: readonly ScriptInputFieldSpec[],
): Record<string, string | boolean> {
  const state: Record<string, string | boolean> = {}
  for (const field of fields) {
    if (field.type === "boolean") {
      state[field.name] = Boolean(field.defaultValue)
    } else if (field.type === "enum") {
      state[field.name] =
        typeof field.defaultValue === "string"
          ? field.defaultValue
          : (field.enumValues?.[0] ?? "")
    } else {
      state[field.name] =
        field.defaultValue === undefined || field.defaultValue === null
          ? ""
          : String(field.defaultValue)
    }
  }
  return state
}

export function coerceFormValues(
  fields: readonly ScriptInputFieldSpec[],
  draft: Readonly<Record<string, string | boolean>>,
): { readonly ok: true; readonly values: Record<string, unknown> } | { readonly ok: false; readonly missing: readonly string[] } {
  const values: Record<string, unknown> = {}
  const missing: string[] = []
  for (const field of fields) {
    const raw = draft[field.name]
    if (field.type === "boolean") {
      values[field.name] = Boolean(raw)
      continue
    }
    const text = typeof raw === "string" ? raw.trim() : ""
    if (field.required && text === "") {
      missing.push(field.label)
      continue
    }
    if (text === "") continue
    if (field.type === "integer") {
      const parsed = Number.parseInt(text, 10)
      if (!Number.isFinite(parsed)) {
        missing.push(field.label)
        continue
      }
      values[field.name] = parsed
    } else if (field.type === "number") {
      const parsed = Number(text)
      if (!Number.isFinite(parsed)) {
        missing.push(field.label)
        continue
      }
      values[field.name] = parsed
    } else {
      values[field.name] = text
    }
  }
  if (missing.length > 0) return { ok: false, missing }
  return { ok: true, values }
}

function formatArgsPreview(args: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!args || Object.keys(args).length === 0) return null
  try {
    const json = JSON.stringify(args, null, 2)
    return json.length > 600 ? `${json.slice(0, 600)}…` : json
  } catch {
    return null
  }
}

export const ScriptApprovalCard = memo(function ScriptApprovalCard({
  run,
  disabled = false,
  isSubmitting = false,
  onResolve,
  onCancel,
}: ScriptApprovalCardProps) {
  const interrupt = run.pendingInterrupt
  const statusMeta = STATUS_META[run.status]
  const fields = useMemo(
    () => (interrupt?.kind === "input" ? extractSchemaFields(interrupt.schema) : []),
    [interrupt],
  )

  const interruptKey = `${run.id}:${interrupt?.seq ?? -1}:${interrupt?.kind ?? "none"}`
  const [trackedKey, setTrackedKey] = useState(interruptKey)
  const [formDraft, setFormDraft] = useState<Record<string, string | boolean>>(() =>
    buildInitialFormState(fields),
  )
  const [freeformAnswer, setFreeformAnswer] = useState("")
  const [validationError, setValidationError] = useState<string | null>(null)
  const [argsExpanded, setArgsExpanded] = useState(false)

  if (trackedKey !== interruptKey) {
    setTrackedKey(interruptKey)
    setFormDraft(buildInitialFormState(fields))
    setFreeformAnswer("")
    setValidationError(null)
    setArgsExpanded(false)
  }

  const busy = disabled || isSubmitting

  const handleApprovalAction = useCallback(
    (decision: "approve" | "approve_all" | "deny") => {
      if (busy) return
      void onResolve({
        runId: run.id,
        decision,
      })
    },
    [busy, onResolve, run.id],
  )

  const handleInputSubmit = useCallback(
    (event?: FormEvent) => {
      event?.preventDefault()
      if (busy) return
      if (fields.length > 0) {
        const coerced = coerceFormValues(fields, formDraft)
        if (!coerced.ok) {
          setValidationError(`Please complete: ${coerced.missing.join(", ")}`)
          return
        }
        setValidationError(null)
        void onResolve({
          runId: run.id,
          decision: "submit",
          values: coerced.values,
        })
        return
      }
      const trimmed = freeformAnswer.trim()
      if (!trimmed) {
        setValidationError("Please enter a response before submitting.")
        return
      }
      setValidationError(null)
      void onResolve({
        runId: run.id,
        decision: "submit",
        values: { value: trimmed },
      })
    },
    [busy, fields, formDraft, freeformAnswer, onResolve, run.id],
  )

  if (run.status === "waiting_approval" && interrupt?.kind === "approval") {
    const argsPreview = formatArgsPreview(interrupt.args)
    return (
      <ComposerBannerAttachment>
        <ComposerBannerRoot
          variant="warning"
          density="comfortable"
          data-chat-composer-top-drawer="true"
          data-script-card="approval"
          data-script-run-id={run.id}
        >
          <ComposerBannerRow layout="approval">
            <ComposerBannerIcon>
              <AppIcon icon={Shield01Icon} size={24} aria-hidden="true" />
            </ComposerBannerIcon>
            <ComposerBannerContent className="flex-col items-start gap-1 py-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="min-w-0 font-medium text-primary select-text wrap-anywhere">
                  {interrupt.title}
                </span>
                <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>
              </div>
              <span className="min-w-0 text-caption text-secondary select-text wrap-anywhere">
                Script: {run.purpose}
              </span>
              {interrupt.details ? (
                <span className="min-w-0 text-footnote text-secondary select-text wrap-anywhere">
                  {interrupt.details}
                </span>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                {interrupt.toolKey ? (
                  <code className="rounded-sm bg-fill-secondary px-1.5 py-0.5 font-mono text-caption text-primary">
                    {interrupt.toolKey}
                  </code>
                ) : null}
                {argsPreview ? (
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-caption text-secondary underline decoration-dotted underline-offset-2 hover:text-primary"
                    onClick={() => setArgsExpanded((prev) => !prev)}
                  >
                    {argsExpanded ? "Hide details" : "Show details"}
                  </button>
                ) : null}
              </div>
              {argsPreview && argsExpanded ? (
                <pre className="mt-1 max-h-36 w-full overflow-auto rounded-md bg-fill-secondary px-2.5 py-1.5 font-mono text-caption text-primary select-text">
                  {argsPreview}
                </pre>
              ) : null}
            </ComposerBannerContent>
            <ComposerBannerActions>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={busy}
                onClick={() => handleApprovalAction("deny")}
              >
                Deny
              </Button>
              {interrupt.toolKey ? (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={busy}
                  title={`Approve all ${interrupt.toolKey} calls in this script run`}
                  onClick={() => handleApprovalAction("approve_all")}
                >
                  Approve All
                </Button>
              ) : null}
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={busy}
                onClick={() => handleApprovalAction("approve")}
              >
                Approve
              </Button>
            </ComposerBannerActions>
          </ComposerBannerRow>
        </ComposerBannerRoot>
      </ComposerBannerAttachment>
    )
  }

  if (run.status === "waiting_input" && interrupt?.kind === "input") {
    return (
      <ComposerBannerAttachment>
        <ComposerBannerRoot
          variant="info"
          density="comfortable"
          data-chat-composer-top-drawer="true"
          data-script-card="input"
          data-script-run-id={run.id}
        >
          <ComposerBannerRow layout="inline">
            <ComposerBannerIcon>
              <AppIcon icon={BubbleChatQuestionIcon} className="size-4 text-accent" aria-hidden="true" />
            </ComposerBannerIcon>
            <ComposerBannerContent className="flex-wrap items-center gap-1.5">
              <span className="min-w-0 font-medium text-primary select-text wrap-anywhere">
                {interrupt.prompt}
              </span>
              <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>
            </ComposerBannerContent>
          </ComposerBannerRow>
          <ComposerBannerScroll>
            <ComposerBannerBody className="pe-3 pb-1.5">
              <p className="mb-2 text-caption text-secondary select-text wrap-anywhere">
                Script: {run.purpose}
              </p>
              <form className="flex flex-col gap-2.5" onSubmit={handleInputSubmit}>
                {fields.length > 0 ? (
                  fields.map((field) => {
                    const fieldId = `script-input-${run.id}-${field.name}`
                    if (field.type === "boolean") {
                      return (
                        <label
                          key={field.name}
                          htmlFor={fieldId}
                          className="flex cursor-pointer items-center gap-2 text-footnote text-primary"
                        >
                          <Checkbox
                            id={fieldId}
                            checked={Boolean(formDraft[field.name])}
                            disabled={busy}
                            onCheckedChange={(checked) =>
                              setFormDraft((prev) => ({ ...prev, [field.name]: Boolean(checked) }))
                            }
                          />
                          <span className="min-w-0">{field.label}</span>
                          {field.description ? (
                            <span className="text-caption text-secondary">{field.description}</span>
                          ) : null}
                        </label>
                      )
                    }
                    return (
                      <div key={field.name} className="flex flex-col gap-1">
                        <label
                          htmlFor={fieldId}
                          className="text-caption font-medium text-primary"
                        >
                          {field.label}
                          {field.required ? (
                            <span className="ms-0.5 text-warning" aria-hidden="true">
                              *
                            </span>
                          ) : null}
                        </label>
                        {field.description ? (
                          <span className="text-caption text-secondary">{field.description}</span>
                        ) : null}
                        {field.type === "enum" && field.enumValues ? (
                          <Select
                            name={field.name}
                            label={field.label}
                            disabled={busy}
                            value={String(formDraft[field.name] ?? "")}
                            options={field.enumValues.map((value) => ({ value, label: value }))}
                            onValueChange={(next) =>
                              setFormDraft((prev) => ({ ...prev, [field.name]: next }))
                            }
                          />
                        ) : field.type === "textarea" ? (
                          <Textarea
                            id={fieldId}
                            name={field.name}
                            rows={3}
                            disabled={busy}
                            required={field.required}
                            placeholder={field.placeholder ?? field.description ?? ""}
                            value={String(formDraft[field.name] ?? "")}
                            onChange={(e) =>
                              setFormDraft((prev) => ({ ...prev, [field.name]: e.target.value }))
                            }
                          />
                        ) : (
                          <Input
                            id={fieldId}
                            name={field.name}
                            type={field.type === "number" || field.type === "integer" ? "number" : "text"}
                            step={field.type === "integer" ? "1" : "any"}
                            disabled={busy}
                            required={field.required}
                            placeholder={field.placeholder ?? field.description ?? ""}
                            value={String(formDraft[field.name] ?? "")}
                            onChange={(e) =>
                              setFormDraft((prev) => ({ ...prev, [field.name]: e.target.value }))
                            }
                          />
                        )}
                      </div>
                    )
                  })
                ) : (
                  <Input
                    aria-label={interrupt.prompt}
                    disabled={busy}
                    placeholder="Type your response…"
                    value={freeformAnswer}
                    onChange={(e) => setFreeformAnswer(e.target.value)}
                  />
                )}
                {validationError ? (
                  <p role="alert" className="text-caption text-danger">
                    {validationError}
                  </p>
                ) : null}
                <div className="flex items-center justify-end gap-1.5 pt-0.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => handleApprovalAction("deny")}
                  >
                    Deny
                  </Button>
                  <Button type="submit" size="xs" variant="primary" disabled={busy}>
                    Submit
                  </Button>
                </div>
              </form>
            </ComposerBannerBody>
          </ComposerBannerScroll>
        </ComposerBannerRoot>
      </ComposerBannerAttachment>
    )
  }

  return (
    <ComposerBannerAttachment>
      <ComposerBannerRoot
        variant="default"
        density="default"
        data-chat-composer-top-drawer="true"
        data-script-card="status"
        data-script-run-id={run.id}
      >
        <ComposerBannerRow layout="inline">
          <ComposerBannerIcon>
            <AppIcon
              icon={CodeIcon}
              className={cn(
                "size-3.5 text-accent",
                (run.status === "running" || run.status === "yielded") && "animate-pulse",
              )}
              aria-hidden="true"
            />
          </ComposerBannerIcon>
          <ComposerBannerContent className="gap-1.5">
            <span className="min-w-0 truncate font-medium text-primary">{run.purpose}</span>
            <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>
            {run.trustedTools.length > 0 ? (
              <span className="shrink-0 text-caption text-secondary tabular-nums">
                {run.trustedTools.length} trusted
              </span>
            ) : null}
          </ComposerBannerContent>
          {onCancel && (run.status === "running" || run.status === "yielded") ? (
            <ComposerBannerActions>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={busy}
                onClick={() => void onCancel(run.id)}
              >
                Cancel
              </Button>
            </ComposerBannerActions>
          ) : null}
        </ComposerBannerRow>
      </ComposerBannerRoot>
    </ComposerBannerAttachment>
  )
})
