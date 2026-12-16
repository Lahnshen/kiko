import { ArrowLeft01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEventHandler,
} from "react"
import type { PendingQuestion } from "@kiko/client/tock/turnItems"
import {
  derivePendingUserInputProgress,
  type PendingUserInputProgress,
} from "@kiko/client/timeline/pendingUserInput"
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@kiko/client/state/pendingUserInput"
import { markdownProseDirection, textDirection } from "@kiko/client/timeline/textDirection"
import { ChatMarkdown } from "~/chat/markdown/ChatMarkdown"
import {
  ComposerBannerActions,
  ComposerBannerAttachment,
  ComposerBannerBody,
  ComposerBannerContent,
  ComposerBannerCount,
  ComposerBannerDismiss,
  ComposerBannerRoot,
  ComposerBannerScroll,
  ComposerBannerSeparator,
  ComposerBannerToggleIcon,
  composerBannerRowClass,
} from "~/components/chat/composer-banner"
import { Button } from "~/components/ui/button"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible"
import { Kbd } from "~/components/ui/controls"
import { cn } from "~/lib/utils"
import { answerAsk } from "~/state/app-store"
import { isRequestError, unless } from "~/lib/expected"

const NO_ANSWERS: Readonly<Record<string, PendingUserInputDraftAnswer>> = {}

const OVERLAY_SELECTORS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="lightbox"]',
  '[data-slot="menu-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="dialog-content"]',
  '[data-slot="dialog-popup"]',
  '[data-slot="select-content"]',
  "[data-composer-suggestions]",
].join(", ")

const overlayOpen = (): boolean =>
  typeof document !== "undefined" && document.querySelector(OVERLAY_SELECTORS) !== null

const isEditableFocused = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest("input, textarea, select, [contenteditable=true]") !== null)

/** Kiko focuses the composer on open, so an empty composer still takes 1-9 as picks; one holding a draft types them. */
const isEmptyComposer = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  target.closest("[data-chat-composer-form]") !== null &&
  (target.textContent ?? "").trim() === ""

/** Kiko's ask_owner reads one answer, or one "question: answer" line per question when several were asked. */
function askAnswerText(ask: PendingQuestion, answers: Record<string, unknown>): string {
  return ask.questions.length === 1
    ? [answers[ask.questions[0]!.id]].flat().join(", ")
    : ask.questions
        .map((question) => `${question.question}: ${[answers[question.id]].flat().join(", ")}`)
        .join("\n")
}

export interface PendingQuestionPrimaryActionsState {
  readonly questionIndex: number
  readonly isLastQuestion: boolean
  readonly canAdvance: boolean
  readonly isComplete: boolean
  readonly isResponding: boolean
  readonly onPrevious: () => void
  readonly onSubmit: () => void
}

export interface ComposerPendingUserInputPanelProps {
  readonly ask: PendingQuestion
  readonly disabled?: boolean
  readonly isResponding: boolean
  readonly answers: Record<string, PendingUserInputDraftAnswer>
  readonly questionIndex: number
  readonly onToggleOption: (questionId: string, optionValue: string) => void
  readonly onAdvance: () => void
  readonly onDismiss: () => void
}

export interface PendingQuestionController {
  readonly pendingQuestion: PendingQuestion | undefined
  readonly answers: Record<string, PendingUserInputDraftAnswer>
  readonly questionIndex: number
  readonly isResponding: boolean
  readonly progress: PendingUserInputProgress | null
  readonly placeholder: string | undefined
  readonly onToggleOption: (questionId: string, optionValue: string) => void
  readonly onAdvance: () => void
  readonly onPrevious: () => void
  readonly onDismiss: () => void
  readonly onComposerSubmit: (typedText: string) => boolean
  readonly panelProps: ComposerPendingUserInputPanelProps | null
  readonly primaryActions: PendingQuestionPrimaryActionsState | null
}

/**
 * Manages draft answers, multi-question navigation, composer placeholder, submit interception,
 * and primary action state for T3 Code's `ComposerPendingUserInputPanel`.
 */
