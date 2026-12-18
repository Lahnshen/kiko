import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import { Fallback, LenientArray } from "./lenient"
import { AssistantMessage, Entries, LiveState, OAuthNeedsData, PendingAskItem, QueuedSend, StepRecord } from "./schema"

const LenientOptional = <S extends Schema.Codec<any, any, never, never>>(schema: S) => {
  const decodeValue = Schema.decodeUnknownOption(schema)
  const encodeValue = Schema.encodeUnknownOption(schema)
  return Schema.optional(
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.UndefinedOr(Schema.toType(schema)), {
        decode: SchemaGetter.transform((value: unknown) =>
          value === undefined || value === null ? undefined : Option.getOrUndefined(decodeValue(value)),
        ),
        encode: SchemaGetter.transform((value: S["Type"] | undefined) =>
          value === undefined ? undefined : Option.getOrElse(encodeValue(value), () => value as unknown),
        ),
      }),
    ),
  )
}

const LenientOptionalNullOr = <S extends Schema.Codec<any, any, never, never>>(schema: S, onInvalid: S["Type"] | null | undefined) => {
  const decodeValue = Schema.decodeUnknownOption(schema)
  const encodeValue = Schema.encodeUnknownOption(schema)
  return Schema.optional(
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.UndefinedOr(Schema.NullOr(Schema.toType(schema))), {
        decode: SchemaGetter.transform((value: unknown) => {
          if (value === undefined) return undefined
          if (value === null) return null
          return Option.getOrElse(decodeValue(value), () => onInvalid)
        }),
        encode: SchemaGetter.transform((value: S["Type"] | null | undefined) => {
          if (value === undefined || value === null) return value
          return Option.getOrElse(encodeValue(value), () => value as unknown)
        }),
      }),
    ),
  )
}

/** A send the server placed into the transcript: the operationId the client minted, and the entry that carries it. */
const Placed = Schema.Struct({ operationId: Schema.String, entryId: Schema.String })
export type Placed = typeof Placed.Type

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const ChatWindowSchema = Schema.Struct({ hasOlder: Schema.Boolean, oldestCursor: Schema.NullOr(Schema.String) })

/**
 * Everything a client needs to render one chat, at one sequence of its stream (t3code's thread snapshot). Sent first on a
 * subscribe whose cursor the server cannot resume, and after a gap. `streaming` is the answer being generated, which the
 * logged events never carry.
 */
export const ChatSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  streamId: Schema.String,
  seq: Seq,
  entries: Entries,
  live: Fallback(Schema.NullOr(LiveState), null),
  streaming: Fallback(Schema.NullOr(AssistantMessage), null),
  /** The streamed answer's revision, so the appends after the snapshot apply on top of it. */
  rev: Fallback(Seq, 0),
  steps: LenientArray(StepRecord),
  queued: LenientArray(QueuedSend),
  placed: LenientArray(Placed),
  /** The snapshot holds the newest entries only (contract C4); older ones come from `chat.history`. Absent: none older. */
  window: Schema.optionalKey(ChatWindowSchema),
  /** Live pending OAuth / MCP connect ask metadata so unlisted threads (e.g. MAIN_THREAD_ID) hydrate inline cards on subscribe. */
  pendingOAuth: LenientOptionalNullOr(OAuthNeedsData, null),
  /** Server-authoritative unanswered asks (approvals, questions, secrets, OAuth) currently blocking this chat. */
  pendingAsks: LenientOptional(LenientArray(PendingAskItem)),
})
export type ChatSnapshot = typeof ChatSnapshot.Type

/**
 * One logged change to a chat, at the next sequence of its stream: entries that are new, the run's live state (without the
 * answer being generated), the step records that changed, the queue, the sends placed into the transcript, and an error.
 * A field that is absent did not change.
 */
export const ChatUpdate = Schema.Struct({
  type: Schema.Literal("update"),
  seq: Seq,
  entries: LenientOptional(Entries),
  live: LenientOptionalNullOr(LiveState, undefined),
  steps: LenientOptional(LenientArray(StepRecord)),
  queued: LenientOptional(LenientArray(QueuedSend)),
  placed: LenientOptional(LenientArray(Placed)),
  error: LenientOptionalNullOr(Schema.String, null),
})
export type ChatUpdate = typeof ChatUpdate.Type

/**
 * The answer being generated and running tool output, never logged (t3code streams provider deltas the same way). It
 * carries the stream's current sequence and applies only on it; `rev` orders these within it. `message` replaces the
 * answer, `append` adds text to its blocks, `outputs` replaces running tool output by call id.
 */
const ChatStreaming = Schema.Struct({
  type: Schema.Literal("streaming"),
  seq: Seq,
  rev: Seq,
  message: LenientOptionalNullOr(AssistantMessage, null),
  append: LenientOptional(LenientArray(Schema.Struct({ index: Seq, text: Schema.String }))),
  outputs: LenientOptional(Schema.Record(Schema.String, Schema.String)),
  /**
   * Side replies being written while a run works, by the operationId of the send they answer: the whole text so far, or
   * null once the reply is gone (its `kiko.midrun` entry landed, or it failed). Sent without a new `rev`, so it never
   * moves the main answer's stream; a client that does not know the field ignores the event.
   */
  midrun: LenientOptional(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  /** The side replies in `midrun` that are whole: draw them finished, nothing more is coming for them. */
  midrunDone: LenientOptional(LenientArray(Schema.String)),
})
export type ChatStreaming = typeof ChatStreaming.Type

/** The stored events after the client's cursor have all been sent: from here on the stream is live. */
const ChatSynced = Schema.Struct({
  type: Schema.Literal("synced"),
  seq: Seq,
  pendingOAuth: LenientOptionalNullOr(OAuthNeedsData, undefined),
  pendingAsks: LenientOptional(LenientArray(PendingAskItem)),
})
export type ChatSynced = typeof ChatSynced.Type

export const ChatEvent = Schema.Union([ChatSnapshot, ChatUpdate, ChatStreaming, ChatSynced])
export type ChatEvent = typeof ChatEvent.Type

/** How the server joins sends it folds into one turn: their texts, in the order they were sent. */
export const FOLDED_SEND_SEPARATOR = "\n\n"
