import { fillSentence, TOOL_SENTENCES } from "@kiko/protocol/work-log/sentences";
import {
  describeDestructiveRpc,
  FOLLOWUPS_TOOL,
  isDestructiveRpc,
  type AssistantMessage,
  type EntryRecord,
  type LiveState,
  type Message,
  type OAuthNeedsData,
  type PendingAskItem,
  type StepsById,
  type SubagentRecord,
  type ToolResultMessage,
  type ToolSlot,
} from "@kiko/protocol";
import { HTML_RENDER_DEFAULT_HEIGHT } from "@kiko/protocol/html-render";
import {
  applyDataPatches,
  formatSurfaceActionMessage,
  normalizePalette,
  parseStreamingSurface,
  validateSurface,
  type SurfaceDataPatch,
  type SurfaceDocument,
} from "@kiko/protocol/surface";
import {
  isOpenUICode,
  isVisualSpec,
  mergeOpenUI,
} from "@kiko/protocol/visual/patch";
import * as DateTime from "effect/DateTime";

import {
  MessageId,
  NodeId,
  PlanId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ChatImageAttachment,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalOption,
} from "../contracts";
import type { ThreadPendingApproval } from "../state/threadRequests";
import type { TimelineLatestRun } from "../timeline/MessagesTimeline.logic";

/** What Kiko's server sends for one chat: the stored entries, the live run and the recorded step times. */
export interface KikoTimelineSource {
  readonly threadId: string;
  readonly entries: ReadonlyArray<EntryRecord>;
  readonly live: LiveState | null;
  readonly steps: StepsById;
  /** Sends the server placed into the transcript: operationId -> entryId. */
  readonly placed?: Readonly<Record<string, string>>;
  /** The run's last message, kept for the frame between live clearing and its saved copy landing. */
  readonly parting?: AssistantMessage | null;
  readonly subagentsByCallId?: ReadonlyMap<string, SubagentRecord>;
  /** Live OAuth / MCP connect card metadata when this session is paused on an inline `connect_mcp` ask. */
  readonly pendingOAuth?: OAuthNeedsData | null;
  /** Server-authoritative unanswered asks (approvals/questions) from ChatSnapshot or session.needs. */
  readonly pendingAsks?: ReadonlyArray<PendingAskItem>;
  readonly now: number;
}

/** @deprecated Alias kept so existing `@kiko/client/tock/turnItems` (formerly `@tock/client`) imports keep working. */
export type TockTimelineSource = KikoTimelineSource;

export type KikoTimelineCard =
  | { readonly type: "surface"; readonly surface: SurfaceDocument }
  | { readonly type: "routine"; readonly routineId?: string; readonly name: string; readonly scheduleType: string; readonly schedule: string; readonly prompt: string; readonly enabled?: boolean }
  | { readonly type: "skill"; readonly name: string; readonly description?: string; readonly channels?: readonly string[] }
  | { readonly type: "draft"; readonly to?: string; readonly subject?: string; readonly body: string; readonly channel?: string }
  | {
      readonly type: "slate";
      readonly appId: string;
      readonly slug: string;
      readonly title: string;
      readonly description?: string;
      readonly surface: "document" | "product";
      readonly visibility: "private" | "public";
      readonly versionNumber: number;
    };

/** @deprecated Alias kept so existing `@kiko/client/tock/turnItems` (formerly `@tock/client`) imports keep working. */
export type TockTimelineCard = KikoTimelineCard;

/** t3code's own inputs: the projected turn items session-logic turns into timeline entries, and the run state. */
export interface KikoTimelineInput {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly attachmentUrlById: ReadonlyMap<string, string>;
  readonly cardsById: ReadonlyMap<string, KikoTimelineCard>;
  readonly latestRun: TimelineLatestRun | null;
  readonly runningRunId: RunId | null;
  /** Stable work-group key (`turn-work:${runId}`) invariant across live -> settled transitions. */
  readonly turnWorkId: string | null;
  readonly isWorking: boolean;
  readonly activeTurnStartedAt: string | null;
  /** t3code's pendingApprovals: the approvals waiting on the owner, which pause the live work row. */
  readonly pendingApprovals: ReadonlyArray<ThreadPendingApproval>;
  /**
   * The asks waiting on the owner that t3code docks above the composer (ComposerPendingUserInputPanel): a question or a
   * feedback request. Approvals dock as pendingApprovals. Oldest first; the composer shows the first.
   */
  readonly pendingQuestions: ReadonlyArray<PendingQuestion>;
}

/** @deprecated Alias kept so existing `@kiko/client/tock/turnItems` (formerly `@tock/client`) imports keep working. */
export type TockTimelineInput = KikoTimelineInput;

export interface PendingQuestion {
  readonly requestId: string;
  /** t3code's UserInputQuestion, as its ComposerPendingUserInputPanel reads it. */
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /** t3code's ThreadPendingUserInput.dismissible: the owner may decline it without answering. */
  readonly dismissible: boolean;
}

/** Stable turn work key across live -> settled transitions. */
export const turnWorkKey = (runId: RunId | null): string | null => (runId === null ? null : `turn-work:${runId}`);

/** The tools that pause for the owner; t3code records them as approval, user input and secret requests. */
export const ASK_TOOLS = new Set(["ask_owner", "request_secret", "request_feedback"]);

/**
 * Computer tools that can ask the owner first when the server's settings say "ask": commands and writes always, reads,
 * listings and copies into Kiko only outside the working folder.
 */
export const COMPUTER_APPROVAL_TOOLS = new Set([
  "computer_run",
  "computer_write_file",
  "computer_save_from_kiko",
  "computer_read_file",
  "computer_list_files",
  "computer_save_to_kiko",
]);

/** What Kiko's ask_owner offers, in t3code's approval options (Kiko's run reads "Approve" or "Deny"). */
export const ASK_APPROVAL_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
];

const askIsApproval = (args: Record<string, unknown>) => {
  if (args.kind === "question") return false;
  if (args.kind === "approval") return true;
  const listed = (value: unknown) => Array.isArray(value) && value.some((option) => typeof option === "string");
  return !listed(args.options) && !(Array.isArray(args.questions) && args.questions.length > 0);
};

const askQuestions = (args: Record<string, unknown>, fallback: string, header = "Question") => {
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((option): option is string => typeof option === "string") : []);
  const asked = Array.isArray(args.questions)
    ? args.questions.flatMap((entry: unknown) =>
        typeof entry === "object" && entry !== null && "question" in entry && typeof entry.question === "string"
          ? [{ question: entry.question, options: strings("options" in entry ? entry.options : []), multiSelect: "multiple" in entry && entry.multiple === true }]
          : [],
      )
    : [];
  const list = asked.length > 0 ? asked : [{ question: fallback, options: strings(args.options), multiSelect: args.multiple === true }];
  return list.map((question, index) => ({
    id: `q${index}`,
    header,
    question: question.question,
    options: question.options.map((label) => ({ label, description: "" })),
    multiSelect: question.multiSelect,
  }));
};

/** A tool body a C4 window left out: `chat.toolOutput { sessionId, entryId }` fetches the entry with it. */
export interface ToolItemOmission {
  readonly entryId: string;
  readonly bytes: number;
}

type ItemBody = DistributiveOmit<OrchestrationV2TurnItem, keyof ItemBase> & {
  readonly title?: string | null;
  readonly omitted?: ToolItemOmission;
};

/** The omission a dynamic_tool or command_execution item carries, or undefined when its bodies are all there. */
export const turnItemOmission = (item: OrchestrationV2TurnItem): ToolItemOmission | undefined =>
  (item.type === "dynamic_tool" || item.type === "command_execution") && "omitted" in item
    ? (item as { readonly omitted?: ToolItemOmission }).omitted
    : undefined;