export function usePendingQuestionController(
  sessionId: string,
  pendingQuestion: PendingQuestion | undefined,
  options?: { readonly disabled?: boolean },
): PendingQuestionController {
  const disabled = options?.disabled ?? false
  const requestId = pendingQuestion?.requestId ?? null

  const [trackedRequestId, setTrackedRequestId] = useState<string | null>(requestId)
  const [answers, setAnswers] = useState<Record<string, PendingUserInputDraftAnswer>>({})
  const [questionIndex, setQuestionIndex] = useState(0)
  const [isResponding, setIsResponding] = useState(false)

  if (trackedRequestId !== requestId) {
    setTrackedRequestId(requestId)
    setAnswers({})
    setQuestionIndex(0)
    setIsResponding(false)
  }

  const effectiveAnswers = trackedRequestId === requestId ? answers : NO_ANSWERS
  const effectiveQuestionIndex = trackedRequestId === requestId ? questionIndex : 0
  const effectiveResponding = trackedRequestId === requestId ? isResponding : false

  const progress = useMemo(
    () =>
      pendingQuestion
        ? derivePendingUserInputProgress(
            pendingQuestion.questions,
            effectiveAnswers,
            effectiveQuestionIndex,
          )
        : null,
    [effectiveAnswers, effectiveQuestionIndex, pendingQuestion],
  )

  const stateRef = useRef({
    sessionId,
    pendingQuestion,
    answers: effectiveAnswers,
    questionIndex: effectiveQuestionIndex,
    isResponding: effectiveResponding,
    disabled,
  })
  stateRef.current = {
    sessionId,
    pendingQuestion,
    answers: effectiveAnswers,
    questionIndex: effectiveQuestionIndex,
    isResponding: effectiveResponding,
    disabled,
  }

  const submitBuilt = useCallback(() => {
    const cur = stateRef.current
    if (!cur.pendingQuestion || cur.isResponding || cur.disabled) return
    const built = buildPendingUserInputAnswers(cur.pendingQuestion.questions, cur.answers)
    if (built === null) return
    setIsResponding(true)
    void answerAsk(cur.sessionId, askAnswerText(cur.pendingQuestion, built), {
      askId: cur.pendingQuestion.requestId,
    })
      .catch(unless(isRequestError))
      .finally(() => setIsResponding(false))
  }, [])

  const onToggleOption = useCallback((questionId: string, optionValue: string) => {
    const cur = stateRef.current
    const question = cur.pendingQuestion?.questions.find((q) => q.id === questionId)
    if (!question) return
    setAnswers((all) => ({
      ...all,
      [questionId]: togglePendingUserInputOptionSelection(question, all[questionId], optionValue),
    }))
  }, [])

  const onAdvance = useCallback(() => {
    const cur = stateRef.current
    if (!cur.pendingQuestion || cur.isResponding || cur.disabled) return
    const latest = derivePendingUserInputProgress(
      cur.pendingQuestion.questions,
      cur.answers,
      cur.questionIndex,
    )
    if (!latest.canAdvance) return
    if (latest.isLastQuestion) {
      submitBuilt()
    } else {
      setQuestionIndex(latest.questionIndex + 1)
    }
  }, [submitBuilt])

  const onPrevious = useCallback(() => {
    setQuestionIndex((index) => Math.max(0, index - 1))
  }, [])

  const onDismiss = useCallback(() => {
    const cur = stateRef.current
    if (!cur.pendingQuestion || cur.isResponding || cur.disabled) return
    setIsResponding(true)
    void answerAsk(cur.sessionId, "declined", { askId: cur.pendingQuestion.requestId })
      .catch(unless(isRequestError))
      .finally(() => setIsResponding(false))
  }, [])

  // A typed message is always sent as a message, never silently swallowed into the question.
  // An empty submit advances or submits the selected picks (returns true = handled).
  // A non-empty submit with picks made submits the picks via answerAsk and returns false so the message also sends.
  const onComposerSubmit = useCallback(
    (typedText: string): boolean => {
      const cur = stateRef.current
      if (!cur.pendingQuestion || cur.isResponding || cur.disabled) return false
      const latest = derivePendingUserInputProgress(
        cur.pendingQuestion.questions,
        cur.answers,
        cur.questionIndex,
      )
      if (!latest.activeQuestion) return false

      if (!typedText.trim()) {
        if (!latest.canAdvance) return false
        onAdvance()
        return true
      }

      const picked = cur.pendingQuestion.questions.filter(
        (question) =>
          (cur.answers[question.id]?.selectedOptionValues?.length ?? 0) > 0 ||
          (cur.answers[question.id]?.customAnswer ?? "").trim() !== "",
      )
      if (picked.length === 0) return false

      const partial = Object.fromEntries(
        cur.pendingQuestion.questions.map((question) => {
          const draft = cur.answers[question.id]
          const custom = (draft?.customAnswer ?? "").trim()
          const chosen = [...(draft?.selectedOptionValues ?? []), ...(custom ? [custom] : [])]
          return [question.id, chosen.length > 0 ? chosen : ["(no answer)"]]
        }),
      )
      setIsResponding(true)
      void answerAsk(cur.sessionId, askAnswerText(cur.pendingQuestion, partial), {
        askId: cur.pendingQuestion.requestId,
      })
        .catch(unless(isRequestError))
        .finally(() => setIsResponding(false))
      return false
    },
    [onAdvance],
  )

  const placeholder = useMemo(() => {
    if (!pendingQuestion || !progress?.activeQuestion) return undefined
    const active = progress.activeQuestion
    if (active.allowCustomAnswer === false) return "Choose an option above"
    if (active.options.length === 0) return "Type your answer"
    return "Type your own answer, or leave this blank to use the selected option"
  }, [pendingQuestion, progress])

  const panelProps = useMemo<ComposerPendingUserInputPanelProps | null>(() => {
    if (!pendingQuestion) return null
    return {
      ask: pendingQuestion,
      disabled,
      isResponding: effectiveResponding,
      answers: effectiveAnswers,
      questionIndex: effectiveQuestionIndex,
      onToggleOption,
      onAdvance,
      onDismiss,
    }
  }, [
    disabled,
    effectiveAnswers,
    effectiveQuestionIndex,
    effectiveResponding,
    onAdvance,
    onDismiss,
    onToggleOption,
    pendingQuestion,
  ])

  const primaryActions = useMemo<PendingQuestionPrimaryActionsState | null>(() => {
    if (!pendingQuestion || !progress) return null
    return {
      questionIndex: progress.questionIndex,
      isLastQuestion: progress.isLastQuestion,
      canAdvance: progress.canAdvance,
      isComplete: progress.isComplete,
      isResponding: effectiveResponding,
      onPrevious,
      onSubmit: onAdvance,
    }
  }, [effectiveResponding, onAdvance, onPrevious, pendingQuestion, progress])

  return {
    pendingQuestion,
    answers: effectiveAnswers,
    questionIndex: effectiveQuestionIndex,
    isResponding: effectiveResponding,
    progress,
    placeholder,
    onToggleOption,
    onAdvance,
    onPrevious,
    onDismiss,
    onComposerSubmit,
    panelProps,
    primaryActions,
  }
}

/**
 * 1:1 React port of T3 Code's `ComposerPendingUserInputPanel` + `apps/web/src/chat/cards/question-dock.tsx`.
 */
export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel(
  props: ComposerPendingUserInputPanelProps,
) {
  return (
    <ComposerBannerAttachment>
      <ComposerBannerRoot data-chat-composer-top-drawer="true" variant="info">
        <ComposerPendingUserInputCard key={props.ask.requestId} {...props} />
      </ComposerBannerRoot>
    </ComposerBannerAttachment>
  )
})

const AUTO_ADVANCE_DELAY_MS = 200

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  ask,
  disabled = false,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onDismiss,
}: ComposerPendingUserInputPanelProps) {
  const responseDisabled = disabled || isResponding
  const autoAdvanceTimerRef = useRef<number | null>(null)
  const advanceRef = useRef(onAdvance)
  advanceRef.current = onAdvance

  const [optimisticSingleSelect, setOptimisticSingleSelect] = useState<{
    readonly questionId: string
    readonly optionValue: string
  } | null>(null)
  const [collapsedQuestionId, setCollapsedQuestionId] = useState<string | null>(null)

  const progress = useMemo(
    () => derivePendingUserInputProgress(ask.questions, answers, questionIndex),
    [answers, ask.questions, questionIndex],
  )
  const activeQuestion = progress.activeQuestion
  const customAnswerActive = progress.customAnswer.trim().length > 0
  const isCollapsed = collapsedQuestionId !== null && collapsedQuestionId === activeQuestion?.id

  if (
    optimisticSingleSelect &&
    activeQuestion &&
    !activeQuestion.multiSelect &&
    (optimisticSingleSelect.questionId !== activeQuestion.id ||
      (!customAnswerActive &&
        progress.selectedOptionValues.includes(optimisticSingleSelect.optionValue)))
  ) {
    setOptimisticSingleSelect(null)
  }

  const clearAutoAdvance = useCallback(() => {
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current)
      autoAdvanceTimerRef.current = null
    }
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the auto-advance timer when the question changes or unmounts
  useEffect(() => {
    if (disabled || activeQuestion?.id === undefined) clearAutoAdvance()
    return clearAutoAdvance
  }, [activeQuestion?.id, clearAutoAdvance, disabled])

  const handleOptionSelection = useCallback(
    (questionId: string, optionValue: string) => {
      if (disabled || isResponding) return
      if (activeQuestion?.multiSelect) {
        onToggleOption(questionId, optionValue)
        return
      }
      setOptimisticSingleSelect({ questionId, optionValue })
      onToggleOption(questionId, optionValue)
      clearAutoAdvance()
      autoAdvanceTimerRef.current = window.setTimeout(() => {
        autoAdvanceTimerRef.current = null
        advanceRef.current()
      }, AUTO_ADVANCE_DELAY_MS)
    },
    [activeQuestion?.multiSelect, clearAutoAdvance, disabled, isResponding, onToggleOption],
  )

  const shortcutRef = useRef({
    activeQuestion,
    responseDisabled,
    isCollapsed,
    handleOptionSelection,
  })
  shortcutRef.current = {
    activeQuestion,
    responseDisabled,
    isCollapsed,
    handleOptionSelection,
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window number-key listener answers the active question
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const { activeQuestion: active, responseDisabled: blocked, isCollapsed: collapsed, handleOptionSelection: select } =
        shortcutRef.current
      if (!active || blocked || collapsed) return
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      if (isEditableFocused(target) && !isEmptyComposer(target)) return
      if (
        target instanceof HTMLElement &&
        target.closest(
          '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [role="combobox"], [data-slot$="-content"], [data-slot$="popup"]',
        )
      ) {
        return
      }
      if (overlayOpen()) return
      const digit = Number.parseInt(event.key, 10)
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return
      const option = active.options[digit - 1]
      if (!option) return
      event.preventDefault()
      if (event.repeat) return
      select(active.id, option.value ?? option.label)
    }

    // Capture phase so the pick lands before an empty focused composer types the digit.
    document.addEventListener("keydown", onKeyDown, true)
    return () => document.removeEventListener("keydown", onKeyDown, true)
  }, [])

  const promptDirection = useMemo(
    () =>
      markdownProseDirection(
        ask.questions
          .flatMap((question) => [
            question.header,
            question.question,
            ...question.options.flatMap((option) => [option.label, option.description ?? ""]),
          ])
          .join(" "),
      ),
    [ask.questions],
  )

  if (!activeQuestion) return null

  const questionTextAlign = promptDirection === "rtl" ? "text-right" : "text-left"

  return (
    <Collapsible
      dir={promptDirection}
      open={!isCollapsed}
      onOpenChange={(open) => setCollapsedQuestionId(open ? null : activeQuestion.id)}
    >
      {/* Dismiss sits beside the trigger over its trailing padding: a button never holds a button. */}
      <div className="relative">
        <CollapsibleTrigger
          data-composer-banner-row="true"
          data-composer-banner-layout="inline"
          data-pending-user-input-toggle={isCollapsed ? "collapsed" : "expanded"}
          title={
            isCollapsed ? "Show the question and its options" : "Hide the question and its options"
          }
          className={composerBannerRowClass(
            "inline",
            cn("px-4 py-1.5", ask.dismissible && "pe-10"),
          )}
        >
          <ComposerBannerContent>
            <span
              className={cn(
                "min-w-0 text-secondary",
                isCollapsed ? "max-w-1/2 truncate" : "wrap-anywhere",
              )}
              dir={textDirection(activeQuestion.header)}
            >
              {activeQuestion.header}
            </span>
            {isCollapsed ? (
              <>
                <ComposerBannerSeparator />
                <span
                  className={cn("min-w-0 flex-1 truncate text-secondary", questionTextAlign)}
                  dir={markdownProseDirection(activeQuestion.question)}
                >
                  {activeQuestion.question}
                </span>
              </>
            ) : null}
          </ComposerBannerContent>
          <ComposerBannerActions className="gap-0">
            {ask.questions.length > 1 ? (
              <ComposerBannerCount>
                {questionIndex + 1}/{ask.questions.length}
              </ComposerBannerCount>
            ) : null}
            <ComposerBannerToggleIcon expanded={!isCollapsed} />
          </ComposerBannerActions>
        </CollapsibleTrigger>
        {ask.dismissible ? (
          <ComposerBannerDismiss
            className="absolute end-4 top-1/2 -translate-y-1/2"
            label="Dismiss question without answering"
            disabled={isResponding}
            onDismiss={onDismiss}
          />
        ) : null}
      </div>
      <CollapsiblePanel>
        <ComposerBannerScroll>
          <ComposerBannerBody className="ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5">
            <ChatMarkdown
              text={activeQuestion.question}
              lineBreaks
              className={cn("pt-0.5 text-primary", questionTextAlign)}
            />
            {/* Rows span the header row's width so the radios align with the question text and the shortcut column sits under the toggle. */}
            <div className="-ms-2 mt-1.5 sm:-ms-1.5">
              {activeQuestion.options.map((option, index) => {
                const optionValue = option.value ?? option.label
                const isSelected =
                  (optimisticSingleSelect?.questionId === activeQuestion.id &&
                    optimisticSingleSelect.optionValue === optionValue) ||
                  (!customAnswerActive && progress.selectedOptionValues.includes(optionValue))
                return (
                  <div key={`${activeQuestion.id}:${optionValue}`}>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      disabled={responseDisabled}
                      onClick={() => handleOptionSelection(activeQuestion.id, optionValue)}
                      className={cn(
                        questionTextAlign,
                        "group relative hit-coarse flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 sm:ps-1.5 outline-none active:bg-fill-secondary focus-visible:shadow-focus",
                        isSelected ? "text-primary" : "text-primary hover:bg-fill-ghost-hover",
                        responseDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                      )}
                    >
                      {/* The h-5 slots match the label's line box, so the indicator and shortcut stay on its first line. */}
                      <span className="pointer-events-none flex h-5 shrink-0 items-center">
                        {activeQuestion.multiSelect ? (
                          <CheckboxMark checked={isSelected} variant="contrast" />
                        ) : (
                          <OptionRadio checked={isSelected} />
                        )}
                      </span>
                      <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                        <span className="text-body font-medium" dir={textDirection(option.label)}>
                          {option.label}
                        </span>
                        {option.description && option.description !== option.label ? (
                          <span
                            className="text-secondary text-2xs"
                            dir={textDirection(option.description)}
                          >
                            {option.description}
                          </span>
                        ) : null}
                      </div>
                      <span className="flex h-5 w-7 shrink-0 items-center justify-center sm:w-6">
                        {index < 9 ? <Kbd>{index + 1}</Kbd> : null}
                      </span>
                    </button>
                    {option.preview ? (
                      <ChatMarkdown
                        text={option.preview}
                        lineBreaks
                        className="ps-9 pe-2 pb-1.5 text-caption text-primary sm:ps-8"
                      />
                    ) : null}
                  </div>
                )
              })}
            </div>
          </ComposerBannerBody>
        </ComposerBannerScroll>
      </CollapsiblePanel>
    </Collapsible>
  )
})