type ItemBase = Pick<
  OrchestrationV2TurnItem,
  | "id"
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "status"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt"
>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * How t3code would have recorded a Kiko tool, by the kind Kiko's step sentences give it: its run tools execute (a shell
 * command item), its file reads read (the provider's Read tool, which classifyToolActivity counts as a read) and its file
 * writes edit (a file change item). The rest stay dynamic tools, counted as tools.
 */
const READ_TOOL = "Read";
const toolKind = (name: string) => {
  const sentence = TOOL_SENTENCES[name];
  if (sentence?.kind === "run") return "execute";
  if (sentence?.kind === "read") return "read";
  return sentence?.kind === "write" && sentence.action === "edit" ? "edit" : undefined;
};

const computerRunInput = (args: Record<string, unknown>): string => {
  const command = typeof args.command === "string" ? args.command : "";
  const cwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
  return cwd === "" ? command : `# in ${cwd}\n${command}`;
};

const computerReadInput = (args: Record<string, unknown>): Record<string, unknown> => {
  const path = typeof args.path === "string" && args.path.trim() !== "" ? args.path.trim() : undefined;
  return path === undefined ? {} : { file_path: path };
};

/** The computer_run tool wraps stdout and stderr in a metadata block; the command row shows only the streams. */
function parseComputerRunResult(text: string): { readonly output: string; readonly exitCode?: number } {
  const lines = text.split("\n");
  const stdoutIndex = lines.indexOf("stdout:");
  const headerEnd = stdoutIndex < 0 ? lines.length : stdoutIndex;
  let exitCode: number | undefined;
  for (let index = 0; index < headerEnd; index += 1) {
    const match = /^exit_code:\s*(-?\d+)\s*$/.exec(lines[index]!);
    if (match !== null) {
      exitCode = Number(match[1]!);
      break;
    }
  }
  const withExitCode = (output: string) => (exitCode === undefined ? { output } : { output, exitCode });
  if (stdoutIndex < 0) return withExitCode(text);
  const stderrIndex = lines.findIndex((line, index) => index > stdoutIndex && line === "stderr:");
  if (stderrIndex < 0) return withExitCode(text);
  let stdoutLines = lines.slice(stdoutIndex + 1, stderrIndex);
  if (stdoutLines.length > 0 && stdoutLines[stdoutLines.length - 1]!.startsWith("stderr_truncated:")) {
    stdoutLines = stdoutLines.slice(0, -1);
  }
  const stdout = stdoutLines.join("\n");
  const stderr = lines.slice(stderrIndex + 1).join("\n");
  if (stderr === "") return withExitCode(stdout);
  if (stdout === "") return withExitCode(stderr);
  return withExitCode(stdout.endsWith("\n") ? `${stdout}${stderr}` : `${stdout}\n${stderr}`);
}

/** A step starts after its message; this absorbs the server's clock between the two writes. */
const STEP_CLOCK_SLACK_MS = 1_000;

const ROUTINE_TAG = (name: string) => `[routine:${name}] `;

type ToolResultBucketEntry = { readonly position: number; readonly message: ToolResultMessage; readonly aborted: boolean; readonly entryId: string };
type SurfaceRef = { readonly cardId: string; readonly createdInRunId: RunId | null; readonly createdInTurn: string };
type ErrorChainState = { readonly id: string; readonly startedAt: number | undefined; endedAt: number | undefined; count: number; message: string };

interface EntryExtraction {
  readonly messages: ReadonlyArray<{ readonly message: Message; readonly index: number; readonly key: string }>;
  readonly toolResults: ReadonlyArray<{ readonly callId: string; readonly localOffset: number; readonly message: ToolResultMessage; readonly aborted: boolean }>;
  readonly assistantTimestamps: ReadonlyArray<number>;
}

/** Per-EntryRecord immutable extraction cache so repeated walks never re-scan unchanged entries. */
const entryExtractionCache = new WeakMap<EntryRecord, EntryExtraction>();

function extractEntry(entry: EntryRecord): EntryExtraction {
  const cached = entryExtractionCache.get(entry);
  if (cached !== undefined) return cached;
  const model = entry.model ?? [];
  const messages: Array<{ readonly message: Message; readonly index: number; readonly key: string }> = [];
  const toolResults: Array<{ readonly callId: string; readonly localOffset: number; readonly message: ToolResultMessage; readonly aborted: boolean }> = [];
  const assistantTimestamps: number[] = [];
  const aborted = abortedResult(entry.data);
  for (let index = 0; index < model.length; index += 1) {
    const message = model[index]!;
    messages.push({ message, index, key: `${entry.id}:${index}` });
    if (message.role === "toolResult") {
      toolResults.push({ callId: message.toolCallId, localOffset: index + 1, message, aborted });
    } else if (message.role === "assistant" && message.timestamp !== undefined) {
      assistantTimestamps.push(message.timestamp);
    }
  }
  const extracted: EntryExtraction = { messages, toolResults, assistantTimestamps };
  entryExtractionCache.set(entry, extracted);
  return extracted;
}

/**
 * Cached settled-prefix projection keyed by the last `EntryRecord` reference.
 * During live streaming, `source.entries` is unchanged so every delta hits this cache in O(1)
 * and projects only the live/parting tail while preserving exact identity on all historical items.
 */
interface PrefixSnapshot {
  readonly threadId: string;
  readonly entriesLength: number;
  readonly entries: ReadonlyArray<EntryRecord>;
  readonly firstEntry: EntryRecord;
  readonly steps: StepsById;
  readonly stepsEmpty: boolean;
  readonly placed: Readonly<Record<string, string>> | undefined;
  readonly placedEmpty: boolean;
  readonly subagentsByCallId: ReadonlyMap<string, SubagentRecord> | undefined;
  readonly subagentsEmpty: boolean;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly visiblePrefix: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly attachmentUrlById: ReadonlyMap<string, string>;
  readonly cardsById: ReadonlyMap<string, KikoTimelineCard>;
  readonly surfaceCardBySurfaceId: ReadonlyMap<string, SurfaceRef>;
  readonly htmlItemIdByVisualId: ReadonlyMap<string, TurnItemId>;
  readonly usedIds: ReadonlyMap<string, number>;
  readonly savedAt: ReadonlySet<number>;
  readonly results: ReadonlyMap<string, ReadonlyArray<ToolResultBucketEntry>>;
  readonly runId: RunId | null;
  readonly runStartedAt: number | null;
  readonly attemptStartedAt: number | null;
  readonly lastAt: number;
  readonly lastStop: AssistantMessage["stopReason"];
  readonly attemptOrdinal: number;
  readonly attemptStartIndex: number;
  readonly steeredFromRunId: RunId | null;
  readonly pendingApprovals: ReadonlyArray<ThreadPendingApproval>;
  readonly pendingQuestions: ReadonlyArray<PendingQuestion>;
  readonly secretWaiting: boolean;
  readonly errorChain: ErrorChainState | null;
}

const prefixSnapshotCache = new WeakMap<EntryRecord, PrefixSnapshot>();

const isEmptyRecord = (record: Readonly<Record<string, unknown>> | undefined): boolean => {
  if (!record) return true;
  for (const _ in record) return false;
  return true;
};

/**
 * Maps Kiko's protocol onto t3code's OrchestrationV2 turn items, one item per thing t3code would record:
 * a user message starts a run, an assistant text block is an assistant_message, a thinking block is a
 * reasoning item and a tool call (with its result, live output slot and step times) is a dynamic_tool.
 * Everything after this is t3code's code.
 */
export function kikoTimelineInput(source: KikoTimelineSource): KikoTimelineInput {
  const threadId = ThreadId.make(source.threadId);
  const stepsEmpty = isEmptyRecord(source.steps);
  const placedEmpty = isEmptyRecord(source.placed);
  const subagentsEmpty = !source.subagentsByCallId || source.subagentsByCallId.size === 0;
  const lastEntry = source.entries.length > 0 ? source.entries[source.entries.length - 1] : undefined;
  const cachedPrefix = lastEntry !== undefined ? prefixSnapshotCache.get(lastEntry) : undefined;
  const cacheHit =
    cachedPrefix !== undefined &&
    cachedPrefix.threadId === source.threadId &&
    cachedPrefix.entriesLength === source.entries.length &&
    cachedPrefix.firstEntry === source.entries[0] &&
    // Length + first/last identity cannot spot a replaced middle entry: validate every
    // entry reference element-wise before trusting the settled prefix.
    cachedPrefix.entries.length === source.entries.length &&
    cachedPrefix.entries.every((entry, index) => entry === source.entries[index]) &&
    (cachedPrefix.steps === source.steps || (cachedPrefix.stepsEmpty && stepsEmpty)) &&
    (cachedPrefix.placed === source.placed || (cachedPrefix.placedEmpty && placedEmpty)) &&
    (cachedPrefix.subagentsByCallId === source.subagentsByCallId || (cachedPrefix.subagentsEmpty && subagentsEmpty));

  // Canonical user key alias (`entryId -> operationId` from `placed`) so user bubbles keep their optimistic key on ack.
  let entryIdToOperationId: Map<string, string> | undefined;
  if (!cacheHit && !placedEmpty && source.placed) {
    entryIdToOperationId = new Map<string, string>();
    for (const [operationId, entryId] of Object.entries(source.placed)) {
      entryIdToOperationId.set(entryId, operationId);
    }
  }

  let items: OrchestrationV2TurnItem[] = cacheHit ? (cachedPrefix.items as OrchestrationV2TurnItem[]) : [];
  let itemsOwned = !cacheHit;
  const tailItems: OrchestrationV2TurnItem[] = [];
  const totalItemCount = () => (itemsOwned ? items.length : items.length + tailItems.length);
  const ensureItemsOwned = () => {
    if (!itemsOwned) {
      items = [...items, ...tailItems];
      tailItems.length = 0;
      itemsOwned = true;
    }
  };

  let attachmentUrlById: Map<string, string> = cacheHit ? (cachedPrefix.attachmentUrlById as Map<string, string>) : new Map();
  let attachmentUrlOwned = !cacheHit;
  const setAttachmentUrl = (id: string, url: string) => {
    if (!attachmentUrlOwned) {
      attachmentUrlById = new Map(attachmentUrlById);
      attachmentUrlOwned = true;
    }
    attachmentUrlById.set(id, url);
  };

  let cardsById: Map<string, KikoTimelineCard> = cacheHit ? (cachedPrefix.cardsById as Map<string, KikoTimelineCard>) : new Map();
  let cardsOwned = !cacheHit;
  const setCard = (id: string, card: KikoTimelineCard) => {
    if (!cardsOwned) {
      cardsById = new Map(cardsById);
      cardsOwned = true;
    }
    cardsById.set(id, card);
  };
  const deleteCard = (id: string) => {
    if (!cardsOwned) {
      cardsById = new Map(cardsById);
      cardsOwned = true;
    }
    cardsById.delete(id);
  };

  let surfaceCardBySurfaceId: Map<string, SurfaceRef> = cacheHit ? (cachedPrefix.surfaceCardBySurfaceId as Map<string, SurfaceRef>) : new Map();
  let surfaceCardOwned = !cacheHit;
  const setSurfaceCard = (id: string, ref: SurfaceRef) => {
    if (!surfaceCardOwned) {
      surfaceCardBySurfaceId = new Map(surfaceCardBySurfaceId);
      surfaceCardOwned = true;
    }
    surfaceCardBySurfaceId.set(id, ref);
  };
  const deleteSurfaceCard = (id: string) => {
    if (!surfaceCardOwned) {
      surfaceCardBySurfaceId = new Map(surfaceCardBySurfaceId);
      surfaceCardOwned = true;
    }
    surfaceCardBySurfaceId.delete(id);
  };

  let htmlItemIdByVisualId: Map<string, TurnItemId> = cacheHit ? (cachedPrefix.htmlItemIdByVisualId as Map<string, TurnItemId>) : new Map();
  let htmlItemOwned = !cacheHit;
  const setHtmlItem = (visualId: string, id: TurnItemId) => {
    if (!htmlItemOwned) {
      htmlItemIdByVisualId = new Map(htmlItemIdByVisualId);
      htmlItemOwned = true;
    }
    htmlItemIdByVisualId.set(visualId, id);
  };

  /**
   * A provider can reuse a tool call id in a later turn, so results are kept in order and a call takes the first result
   * after its own message; the live and parting replies, not stored yet, take the newest.
   */
  const results: Map<string, ToolResultBucketEntry[]> = cacheHit
    ? (cachedPrefix.results as Map<string, ToolResultBucketEntry[]>)
    : new Map();
  const savedAt: Set<number> = cacheHit ? (cachedPrefix.savedAt as Set<number>) : new Set();

  let flat: Array<{ readonly entry: EntryRecord; readonly message: Message; readonly index: number; readonly key: string }> | undefined;
  if (!cacheHit) {
    flat = [];
    let basePos = 0;
    for (const entry of source.entries) {
      const extracted = extractEntry(entry);
      for (const tr of extracted.toolResults) {
        let bucket = results.get(tr.callId);
        if (!bucket) {
          bucket = [];
          results.set(tr.callId, bucket);
        }
        bucket.push({ position: basePos + tr.localOffset, message: tr.message, aborted: tr.aborted, entryId: entry.id });
      }
      for (const ts of extracted.assistantTimestamps) savedAt.add(ts);
      for (const m of extracted.messages) {
        flat.push({ entry, message: m.message, index: m.index, key: m.key });
      }
      basePos += extracted.messages.length;
    }
  }

  let reading = Number.POSITIVE_INFINITY;
  const resultFor = (callId: string) => {
    const list = results.get(callId);
    return reading === Number.POSITIVE_INFINITY ? list?.at(-1) : list?.find((result) => result.position > reading);
  };
  /**
   * The server records steps by call id too, and a provider may reuse a call id in a later
   * turn: the single record for an id belongs exclusively to the nearest preceding call
   * (the latest call message at or before the step, within clock slack). Earlier calls
   * with the same id must not borrow the later call's step times, and vice versa.
   */
  let stepCallTimes: Map<string, number[]> | null = null;
  const stepTimesFor = (callId: string): number[] => {
    if (stepCallTimes === null) {
      stepCallTimes = new Map();
      for (const entry of source.entries) {
        for (const message of extractEntry(entry).messages) {
          if (message.message.role !== "assistant" || message.message.timestamp === undefined) continue;
          for (const block of message.message.content) {
            if (block.type !== "toolCall") continue;
            const times = stepCallTimes.get(block.id);
            if (times) times.push(message.message.timestamp);
            else stepCallTimes.set(block.id, [message.message.timestamp]);
          }
        }
      }
    }
    return stepCallTimes.get(callId) ?? [];
  };
  const stepFor = (callId: string, at: number | undefined) => {
    const record = source.steps[callId];
    if (!record) return undefined;
    if (at === undefined) return record;
    if (record.startedAt < at - STEP_CLOCK_SLACK_MS) return undefined;
    const candidates = [...stepTimesFor(callId), at];
    let nearest: number | undefined;
    for (const time of candidates) {
      if (time <= record.startedAt + STEP_CLOCK_SLACK_MS && (nearest === undefined || time > nearest)) {
        nearest = time;
      }
    }
    return nearest !== undefined && nearest === at ? record : undefined;
  };
  const slots = new Map<string, ToolSlot>((source.live?.tools ?? []).map((slot) => [slot.callId, slot]));
  const running = source.live?.run !== undefined;

  let runId: RunId | null = cacheHit ? cachedPrefix.runId : null;
  let runStartedAt: number | null = cacheHit ? cachedPrefix.runStartedAt : null;
  /** When the latest send (a turn start or a steer) went out: the live timer counts from here, not from the run's first message. */
  let attemptStartedAt: number | null = cacheHit ? cachedPrefix.attemptStartedAt : null;
  let lastAt = cacheHit ? cachedPrefix.lastAt : 0;
  let lastStop: AssistantMessage["stopReason"] = cacheHit ? cachedPrefix.lastStop : undefined;
  let attemptOrdinal = cacheHit ? cachedPrefix.attemptOrdinal : 1;
  let attemptStartIndex = cacheHit ? cachedPrefix.attemptStartIndex : 0;
  let steeredFromRunId: RunId | null = cacheHit ? cachedPrefix.steeredFromRunId : null;

  let attempts: OrchestrationV2RunAttempt[] = cacheHit ? (cachedPrefix.attempts as OrchestrationV2RunAttempt[]) : [];
  let attemptsOwned = !cacheHit;
  const pushAttempt = (attempt: OrchestrationV2RunAttempt) => {
    if (!attemptsOwned) {
      attempts = [...attempts];
      attemptsOwned = true;
    }
    attempts.push(attempt);
  };

  let pendingApprovals: ThreadPendingApproval[] = cacheHit ? (cachedPrefix.pendingApprovals as ThreadPendingApproval[]) : [];
  let pendingApprovalsOwned = !cacheHit;
  const pushPendingApproval = (approval: ThreadPendingApproval) => {
    if (!pendingApprovalsOwned) {
      pendingApprovals = [...pendingApprovals];
      pendingApprovalsOwned = true;
    }
    pendingApprovals.push(approval);
  };

  let pendingQuestions: PendingQuestion[] = cacheHit ? (cachedPrefix.pendingQuestions as PendingQuestion[]) : [];
  let pendingQuestionsOwned = !cacheHit;
  const pushPendingQuestion = (question: PendingQuestion) => {
    if (!pendingQuestionsOwned) {
      pendingQuestions = [...pendingQuestions];
      pendingQuestionsOwned = true;
    }
    pendingQuestions.push(question);
  };

  /** A request_secret waiting on the owner parks the run as an ask does, though it docks as its own card. */
  let secretWaiting = cacheHit ? cachedPrefix.secretWaiting : false;
  let entryHasUnresolvedCall = false;

  /**
   * t3code keeps one error item per provider turn and updates it while the provider retries (ClaudeAdapterV2 api_retry):
   * "Retrying provider (n)", then "Provider recovered (n retries)" or "Provider error after n retries". Kiko saves each
   * failed try as its own message, so a run of them is one item.
   */
  let errorChain: ErrorChainState | null = cacheHit && cachedPrefix.errorChain ? { ...cachedPrefix.errorChain } : null;
  const flushErrors = (outcome: "recovered" | "settled" | "retrying", retryDelayMs: number | null = null) => {
    const chain = errorChain;
    if (chain === null) return;
    errorChain = null;
    const status: OrchestrationV2TurnItemStatus = outcome === "recovered" ? "completed" : outcome === "retrying" ? "running" : "failed";
    const retries = outcome === "settled" ? chain.count - 1 : chain.count;
    push(chain.id, chain.startedAt, outcome === "retrying" ? null : (chain.endedAt ?? null), status, {
      type: "error",
      failure: { message: chain.message, code: null, retryable: outcome === "settled" ? null : true, class: "provider_error" },
      ...(retries > 0 ? { retry: { attempt: retries, maxAttempts: null, retryDelayMs } } : {}),
    });
  };
  const time = (at: number | undefined | null) => DateTime.makeUnsafe((lastAt = at ?? lastAt));
  /** Item ids are unique even when a provider reuses a call id: a repeat takes its occurrence as a suffix. */
  let usedIds: Map<string, number> = cacheHit ? (cachedPrefix.usedIds as Map<string, number>) : new Map();
  let usedIdsOwned = !cacheHit;
  /** The omission of the tool block being turned into items; push() puts it on that block's tool item. */
  let toolOmission: ToolItemOmission | undefined;
  const push = (id: string, at: number | undefined | null, endedAt: number | null, status: OrchestrationV2TurnItemStatus, body: ItemBody): TurnItemId => {
    if (toolOmission !== undefined && (body.type === "dynamic_tool" || body.type === "command_execution") && body.omitted === undefined) {
      body = { ...body, omitted: toolOmission };
    }
    const startedAt = time(at);
    if (!usedIdsOwned) {
      usedIds = new Map(usedIds);
      usedIdsOwned = true;
    }
    const seen = usedIds.get(id) ?? 0;
    usedIds.set(id, seen + 1);
    const itemId = TurnItemId.make(seen === 0 ? id : `${id}#${seen}`);
    const nextItem = {
      id: itemId,
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: totalItemCount(),
      status,
      title: null,
      startedAt,
      completedAt: endedAt === null ? null : DateTime.makeUnsafe(endedAt),
      updatedAt: endedAt === null ? startedAt : DateTime.makeUnsafe(endedAt),
      ...body,
    } as OrchestrationV2TurnItem;
    if (itemsOwned) items.push(nextItem);
    else tailItems.push(nextItem);
    return itemId;
  };

  const replaceLastItem = (patch: (last: OrchestrationV2TurnItem) => OrchestrationV2TurnItem) => {
    if (itemsOwned) {
      items[items.length - 1] = patch(items[items.length - 1]!);
    } else {
      tailItems[tailItems.length - 1] = patch(tailItems[tailItems.length - 1]!);
    }
  };

  const user = (entry: EntryRecord, message: Extract<Message, { role: "user" }>, key: string, messageIndex: number) => {
    flushErrors("settled");
    const canonicalKey = (messageIndex === 0 ? entryIdToOperationId?.get(entry.id) : undefined) ?? key;
    const isSteer = steeredFromRunId !== null;
    if (isSteer) {
      runId = steeredFromRunId;
      steeredFromRunId = null;
      attemptOrdinal += 1;
    } else {
      runId = RunId.make(`run:${canonicalKey}`);
      runStartedAt = message.timestamp ?? lastAt;
      attemptOrdinal = 1;
    }
    attemptStartIndex = totalItemCount() + 1;
    attemptStartedAt = message.timestamp ?? lastAt;
    lastStop = undefined;
    const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const attachments = blocks.flatMap((block, index): ChatImageAttachment[] => {
      if (block.type !== "image") return [];
      const id = `${canonicalKey}:image:${index}`;
      setAttachmentUrl(id, `data:${block.mimeType};base64,${block.data}`);
      const padding = /=+$/.exec(block.data)?.[0].length ?? 0;
      return [{ type: "image", id, name: `image-${index + 1}`, mimeType: block.mimeType, sizeBytes: Math.max(0, Math.floor((block.data.length * 3) / 4) - padding) }];
    });
    const routine = routineName(entry);
    const handoff = handoffInfo(entry);
    let displayText = routine !== undefined && text.startsWith(ROUTINE_TAG(routine)) ? text.slice(ROUTINE_TAG(routine).length) : text;
    if (handoff) {
      const stripped = displayText
        .replace(/^\[channel-(?:handoff|reply|failure|mention|update)[^\]]*\]\s*/i, "")
        .trim();
      const label =
        handoff.pushKind === "reply"
          ? "Reply from"
          : handoff.pushKind === "failure"
            ? "Error in"
            : handoff.pushKind === "mention"
              ? "Mentioned in"
              : handoff.pushKind === "subscription"
                ? "Update from"
                : "From";
      const ref = handoff.fromThreadId ? `#channel:${handoff.fromThreadId}` : handoff.fromTitle;
      displayText = stripped ? `${label} ${ref}\n\n${stripped}` : `${label} ${ref}`;
    }
    if (displayText.startsWith("[surface-action] ")) {
      displayText = formatSurfaceActionMessage(displayText);
    }
    const isSystemTrigger = routine !== undefined || handoff !== undefined;
    push(canonicalKey, message.timestamp, message.timestamp ?? null, "completed", {
      type: "user_message",
      messageId: MessageId.make(canonicalKey),
      text: displayText,
      attachments,
      inputIntent: isSteer ? "steer" : "turn_start",
      createdBy: isSystemTrigger ? "system" : "user",
      creationSource: isSystemTrigger ? "server" : "web",
      ...(routine === undefined ? {} : { scheduledTaskId: ScheduledTaskId.make(routine) }),
    });
  };

  const liveMessage = source.live?.generation?.message;
  const liveCallIds = new Set<string>();
  if (liveMessage) {
    for (const block of liveMessage.content) {
      if (block.type === "toolCall") liveCallIds.add(block.id);
    }
  }
  const lastCallIndexById = new Map<string, number>();

  const assistant = (
    message: AssistantMessage,
    key: string,
    streaming: boolean,
    followedByUser = false,
    turnKey = key,
    fromEntries = false,
    inCurrentTurn = true,
    isLatestAssistant = true,
    flatIndex = -1,
  ) => {
    const at = message.timestamp;
    const messageEndedAt = at === undefined ? undefined : source.steps[`${at}:message`]?.endedAt;
    const hasNewerStreamingMessage =
      !streaming &&
      liveMessage !== undefined &&
      liveMessage !== message &&
      (at === undefined || liveMessage.timestamp !== at);
    const isActiveRunAssistant = inCurrentTurn && isLatestAssistant && !hasNewerStreamingMessage;
    // Two messages in the same millisecond (and at the same block index) would mint the
    // same text/thinking id; make the id occurrence-aware so it matches the item id push()
    // will mint for this occurrence.
    const occurrenceAwareId = (id: string): string => {
      const seen = usedIds.get(id) ?? 0;
      return seen === 0 ? id : `${id}#${seen}`;
    };
    if (message.stopReason !== "error" && message.content.length > 0) flushErrors("recovered");
    message.content.forEach((block, index) => {
      const last = index === message.content.length - 1;
      toolOmission = undefined;
      if (block.type === "text") {
        if (block.text.trim() === "") return;
        const id = occurrenceAwareId(at === undefined ? `${key}:${index}` : `text:${at}:${index}`);
        const live = streaming && last;
        push(id, at, live ? null : (messageEndedAt ?? at ?? null), live ? "running" : "completed", { type: "assistant_message", messageId: MessageId.make(id), text: block.text, streaming: live });
        return;
      }
      if (block.type === "thinking") {
        if (block.thinking.trim() === "") return;
        const rawId = `${at ?? key}:${index}`;
        const id = occurrenceAwareId(rawId);
        const record = source.steps[rawId];
        const live = streaming && last;
        push(id, record?.startedAt ?? at, live ? null : (record?.endedAt ?? messageEndedAt ?? at ?? null), live ? "running" : "completed", { type: "reasoning", text: block.thinking, streaming: live });
        return;
      }
      if (block.name === FOLLOWUPS_TOOL) return;
      const result = resultFor(block.id);
      toolOmission =
        result?.message.body !== undefined
          ? { entryId: result.entryId, bytes: result.message.body.bytes }
          : block.argumentsOmitted !== undefined && fromEntries
            ? { entryId: turnKey, bytes: block.argumentsOmitted.bytes }
            : undefined;
      if (fromEntries && result === undefined) entryHasUnresolvedCall = true;
      const isLatestCallForId =
        !fromEntries ||
        ((lastCallIndexById.get(block.id) ?? flatIndex) === flatIndex && (!hasNewerStreamingMessage || !liveCallIds.has(block.id)));
      const slot = isLatestCallForId ? slots.get(block.id) : undefined;
      const activeToolAsk = () =>
        inCurrentTurn &&
        message.stopReason !== "aborted" &&
        message.stopReason !== "error" &&
        (running
          ? slot !== undefined
            ? slot.status !== "done"
            : isActiveRunAssistant
          : isActiveRunAssistant && message.stopReason === "toolUse" && source.live?.runFailure === undefined);
      const requestApproval = (
        startedAt: number | undefined,
        ask: {
          question: string;
          summary?: string;
          method: string;
          groupKey: string;
          askId?: string;
          targetLabel?: string;
          body?: string;
          bodyLabel?: string;
        },
      ) => {
        const requestId = RuntimeRequestId.make(block.id);
        push(block.id, startedAt, null, "waiting", {
          type: "approval_request",
          title: ask.question,
          requestId,
          requestKind: "permission",
          prompt: ask.question,
          ...(ask.summary !== undefined ? { reason: ask.summary } : {}),
          options: ASK_APPROVAL_OPTIONS,
        });
        pushPendingApproval({
          requestId,
          ...(ask.askId !== undefined ? { askId: ask.askId } : {}),
          requestKind: "permission",
          createdAt: new Date(startedAt ?? lastAt).toISOString(),
          detail: ask.question,
          ...(ask.summary !== undefined ? { reason: ask.summary } : {}),
          method: ask.method,
          groupKey: ask.groupKey,
          ...(ask.targetLabel ? { targetLabel: ask.targetLabel } : {}),
          ...(ask.body !== undefined ? { body: ask.body } : {}),
          ...(ask.bodyLabel !== undefined ? { bodyLabel: ask.bodyLabel } : {}),
          options: ASK_APPROVAL_OPTIONS,
          responseCapability: "live",
        });
      };
      /** The exact input the server will execute, so the owner can read the whole command or file before approving. */
      const computerApprovalBody = (name: string, args: Record<string, unknown>) => {
        if (name === "computer_run") {
          const command = typeof args.command === "string" ? args.command : undefined;
          const cwd = typeof args.cwd === "string" && args.cwd !== "" ? args.cwd : undefined;
          return {
            ...(command !== undefined ? { body: command } : {}),
            ...(cwd !== undefined ? { bodyLabel: `In ${cwd}` } : {}),
          };
        }
        if (name === "computer_write_file") {
          const content = typeof args.content === "string" ? args.content : undefined;
          const body =
            content === undefined
              ? undefined
              : args.encoding === "base64"
                ? `Binary content, ${content.length} base64 characters`
                : content;
          const bodyLabel =
            typeof args.path === "string"
              ? `${args.append === true ? "Add to" : "Write"} ${args.path}`
              : undefined;
          return {
            ...(body !== undefined ? { body } : {}),
            ...(bodyLabel !== undefined ? { bodyLabel } : {}),
          };
        }
        return {};
      };
      if (ASK_TOOLS.has(block.name)) {
        if (streaming && !slots.has(block.id)) return;
        const answered = result !== undefined;
        const answeredAt = answered ? result.message.timestamp : undefined;
        if (answeredAt !== undefined && answeredAt > (attemptStartedAt ?? 0)) attemptStartedAt = answeredAt;
        const activeAsk =
          !answered &&
          inCurrentTurn &&
          message.stopReason !== "aborted" &&
          message.stopReason !== "error" &&
          (running
            ? slot !== undefined
              ? slot.status !== "done"
              : isActiveRunAssistant
            : isActiveRunAssistant && message.stopReason === "toolUse" && source.live?.runFailure === undefined);
        const askStatus: OrchestrationV2TurnItemStatus = answered ? (result.aborted ? "interrupted" : "completed") : activeAsk ? "waiting" : "interrupted";
        const record = stepFor(block.id, at);
        const args = block.arguments;
        const text = (value: unknown) => (typeof value === "string" ? value : "");
        const known = TOOL_SENTENCES[block.name];
        const title = known ? fillSentence(known.status[askStatus === "waiting" ? "inProgress" : askStatus === "interrupted" ? "stopped" : "completed"], known.object?.(args)) : null;
        const startedAt = record?.startedAt ?? at;
        const endedAt = askStatus === "waiting" ? null : (record?.endedAt ?? result?.message.timestamp ?? at ?? null);
        const requestId = RuntimeRequestId.make(block.id);
        if (block.name === "request_secret") {
          const reply = result ? resultText(result.message) : "";
          const secretStatus = askStatus === "waiting" ? "pending" : askStatus === "interrupted" ? "cancelled" : /"stored"\s*:\s*true/.test(reply) ? "saved" : "declined";
          const secretTitle = known
            ? fillSentence(
                known.status[
                  secretStatus === "pending"
                    ? "inProgress"
                    : secretStatus === "cancelled"
                      ? "stopped"
                      : secretStatus === "declined" && "declined" in known.status
                        ? "declined"
                        : "completed"
                ],
                known.object?.(args),
              )
            : title;
          const vaultName = text(args.name);
          const origin = text(args.origin);
          const linkUrl = text(args.url) || origin;
          const displayLabel = text(args.label) || vaultName || "SECRET";
          const displayPlaceholder = text(args.placeholder) || vaultName;
          push(block.id, startedAt, endedAt, askStatus, {
            type: "secret_request",
            title: secretTitle,
            label: displayLabel,
            reason: text(args.purpose),
            secretStatus,
            ...(linkUrl ? { url: linkUrl } : {}),
            ...(vaultName ? { vaultName } : {}),
            ...(origin ? { origin } : {}),
            ...(displayPlaceholder ? { placeholder: displayPlaceholder } : {}),
          });
          if (askStatus === "waiting") secretWaiting = true;
          return;
        }
        if (block.name === "ask_owner" && askIsApproval(args)) {
          push(block.id, startedAt, endedAt, askStatus, {
            type: "approval_request",
            title,
            requestId,
            requestKind: "permission",
            prompt: text(args.question),
            ...(text(args.summary) ? { reason: text(args.summary) } : {}),
            options: ASK_APPROVAL_OPTIONS,
          });
          if (askStatus === "waiting")
            pushPendingApproval({
              requestId,
              requestKind: "permission",
              createdAt: new Date(startedAt ?? lastAt).toISOString(),
              detail: text(args.question),
              ...(text(args.summary) ? { reason: text(args.summary) } : {}),
              options: ASK_APPROVAL_OPTIONS,
              responseCapability: "live",
            });
          return;
        }
        const questions = block.name === "request_feedback" ? askQuestions({ options: ["Good", "Needs work"] }, text(args.question), "Feedback") : askQuestions(args, text(args.question));
        push(block.id, startedAt, endedAt, askStatus, { type: "user_input_request", title, requestId, questions });
        if (askStatus === "waiting")
          pushPendingQuestion({ requestId: block.id, questions, dismissible: true });
        return;
      }
      if (block.name === "backend_call") {
        const rpcMethod = typeof block.arguments.method === "string" ? block.arguments.method.trim() : "";
        const rpcPayload =
          block.arguments.payload && typeof block.arguments.payload === "object" && !Array.isArray(block.arguments.payload)
            ? (block.arguments.payload as Record<string, unknown>)
            : undefined;
        if (rpcMethod && isDestructiveRpc(rpcMethod, rpcPayload) && result === undefined) {
          if (streaming && !slots.has(block.id)) return;
          if (activeToolAsk()) {
            const record = stepFor(block.id, at);
            const startedAt = record?.startedAt ?? at;
            const { question, summary, targetLabel } = describeDestructiveRpc(rpcMethod, rpcPayload);
            const serverAsk = source.pendingAsks?.find(
              (ask) => !ask.answered && ask.kind === "approval" && ask.callId === block.id,
            );
            const displayTarget = serverAsk?.targetLabel ?? targetLabel;
            requestApproval(startedAt, {
              question: serverAsk?.question ?? question,
              summary: serverAsk?.summary ?? summary,
              method: serverAsk?.method ?? rpcMethod,
              groupKey: serverAsk?.groupKey ?? rpcMethod,
              ...(serverAsk ? { askId: serverAsk.askId } : {}),
              ...(displayTarget ? { targetLabel: displayTarget } : {}),
            });
            return;
          }
        }
      }
      if (COMPUTER_APPROVAL_TOOLS.has(block.name)) {
        const serverAsk =
          result === undefined
            ? source.pendingAsks?.find((ask) => !ask.answered && ask.kind === "approval" && ask.callId === block.id)
            : undefined;
        if (serverAsk !== undefined) {
          if (streaming && !slots.has(block.id)) return;
          if (activeToolAsk()) {
            const record = stepFor(block.id, at);
            const startedAt = record?.startedAt ?? at;
            const method = serverAsk.method ?? block.name;
            requestApproval(startedAt, {
              question: serverAsk.question,
              ...(serverAsk.summary !== undefined ? { summary: serverAsk.summary } : {}),
              method,
              groupKey: method,
              askId: serverAsk.askId,
              ...computerApprovalBody(block.name, block.arguments),
            });
            return;
          }
        }
      }
      if (block.name === "connect_mcp") {
        const answered = result !== undefined;
        const activeAsk =
          !answered &&
          inCurrentTurn &&
          message.stopReason !== "aborted" &&
          message.stopReason !== "error" &&
          (running
            ? slot !== undefined
              ? slot.status !== "done"
              : isActiveRunAssistant
            : isActiveRunAssistant && message.stopReason === "toolUse" && source.live?.runFailure === undefined);
        const parsedReply = (() => {
          if (!result) return null;
          const raw = resultText(result.message).trim();
          if (!raw.startsWith("{")) return null;
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            return parsed && typeof parsed === "object" ? parsed : null;
          } catch {
            return null;
          }
        })();
        const isPendingOAuth =
          activeAsk &&
          (source.pendingOAuth?.kind === "oauth" ||
            slot?.status === "sleeping" ||
            slot?.status === "waiting");
        const isSettledInteractive = answered && parsedReply?.interactive === true;
        if (isPendingOAuth || isSettledInteractive) {
          const answeredAt = answered ? result.message.timestamp : undefined;
          if (answeredAt !== undefined && answeredAt > (attemptStartedAt ?? 0)) attemptStartedAt = answeredAt;
          const record = stepFor(block.id, at);
          const startedAt = record?.startedAt ?? at;
          const endedAt = isPendingOAuth ? null : (record?.endedAt ?? result?.message.timestamp ?? at ?? null);
          const oauth = isPendingOAuth && source.pendingOAuth?.kind === "oauth" ? source.pendingOAuth : null;
          const argStr = (value: unknown): string | undefined =>
            typeof value === "string" && value.trim() ? value.trim() : undefined;
          const serverName =
            oauth?.serverName ||
            (typeof parsedReply?.server === "string" && parsedReply.server) ||
            argStr(block.arguments.name) ||
            argStr(block.arguments.composioToolkit) ||
            argStr(block.arguments.url) ||
            "MCP Server";
          const serverUrl =
            oauth?.serverUrl ||
            (typeof parsedReply?.url === "string" && parsedReply.url) ||
            argStr(block.arguments.url) ||
            "";
          const authMode: "oauth" | "key" | "composio" =
            oauth?.authMode ??
            (parsedReply?.authFlow === "composio" || typeof block.arguments.composioToolkit === "string"
              ? "composio"
              : block.arguments.authMode === "headers"
                ? "key"
                : "oauth");
          const headerName = oauth?.headerName ?? argStr(block.arguments.headerName);
          const headerPrefix =
            oauth?.headerPrefix !== undefined
              ? oauth.headerPrefix
              : typeof block.arguments.headerPrefix === "string"
                ? block.arguments.headerPrefix
                : undefined;
          const toolkitSlug = oauth?.toolkitSlug ?? argStr(block.arguments.composioToolkit);
          const reason = oauth?.reason ?? argStr(block.arguments.purpose);
          const oauthStatus = isPendingOAuth
            ? ("pending" as const)
            : result?.aborted
              ? ("cancelled" as const)
              : parsedReply?.connected === true
                ? ("connected" as const)
                : parsedReply?.reason === "declined" || parsedReply?.reason === "cancelled" || parsedReply?.reason === "Deny"
                  ? ("declined" as const)
                  : ("cancelled" as const);
          const itemStatus: OrchestrationV2TurnItemStatus = isPendingOAuth
            ? "waiting"
            : oauthStatus === "cancelled"
              ? "interrupted"
              : "completed";
          const toolCount = typeof parsedReply?.toolCount === "number" ? parsedReply.toolCount : undefined;
          push(block.id, startedAt, endedAt, itemStatus, {
            type: "oauth_request",
            title: isPendingOAuth ? `Connect ${serverName}` : `${serverName} · ${oauthStatus}`,
            oauthStatus,
            serverName,
            serverUrl,
            authMode,
            ...(oauth?.serverId ? { serverId: oauth.serverId } : {}),
            ...(oauth?.authUrl ? { authUrl: oauth.authUrl } : {}),
            ...(headerName ? { headerName } : {}),
            ...(headerPrefix !== undefined ? { headerPrefix } : {}),
            ...(oauth?.vaultName ? { vaultName: oauth.vaultName } : {}),
            ...(toolkitSlug ? { toolkitSlug } : {}),
            ...(reason ? { reason } : {}),
            ...(toolCount !== undefined ? { toolCount } : {}),
          });
          if (isPendingOAuth) secretWaiting = true;
          return;
        }
      }
      const activeSlot = slot !== undefined && slot.status !== "done";
      const unfinished =
        result === undefined &&
        (streaming ||
          (running &&
            slot?.status !== "done" &&
            (activeSlot || (isActiveRunAssistant && message.stopReason !== "aborted" && message.stopReason !== "error"))));
      const cancelled = result === undefined ? !unfinished && message.stopReason === "aborted" : result.aborted;
      const status: OrchestrationV2TurnItemStatus = unfinished ? "running" : cancelled ? "interrupted" : result?.message.isError ? "failed" : "completed";
      const output = unfinished ? slot?.output : result && (result.message.content.some((part) => part.type === "image") ? { content: result.message.content } : resultText(result.message));
      const record = stepFor(block.id, at);
      const description = typeof block.arguments.description === "string" ? block.arguments.description.trim() : "";
      const known = TOOL_SENTENCES[block.name];
      const sentence = known ? fillSentence(known.status[status === "running" ? "inProgress" : status === "interrupted" ? "stopped" : status === "failed" ? "failed" : "completed"], known.object?.(block.arguments)) : null;
      const title = description !== "" ? description : sentence;
      const kind = toolKind(block.name);
      const args = block.arguments;
      const startAt = record?.startedAt ?? at;
      const endAt = unfinished ? null : (record?.endedAt ?? result?.message.timestamp ?? at ?? null);

      if (block.name === "spawn_subagent") {
        const sub = source.subagentsByCallId?.get(block.id);
        const taskText = typeof args.task === "string" ? args.task : "";
        const subTitle =
          sub?.title ||
          (typeof args.title === "string" && args.title.trim()) ||
          taskText.split(/\r?\n/)[0]?.trim().slice(0, 48) ||
          "Subagent";
        const subStatus: OrchestrationV2TurnItemStatus =
          sub?.status === "queued"
            ? "pending"
            : (sub?.status ??
              (status === "completed"
                ? "completed"
                : status === "failed"
                  ? "failed"
                  : status === "interrupted"
                    ? "cancelled"
                    : "running"));
        const subStart = sub?.startedAt ?? startAt;
        const subEnd = sub?.endedAt ?? endAt;
        push(block.id, subStart, subEnd, subStatus, {
          type: "subagent",
          origin: "app_owned",
          subagentId: NodeId.make(sub?.taskId ?? block.id),
          childThreadId: sub?.childThreadId ? ThreadId.make(sub.childThreadId) : null,
          providerInstanceId: "kiko" as never,
          driver: "kiko" as never,
          title: subTitle,
          prompt: sub?.prompt ?? taskText,
          ...(sub?.progress ? { progress: sub.progress } : {}),
          result: sub?.result ?? (typeof output === "string" ? output : null),
        });
        return;
      }

      if (status === "running" && block.name === "show_surface") {
        const partial = parseStreamingSurface(args);
        if (partial.layout.length > 0 || partial.title || partial.pendingTail) {
          const surfaceId = partial.id || block.id;
          const surface: SurfaceDocument = {
            id: surfaceId,
            version: 0,
            ...(partial.title ? { title: partial.title } : {}),
            ...(partial.palette !== undefined ? { palette: partial.palette } : {}),
            layout: partial.layout,
            data: partial.data,
            status: "open",
            updatedAt: startAt ?? Date.now(),
            streaming: true,
            ...(partial.pendingTail ? { pendingTail: partial.pendingTail } : {}),
          };
          const existing = surfaceCardBySurfaceId.get(surface.id);
          if (existing) {
            setCard(existing.cardId, { type: "surface", surface });
            return;
          }
          const itemId = push(block.id, startAt, null, "running", {
            type: "dynamic_tool",
            title: surface.title ?? null,
            toolName: "t3-code.send_to_user",
            input: {},
            output: {},
          });
          const cardId = String(itemId);
          replaceLastItem((lastItem) => ({ ...lastItem, output: { sentMessage: `kiko-card:${cardId}` } }) as OrchestrationV2TurnItem);
          setCard(cardId, { type: "surface", surface });
          setSurfaceCard(surface.id, { cardId, createdInRunId: runId, createdInTurn: turnKey });
          return;
        }
      }

      if (status === "running" && (block.name === "html_render" || block.name === "render_html")) {
        const visualTitle = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Visual";
        const height = typeof args.height === "number" && Number.isFinite(args.height) ? args.height : HTML_RENDER_DEFAULT_HEIGHT;
        push(block.id, startAt, null, "running", {
          type: "dynamic_tool",
          title: visualTitle,
          toolName: "t3-code.html_render",
          input: {},
          output: {
            htmlRender: {
              attachmentId: `streaming:${block.id}`,
              title: visualTitle,
              height,
            },
          },
        });
        return;
      }

      if (status === "completed") {
        const parsed = parseResultObject(result?.message);
        const strArg = (v: unknown) => (typeof v === "string" ? v : "");

        if (block.name === "propose_plan") {
          const planTitle = strArg(parsed?.title) || strArg(args.title) || "Proposed plan";
          const rawMarkdown =
            strArg(parsed?.markdown) ||
            strArg(args.markdown) ||
            [
              Array.isArray(args.steps) ? args.steps.map((step, i) => `${i + 1}. ${String(step)}`).join("\n") : "",
              strArg(args.notes),
            ]
              .filter(Boolean)
              .join("\n\n");
          if (rawMarkdown) {
            const markdown = /^#\s+/.test(rawMarkdown.trimStart()) ? rawMarkdown : `# ${planTitle}\n\n${rawMarkdown}`;
            push(block.id, startAt, endAt, "completed", {
              type: "proposed_plan",
              planId: PlanId.make(block.id),
              markdown,
              streaming: false,
            });
            return;
          }
        }

        if ((block.name === "html_render" || block.name === "render_html") && parsed && typeof parsed.id === "string") {
          const visualId = parsed.id;
          const version = typeof parsed.version === "number" ? parsed.version : 1;
          const visualTitle = strArg(parsed.title) || strArg(args.title) || "Visual";
          const height = typeof parsed.height === "number" && Number.isFinite(parsed.height) ? parsed.height : HTML_RENDER_DEFAULT_HEIGHT;
          const htmlOutput = {
            htmlRender: {
              attachmentId: `${visualId}:v${version}`,
              title: visualTitle,
              height,
            },
          };
          const prevId = htmlItemIdByVisualId.get(visualId);
          if (prevId !== undefined) {
            ensureItemsOwned();
            const prevIdx = items.findIndex((item) => item.id === prevId);
            const prev = prevIdx >= 0 ? items[prevIdx] : undefined;
            if (prev && prev.type === "dynamic_tool") {
              const updatedTs = endAt ?? startAt;
              items[prevIdx] = {
                ...prev,
                title: visualTitle,
                output: htmlOutput,
                ...(endAt !== null ? { completedAt: DateTime.makeUnsafe(endAt) } : {}),
                ...(updatedTs !== undefined ? { updatedAt: DateTime.makeUnsafe(updatedTs) } : {}),
              };
              return;
            }
          }
          const addedId = push(block.id, startAt, endAt, "completed", {
            type: "dynamic_tool",
            title: visualTitle,
            toolName: "t3-code.html_render",
            input: {},
            output: htmlOutput,
          });
          setHtmlItem(visualId, addedId);
          return;
        }

        if (
          (block.name === "show_visual" && args.dryRun !== true && parsed?.dryRun !== true) ||
          (block.name === "show_surface" && (isOpenUICode(args.code) || isVisualSpec(args.spec)))
        ) {
          const openui = isOpenUICode(args.code)
            ? args.code.trim()
            : isOpenUICode(parsed?.openui)
              ? parsed.openui.trim()
              : undefined;
          const spec = isVisualSpec(args.spec) ? args.spec : undefined;
          const state =
            typeof args.state === "object" && args.state !== null && !Array.isArray(args.state)
              ? (args.state as Record<string, unknown>)
              : undefined;
          if (openui || spec) {
            const visualTitle = strArg(args.title);
            const surface: SurfaceDocument = {
              id: strArg(parsed?.id) || strArg(args.id) || block.id,
              version: typeof parsed?.version === "number" ? parsed.version : 1,
              ...(visualTitle ? { title: visualTitle } : {}),
              ...(openui ? { openui } : {}),
              layout: [],
              data: state ?? spec?.state ?? {},
              ...(spec ? { visualSpec: spec } : {}),
              status: parsed?.status === "closed" ? "closed" : "open",
              updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : (endAt ?? Date.now()),
            };
            const existing = surfaceCardBySurfaceId.get(surface.id);
            if (existing) {
              setCard(existing.cardId, { type: "surface", surface });
              return;
            }
            const itemId = push(block.id, startAt, endAt, "completed", {
              type: "dynamic_tool",
              title: surface.title ?? null,
              toolName: "t3-code.send_to_user",
              input: {},
              output: {},
            });
            const cardId = String(itemId);
            replaceLastItem((lastItem) => ({ ...lastItem, output: { sentMessage: `kiko-card:${cardId}` } }) as OrchestrationV2TurnItem);
            setCard(cardId, { type: "surface", surface });
            setSurfaceCard(surface.id, { cardId, createdInRunId: runId, createdInTurn: turnKey });
            return;
          }
        }

        if (block.name === "update_visual") {
          const targetId = strArg(parsed?.id) || strArg(args.id);
          const existing = targetId ? surfaceCardBySurfaceId.get(targetId) : undefined;
          const existingCard = existing ? cardsById.get(existing.cardId) : undefined;
          if (existing && existingCard?.type === "surface") {
            const cur = existingCard.surface;
            const nextStatus =
              args.close === true || args.status === "closed" || parsed?.status === "closed"
                ? "closed"
                : args.status === "open"
                  ? "open"
                  : cur.status;
            if (
              nextStatus === "closed" &&
              existing.createdInRunId !== null &&
              existing.createdInRunId === runId &&
              existing.createdInTurn === turnKey
            ) {
              ensureItemsOwned();
              const marker = `kiko-card:${existing.cardId}`;
              const idx = items.findIndex(
                (item) =>
                  item.type === "dynamic_tool" &&
                  item.toolName === "t3-code.send_to_user" &&
                  typeof item.output === "object" &&
                  item.output !== null &&
                  // Also match the legacy pre-rename marker so a closed surface still removes its item.
                  ((item.output as { sentMessage?: unknown }).sentMessage === marker ||
                    (item.output as { sentMessage?: unknown }).sentMessage === `tock-card:${existing.cardId}`),
              );
              if (idx >= 0) {
                items.splice(idx, 1);
                if (idx < attemptStartIndex) attemptStartIndex -= 1;
                for (let i = idx; i < items.length; i += 1) {
                  items[i] = { ...items[i]!, ordinal: i };
                }
              }
              deleteCard(existing.cardId);
              if (targetId) deleteSurfaceCard(targetId);
              return;
            }

            let nextOpenUI = cur.openui;
            if (isOpenUICode(args.code)) {
              nextOpenUI = args.code.trim();
            } else if (isOpenUICode(args.patch)) {
              nextOpenUI = mergeOpenUI(cur.openui ?? "", args.patch);
            }
            const nextSpec = isVisualSpec(args.spec) ? args.spec : cur.visualSpec;
            const nextData =
              typeof args.state === "object" && args.state !== null && !Array.isArray(args.state)
                ? { ...cur.data, ...(args.state as Record<string, unknown>) }
                : (nextSpec?.state ?? cur.data);
            const nextTitle = typeof args.title === "string" ? args.title.trim().slice(0, 120) : cur.title;
            const nextVersion = typeof parsed?.version === "number" ? parsed.version : cur.version + 1;
            const updatedSurface: SurfaceDocument = {
              id: cur.id,
              version: nextVersion,
              ...(nextTitle ? { title: nextTitle } : {}),
              ...(nextOpenUI ? { openui: nextOpenUI } : {}),
              layout: cur.layout,
              data: nextData,
              ...(nextSpec ? { visualSpec: nextSpec } : {}),
              status: nextStatus,
              updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : (endAt ?? Date.now()),
            };
            setCard(existing.cardId, { type: "surface", surface: updatedSurface });
            return;
          }
          return;
        }

        if (block.name === "show_surface") {
          const legacySurface = parsed?.surface as SurfaceDocument | undefined;
          let surface: SurfaceDocument | undefined;
          if (legacySurface && typeof legacySurface.id === "string" && Array.isArray(legacySurface.layout)) {
            surface = legacySurface;
          } else {
            const checked = validateSurface(args.layout, args.data);
            if (checked.layout.length > 0) {
              const palette = normalizePalette(args.palette);
              const surfaceTitle = strArg(args.title);
              surface = {
                id: strArg(parsed?.id) || strArg(args.id) || block.id,
                version: typeof parsed?.version === "number" ? parsed.version : 1,
                ...(surfaceTitle ? { title: surfaceTitle } : {}),
                ...(palette !== undefined ? { palette } : {}),
                layout: checked.layout,
                data: checked.data,
                status: parsed?.status === "closed" ? "closed" : "open",
                updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : (endAt ?? Date.now()),
              };
            }
          }
          if (surface) {
            const existing = surfaceCardBySurfaceId.get(surface.id);
            if (existing) {
              setCard(existing.cardId, { type: "surface", surface });
              return;
            }
            const itemId = push(block.id, startAt, endAt, "completed", {
              type: "dynamic_tool",
              title: surface.title ?? null,
              toolName: "t3-code.send_to_user",
              input: {},
              output: {},
            });
            const cardId = String(itemId);
            replaceLastItem((lastItem) => ({ ...lastItem, output: { sentMessage: `kiko-card:${cardId}` } }) as OrchestrationV2TurnItem);
            setCard(cardId, { type: "surface", surface });
            setSurfaceCard(surface.id, { cardId, createdInRunId: runId, createdInTurn: turnKey });
            return;
          }
        }

        if (block.name === "update_surface") {
          const legacySurface = parsed?.surface as SurfaceDocument | undefined;
          const targetId = legacySurface?.id || strArg(parsed?.id) || strArg(args.id);
          const existing = targetId ? surfaceCardBySurfaceId.get(targetId) : undefined;
          const existingCard = existing ? cardsById.get(existing.cardId) : undefined;
          if (existing && existingCard?.type === "surface") {
            const nextStatus =
              legacySurface?.status === "closed" || args.close === true || parsed?.status === "closed"
                ? "closed"
                : existingCard.surface.status;
            if (
              nextStatus === "closed" &&
              existing.createdInRunId !== null &&
              existing.createdInRunId === runId &&
              existing.createdInTurn === turnKey
            ) {
              ensureItemsOwned();
              const marker = `kiko-card:${existing.cardId}`;
              const idx = items.findIndex(
                (item) =>
                  item.type === "dynamic_tool" &&
                  item.toolName === "t3-code.send_to_user" &&
                  typeof item.output === "object" &&
                  item.output !== null &&
                  // Also match the legacy pre-rename marker so a closed surface still removes its item.
                  ((item.output as { sentMessage?: unknown }).sentMessage === marker ||
                    (item.output as { sentMessage?: unknown }).sentMessage === `tock-card:${existing.cardId}`),
              );
              if (idx >= 0) {
                items.splice(idx, 1);
                if (idx < attemptStartIndex) attemptStartIndex -= 1;
                for (let i = idx; i < items.length; i += 1) {
                  items[i] = { ...items[i]!, ordinal: i };
                }
              }
              deleteCard(existing.cardId);
              if (targetId) deleteSurfaceCard(targetId);
              return;
            }
            if (legacySurface && Array.isArray(legacySurface.layout)) {
              setCard(existing.cardId, { type: "surface", surface: legacySurface });
              return;
            }
            const cur = existingCard.surface;
            const patches = Array.isArray(args.data)
              ? args.data.filter(
                  (p): p is SurfaceDataPatch =>
                    typeof p === "object" && p !== null && typeof (p as { path?: unknown }).path === "string",
                )
              : [];
            const nextData = patches.length > 0 ? applyDataPatches(cur.data, patches) : cur.data;
            let nextLayout = cur.layout;
            if (args.layout !== undefined) {
              const checked = validateSurface(args.layout, nextData);
              if (checked.layout.length > 0) nextLayout = checked.layout;
            }
            const nextTitle = typeof args.title === "string" ? args.title.trim().slice(0, 120) : cur.title;
            const nextPalette = args.palette !== undefined ? normalizePalette(args.palette) : cur.palette;
            const nextVersion = typeof parsed?.version === "number" ? parsed.version : cur.version + 1;
            const updatedSurface: SurfaceDocument = {
              id: cur.id,
              version: nextVersion,
              ...(nextTitle ? { title: nextTitle } : {}),
              ...(nextPalette !== undefined ? { palette: nextPalette } : {}),
              layout: nextLayout,
              data: nextData,
              status: nextStatus,
              updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : (endAt ?? Date.now()),
            };
            setCard(existing.cardId, { type: "surface", surface: updatedSurface });
            return;
          }
          return;
        }

        if (block.name === "slate_publish" && parsed?.ok === true) {
          const appObj =
            typeof parsed.app === "object" && parsed.app !== null && !Array.isArray(parsed.app)
              ? (parsed.app as Record<string, unknown>)
              : undefined;
          const slug = strArg(appObj?.slug);
          const appId = strArg(appObj?.id);
          if (slug && appId) {
            const title = strArg(appObj?.title) || strArg(args.title) || slug;
            const description = strArg(appObj?.description) || strArg(args.description) || undefined;
            const surface = appObj?.surface === "document" ? "document" : "product";
            const visibility = appObj?.visibility === "public" ? "public" : "private";
            const versionNumber =
              typeof parsed.versionNumber === "number"
                ? parsed.versionNumber
                : typeof appObj?.versionNumber === "number"
                  ? appObj.versionNumber
                  : 1;
            setCard(block.id, {
              type: "slate",
              appId,
              slug,
              title,
              ...(description ? { description } : {}),
              surface,
              visibility,
              versionNumber,
            });
            push(block.id, startAt, endAt, "completed", {
              type: "dynamic_tool",
              title,
              toolName: "t3-code.send_to_user",
              input: {},
              output: { sentMessage: `kiko-card:${block.id}` },
            });
            return;
          }
        }

        if (block.name === "draft_message") {
          const body = strArg(args.body);
          if (body) {
            setCard(block.id, {
              type: "draft",
              to: typeof args.to === "string" ? args.to : undefined,
              subject: typeof args.subject === "string" ? args.subject : undefined,
              body,
              channel: strArg(args.channel) || "Draft",
            });
            push(block.id, startAt, endAt, "completed", {
              type: "dynamic_tool",
              title: strArg(args.subject) || "Draft",
              toolName: "t3-code.send_to_user",
              input: {},
              output: { sentMessage: `kiko-card:${block.id}` },
            });
            return;
          }
        }

        if (block.name === "routine_upsert") {
          const name = strArg(args.name);
          if (name) {
            const routineId = strArg(parsed?.id) || strArg(args.id) || undefined;
            setCard(block.id, {
              type: "routine",
              ...(routineId ? { routineId } : {}),
              name,
              scheduleType: strArg(args.scheduleType) || "interval",
              schedule: strArg(args.schedule),
              prompt: strArg(args.prompt),
              enabled: typeof args.enabled === "boolean" ? args.enabled : true,
            });
            push(block.id, startAt, endAt, "completed", {
              type: "dynamic_tool",
              title: name,
              toolName: "t3-code.send_to_user",
              input: {},
              output: { sentMessage: `kiko-card:${block.id}` },
            });
            return;
          }
        }

        if (block.name === "memory_manage" && args.action === "save_skill") {
          const name = strArg(parsed?.name) || strArg(args.name);
          if (name) {
            const channels = Array.isArray(parsed?.channels) ? parsed.channels.map(String) : undefined;
            setCard(block.id, {
              type: "skill",
              name,
              description: strArg(args.description) || undefined,
              channels,
            });
            push(block.id, startAt, endAt, "completed", {
              type: "dynamic_tool",
              title: name,
              toolName: "t3-code.send_to_user",
              input: {},
              output: { sentMessage: `kiko-card:${block.id}` },
            });
            return;
          }
        }
      }

      if (block.name === "computer_run") {
        const parsed = typeof output === "string" ? parseComputerRunResult(output) : undefined;
        push(block.id, startAt, endAt, status, {
          type: "command_execution",
          title,
          input: computerRunInput(args),
          ...(parsed === undefined ? {} : { output: parsed.output }),
          ...(!unfinished && !cancelled && parsed?.exitCode !== undefined ? { exitCode: parsed.exitCode } : {}),
        });
        return;
      }
      if (block.name === "computer_write_file") {
        const content = typeof args.content === "string" && args.encoding !== "base64" ? args.content : "";
        push(block.id, startAt, endAt, status, {
          type: "file_change",
          title,
          fileName: typeof args.path === "string" ? args.path : "",
          newStr: content,
          additions: content === "" ? 0 : content.split("\n").length,
        });
        return;
      }
      if (kind === "read" && (block.name === "computer_read_file" || block.name === "computer_list_files")) {
        push(block.id, startAt, endAt, status, {
          type: "dynamic_tool",
          title,
          toolName: READ_TOOL,
          input: computerReadInput(args),
          ...(output === undefined ? {} : { output }),
        });
        return;
      }
      if (kind === "execute" && typeof output !== "object") {
        const code = typeof args.code === "string" ? args.code : JSON.stringify(args);
        push(block.id, startAt, endAt, status, {
          type: "command_execution",
          title,
          input: `${block.name}${description ? " # " + description : ""}\n${code}`,
          ...(typeof output === "string" ? { output } : {}),
          ...(unfinished || cancelled ? {} : { exitCode: status === "failed" ? 1 : 0 }),
        });
        return;
      }
      if (kind === "edit" && typeof args.name === "string") {
        const content = typeof args.content === "string" ? args.content : "";
        push(block.id, startAt, endAt, status, { type: "file_change", title, fileName: args.name, newStr: content, additions: content === "" ? 0 : content.split("\n").length });
        return;
      }
      push(block.id, startAt, endAt, status, {
        type: "dynamic_tool",
        title,
        toolName: kind === "read" ? READ_TOOL : block.name,
        input: args,
        ...(output === undefined ? {} : { output }),
      });
    });
    if (streaming) return;
    const ended = message.timestamp === undefined ? undefined : source.steps[`${message.timestamp}:message`]?.endedAt;
    if (ended !== undefined && ended > lastAt) lastAt = ended;
    lastStop = message.stopReason;
    if (message.stopReason === "aborted") {
      if (followedByUser && runId !== null) {
        ensureItemsOwned();
        const attemptId = RunAttemptId.make(`${runId}:attempt:${attemptOrdinal}`);
        const rootNodeId = NodeId.make(`node:${attemptId}`);
        const completedAt = DateTime.makeUnsafe(at ?? lastAt);
        for (let i = attemptStartIndex; i < items.length; i += 1) {
          const item = items[i]!;
          if (item.runId === runId && item.type !== "user_message") {
            items[i] = { ...item, nodeId: rootNodeId } as OrchestrationV2TurnItem;
          }
        }
        pushAttempt({
          id: attemptId,
          runId,
          attemptOrdinal,
          rootNodeId,
          status: "superseded",
          startedAt: DateTime.makeUnsafe(runStartedAt ?? lastAt),
          completedAt,
          updatedAt: completedAt,
        } as unknown as OrchestrationV2RunAttempt);
        steeredFromRunId = runId;
      } else {
        push(`${key}:stopped`, at, at ?? null, "completed", { type: "run_interrupt_result", message: "Stopped" });
      }
    }
    if (message.stopReason === "error" && message.errorMessage) {
      errorChain ??= { id: `${key}:error`, startedAt: at, endedAt: at, count: 0, message: message.errorMessage };
      errorChain.count += 1;
      errorChain.endedAt = at;
      errorChain.message = message.errorMessage;
    }
  };

  let builtVisiblePrefix: ReadonlyArray<OrchestrationV2ProjectedTurnItem> | undefined;
  if (!cacheHit && flat) {
    // O(N) reverse pass to know whether each assistant message is followed by a user message (eliminates O(N^2) flat.slice).
    const followedByUserFlags = new Uint8Array(flat.length);
    let nextRole: "user" | "assistant" | null = null;
    let lastUserIndex = -1;
    let lastAssistantIndex = -1;
    for (let i = flat.length - 1; i >= 0; i -= 1) {
      const msg = flat[i]!.message;
      if (msg.role === "assistant") {
        if (lastAssistantIndex === -1) lastAssistantIndex = i;
        if (nextRole === "user") followedByUserFlags[i] = 1;
        for (const block of msg.content) {
          if (block.type === "toolCall" && !lastCallIndexById.has(block.id)) lastCallIndexById.set(block.id, i);
        }
        nextRole = "assistant";
      } else if (msg.role === "user") {
        if (lastUserIndex === -1) lastUserIndex = i;
        nextRole = "user";
      }
    }
    let position = 0;
    for (let i = 0; i < flat.length; i += 1) {
      const { entry, message, index, key } = flat[i]!;
      position += 1;
      reading = position;
      if (message.role === "user") user(entry, message, key, index);
      else if (message.role === "assistant") {
        assistant(message, key, false, followedByUserFlags[i] === 1, entry.id, true, i > lastUserIndex, i === lastAssistantIndex, i);
      }
    }
    // Cache the settled prefix when all historical tool calls are resolved (independent of live/parting/now).
    if (lastEntry !== undefined && !entryHasUnresolvedCall) {
      const visiblePrefix = items.map(
        (item, pos): OrchestrationV2ProjectedTurnItem => ({
          position: pos,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        }),
      );
      builtVisiblePrefix = visiblePrefix;
      prefixSnapshotCache.set(lastEntry, {
        threadId: source.threadId,
        entriesLength: source.entries.length,
        entries: source.entries.slice(),
        firstEntry: source.entries[0]!,
        steps: source.steps,
        stepsEmpty,
        placed: source.placed,
        placedEmpty,
        subagentsByCallId: source.subagentsByCallId,
        subagentsEmpty,
        items: items.slice(),
        visiblePrefix,
        attempts: attempts.slice(),
        attachmentUrlById: new Map(attachmentUrlById),
        cardsById: new Map(cardsById),
        surfaceCardBySurfaceId: new Map(surfaceCardBySurfaceId),
        htmlItemIdByVisualId: new Map(htmlItemIdByVisualId),
        usedIds: new Map(usedIds),
        savedAt: new Set(savedAt),
        results,
        runId,
        runStartedAt,
        attemptStartedAt,
        lastAt,
        lastStop,
        attemptOrdinal,
        attemptStartIndex,
        steeredFromRunId,
        pendingApprovals: pendingApprovals.slice(),
        pendingQuestions: pendingQuestions.slice(),
        secretWaiting,
        errorChain: errorChain ? { ...errorChain } : null,
      });
    }
  }

  reading = Number.POSITIVE_INFINITY;
  const unsaved = (message: AssistantMessage) => message.timestamp === undefined || !savedAt.has(message.timestamp);
  const generation = source.live?.generation;
  // The message that just finished keeps its place until its entry lands, also while the next one streams.
  if (source.parting && unsaved(source.parting) && source.parting.timestamp !== generation?.message?.timestamp) {
    assistant(source.parting, "parting", false, false, "parting");
  }
  if (generation?.message && unsaved(generation.message)) {
    assistant(generation.message, "live", true, false, "live");
  }
  const retryDelayMs = generation?.retry ? Math.max(0, generation.retry.at - source.now) : null;
  if (errorChain !== null) flushErrors(running ? "retrying" : "settled", retryDelayMs);
  else if (generation?.retry)
    push("live:retry", source.now, null, "running", {
      type: "error",
      failure: { message: generation.retry.error, code: null, retryable: true, class: "provider_error" },
      retry: { attempt: generation.attempt, maxAttempts: null, retryDelayMs },
    });
  const failure = source.live?.runFailure;
  if (!running && failure && failure.reason !== "aborted" && lastStop !== "error")
    push("live:failure", lastAt, lastAt, "failed", {
      type: "error",
      title: "The run stopped",
      failure: { message: failure.detail ?? failure.reason, code: failure.reason, retryable: null, class: "unknown" },
    });

  let visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  if (cacheHit && !itemsOwned) {
    if (tailItems.length === 0) {
      visibleTurnItems = cachedPrefix.visiblePrefix;
    } else {
      const offset = cachedPrefix.visiblePrefix.length;
      const tailProjected = tailItems.map(
        (item, idx): OrchestrationV2ProjectedTurnItem => ({
          position: offset + idx,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        }),
      );
      visibleTurnItems = [...cachedPrefix.visiblePrefix, ...tailProjected];
    }
  } else if (
    builtVisiblePrefix !== undefined &&
    items.length >= builtVisiblePrefix.length &&
    (builtVisiblePrefix.length === 0 || items[builtVisiblePrefix.length - 1] === builtVisiblePrefix[builtVisiblePrefix.length - 1]!.item)
  ) {
    if (items.length === builtVisiblePrefix.length) {
      visibleTurnItems = builtVisiblePrefix;
    } else {
      const offset = builtVisiblePrefix.length;
      const tailProjected = items.slice(offset).map(
        (item, idx): OrchestrationV2ProjectedTurnItem => ({
          position: offset + idx,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        }),
      );
      visibleTurnItems = [...builtVisiblePrefix, ...tailProjected];
    }
  } else {
    visibleTurnItems = items.map(
      (item, pos): OrchestrationV2ProjectedTurnItem => ({
        position: pos,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      }),
    );
  }

  const startedAt = runStartedAt === null ? null : new Date(runStartedAt).toISOString();
  const latestRun: TimelineLatestRun | null =
    runId === null
      ? null
      : {
          runId,
          status: running ? "running" : lastStop === "aborted" || failure?.reason === "aborted" ? "interrupted" : lastStop === "error" || failure ? "failed" : "completed",
          startedAt,
          completedAt: running ? null : new Date(lastAt).toISOString(),
        };
  // Merge server-authoritative pending approval asks: enrich unmatched asks by order and append asks whose
  // tool call does not have a dedicated transcript branch (e.g., artifact mcp_grant_approve).
  const serverApprovals = source.pendingAsks?.filter((ask) => !ask.answered && ask.kind === "approval") ?? [];
  if (serverApprovals.length > 0) {
    const matchedAskIds = new Set<string>();
    const enriched: ThreadPendingApproval[] = pendingApprovals.map((approval, index) => {
      const byCallId = serverApprovals.find(
        (ask) => !matchedAskIds.has(ask.askId) && (ask.callId === approval.requestId || ask.askId === approval.askId),
      );
      const fallback = byCallId ?? (pendingApprovals.length === serverApprovals.length ? serverApprovals[index] : undefined);
      if (!fallback || matchedAskIds.has(fallback.askId)) return approval;
      matchedAskIds.add(fallback.askId);
      return {
        ...approval,
        askId: fallback.askId,
        detail: fallback.question || approval.detail,
        reason: fallback.summary ?? approval.reason,
        ...(fallback.method ? { method: fallback.method } : {}),
        ...(fallback.groupKey ? { groupKey: fallback.groupKey } : {}),
        ...(fallback.targetLabel ? { targetLabel: fallback.targetLabel } : {}),
      };
    });
    for (const ask of serverApprovals) {
      if (matchedAskIds.has(ask.askId)) continue;
      enriched.push({
        requestId: RuntimeRequestId.make(ask.callId ?? ask.askId),
        askId: ask.askId,
        requestKind: "permission",
        createdAt: new Date(ask.createdAt || lastAt).toISOString(),
        detail: ask.question,
        ...(ask.summary ? { reason: ask.summary } : {}),
        ...(ask.method ? { method: ask.method } : {}),
        ...(ask.groupKey ? { groupKey: ask.groupKey } : {}),
        ...(ask.targetLabel ? { targetLabel: ask.targetLabel } : {}),
        options: ASK_APPROVAL_OPTIONS,
        responseCapability: "live",
      });
    }
    pendingApprovals = enriched;
    pendingApprovalsOwned = true;
  }

  const waitingOnOwner = pendingQuestions.length > 0 || pendingApprovals.length > 0 || secretWaiting;
  return {
    visibleTurnItems,
    attempts,
    attachmentUrlById,
    cardsById,
    latestRun,
    runningRunId: running ? runId : null,
    turnWorkId: turnWorkKey(runId),
    // A run parked on the owner's answer is waiting, not working: no Thinking row and no ticking timer.
    isWorking: running && !waitingOnOwner,
    // The live timer counts from the latest send: a steer onto a run that began days ago is a new wait, not a 52h one.
    activeTurnStartedAt: running && !waitingOnOwner && attemptStartedAt !== null ? new Date(attemptStartedAt).toISOString() : null,
    pendingApprovals,
    pendingQuestions,
  };
}