const PENDING_LABELS = [
  "Submitting...",
  "Next question",
  "Submit answers",
  "Submit answer",
] as const

const pendingLabel = (action: PendingQuestionPrimaryActionsState): (typeof PENDING_LABELS)[number] =>
  action.isResponding
    ? PENDING_LABELS[0]
    : !action.isLastQuestion
      ? PENDING_LABELS[1]
      : action.questionIndex > 0
        ? PENDING_LABELS[2]
        : PENDING_LABELS[3]

const keepFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault()
}

export interface PendingQuestionPrimaryActionsProps {
  readonly action: PendingQuestionPrimaryActionsState
  readonly blank: boolean
  readonly compact?: boolean
  readonly className?: string
  readonly onSubmit?: () => void
}

/**
 * T3 Code's `ComposerPrimaryActions` pending-question branch: `[Previous]` + `[Next question / Submit answer(s) / Submitting...]`
 * stacked in one grid cell so the pill keeps the widest label's width.
 */
export const PendingQuestionPrimaryActions = memo(function PendingQuestionPrimaryActions({
  action,
  blank,
  compact = false,
  className,
  onSubmit,
}: PendingQuestionPrimaryActionsProps) {
  const activeLabel = pendingLabel(action)
  const submitDisabled =
    action.isResponding ||
    (blank && (action.isLastQuestion ? !action.isComplete : !action.canAdvance))

  return (
    <div
      className={cn(
        "flex items-center justify-end",
        compact ? "gap-1.5" : "gap-2",
        className,
      )}
    >
      {action.questionIndex > 0 ? (
        compact ? (
          <Button
            type="button"
            size="icon-sm"
            variant="secondary"
            aria-label="Previous question"
            disabled={action.isResponding}
            onPointerDown={keepFocus}
            onClick={action.onPrevious}
          >
            <AppIcon icon={ArrowLeft01Icon} className="size-3.5" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={action.isResponding}
            onPointerDown={keepFocus}
            onClick={action.onPrevious}
          >
            Previous
          </Button>
        )
      ) : null}
      <button
        type={onSubmit ? "button" : "submit"}
        onPointerDown={keepFocus}
        onClick={onSubmit}
        disabled={submitDisabled}
        className={cn(
          "inline-grid h-8 shrink-0 cursor-pointer place-items-center whitespace-nowrap rounded-full bg-fill-accent text-base font-medium text-on-accent shadow-sm outline-none transition-[scale,background-color] duration-snap ease-out hover:bg-fill-accent-hover active:scale-(--kiko-scale-press) focus-visible:shadow-focus disabled:pointer-events-none disabled:opacity-64 disabled:shadow-none sm:h-7 sm:text-body",
          compact ? "px-3" : "px-4",
        )}
      >
        {PENDING_LABELS.map((label) => (
          <span
            key={label}
            className="[grid-area:1/1] data-hidden:invisible"
            data-hidden={label === activeLabel ? undefined : ""}
            aria-hidden={label === activeLabel ? undefined : "true"}
          >
            {label}
          </span>
        ))}
      </button>
    </div>
  )
})