/** @deprecated Alias kept so existing `@kiko/client/tock/turnItems` (formerly `@tock/client`) imports keep working. */

const resultText = (message: ToolResultMessage) => message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

const parseResultObject = (message: ToolResultMessage | undefined): Record<string, unknown> | undefined => {
  if (!message || message.isError) return undefined;
  const text = resultText(message);
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

const routineName = (entry: EntryRecord) => {
  // Accept both the renamed `kiko.routine` kind and the legacy `tock.routine` stored entries.
  if (entry.kind !== "kiko.routine" && entry.kind !== "tock.routine") return undefined;
  const data = entry.data;
  return typeof data === "object" && data !== null && "name" in data && typeof data.name === "string" ? data.name : undefined;
};

const handoffInfo = (
  entry: EntryRecord,
): { readonly fromThreadId: string; readonly fromTitle: string; readonly pushKind?: string } | undefined => {
  if (entry.kind !== "kiko.handoff") return undefined;
  const data = entry.data;
  if (typeof data !== "object" || data === null) return undefined;
  const rec = data as Record<string, unknown>;
  const fromThreadId = typeof rec.fromThreadId === "string" ? rec.fromThreadId.trim() : "";
  const fromTitle = typeof rec.fromTitle === "string" && rec.fromTitle.trim() ? rec.fromTitle.trim() : "another chat";
  const pushKind = typeof rec.pushKind === "string" ? rec.pushKind : undefined;
  return { fromThreadId, fromTitle, ...(pushKind ? { pushKind } : {}) };
};

const abortedResult = (data: unknown) =>
  typeof data === "object" &&
  data !== null &&
  "diagnostics" in data &&
  Array.isArray(data.diagnostics) &&
  data.diagnostics.some((diagnostic: unknown) => typeof diagnostic === "object" && diagnostic !== null && "code" in diagnostic && diagnostic.code === "aborted");