/** T3 Code's `CheckboxMark`: checkbox look without interactive behavior, for rows that own the click. */
function CheckboxMark({
  checked,
  variant = "default",
}: {
  readonly checked: boolean
  readonly variant?: "default" | "contrast"
}) {
  const state = checked ? { "data-checked": "" } : { "data-unchecked": "" }
  return (
    <span
      aria-hidden="true"
      data-slot="checkbox"
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm bg-fill-secondary shadow-sm outline-none sm:size-4 [[data-checked]]:shadow-none",
        variant === "contrast" && "bg-fill-secondary",
      )}
      {...state}
    >
      <span
        data-slot="checkbox-indicator"
        className="absolute inset-0 flex items-center justify-center rounded-sm text-on-accent data-unchecked:hidden data-checked:bg-fill-accent"
        {...state}
      >
        <svg
          className="size-3.5 text-current sm:size-3"
          fill="none"
          height="24"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="3"
          viewBox="0 0 24 24"
          width="24"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
        </svg>
      </span>
    </span>
  )
}

/** Filled well with selected dot instead of RadioGroup, whose arrow keys would trip single-select auto-advance. */
function OptionRadio({ checked }: { readonly checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-fill-control sm:size-4"
    >
      {checked ? (
        <span className="absolute inset-0 flex items-center justify-center rounded-full bg-fill-accent before:size-2 before:rounded-full before:bg-fill-primary sm:before:size-1.5" />
      ) : null}
    </span>
  )
}
