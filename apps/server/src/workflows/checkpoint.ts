import * as Schema from "effect/Schema";

export const CHECKPOINT_SCHEMA_VERSION = 1 as const;
export const MAX_BURST_RECEIPT_BYTES = 512;
export const MAX_CHECKPOINT_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
export const MAX_CHECKPOINT_COMPRESSED_BYTES = 512 * 1024;
export const MAX_R2_DELETE_BATCH = 1000;

export const WORKFLOW_RUN_KINDS = ["subagent", "routine", "script", "package_loop", "webhook", "email", "followup"] as const;
export type WorkflowRunKind = (typeof WORKFLOW_RUN_KINDS)[number];

export const WorkflowRunKindSchema = Schema.Literals(WORKFLOW_RUN_KINDS);

export const AGENT_BURST_STATUSES = [
  "running",
  "waiting_human",
  "completed",
  "failed",
  "cancelled",
] as const;
export type AgentBurstStatus = (typeof AGENT_BURST_STATUSES)[number];
export const AgentBurstStatusSchema = Schema.Literals(AGENT_BURST_STATUSES);

export const BURST_YIELD_REASONS = [
  "turns",
  "subrequests",
  "wall_ms",
  "waiting_human",
  "completed",
  "max_turns",
  "failed",
  "cancelled",
] as const;
export type BurstYieldReason = (typeof BURST_YIELD_REASONS)[number];

export interface AgentWorkflowParams {
  readonly runId: string;
  readonly ownerHash: string;
  readonly kind: WorkflowRunKind;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly parentThreadId?: string;
  readonly taskId?: string;
  readonly model?: string;
  readonly maxTurns?: number;
  readonly maxBursts?: number;
  readonly trustedTools?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export const WorkflowInterruptSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("approval"),
    id: Schema.String,
    title: Schema.String,
    details: Schema.optionalKey(Schema.String),
    toolKey: Schema.String,
    opKind: Schema.optionalKey(Schema.String),
    args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  Schema.Struct({
    kind: Schema.Literal("input"),
    id: Schema.String,
    prompt: Schema.String,
    schema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
]);
export type WorkflowInterrupt = typeof WorkflowInterruptSchema.Type;

export type WorkflowPrimitive = string | number | boolean | null;

export type WorkflowInterruptInput =
  | WorkflowPrimitive
  | readonly WorkflowPrimitive[]
  | { readonly [key: string]: WorkflowPrimitive };

export interface WorkflowInterruptResolution {
  readonly interruptId?: string;
  readonly approved?: boolean;
  readonly trustTool?: boolean;
  readonly input?: WorkflowInterruptInput;
  readonly inputJson?: string;
  readonly cancelled?: boolean;
  readonly note?: string;
}

export const PendingDoToolOpSchema = Schema.Struct({
  opId: Schema.String,
  idempotencyKey: Schema.String,
  toolName: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
  safeToRepeat: Schema.optionalKey(Schema.Boolean),
});
export type PendingDoToolOp = typeof PendingDoToolOpSchema.Type;

export interface DoToolOpResult {
  readonly opId: string;
  readonly idempotencyKey: string;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
  readonly interrupt?: WorkflowInterrupt;
}

export const AgentToolCallSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
});
export type AgentToolCall = typeof AgentToolCallSchema.Type;

export const AgentTurnMessageSchema = Schema.Struct({
  role: Schema.Literals(["system", "user", "assistant", "tool"]),
  content: Schema.String,
  toolCallId: Schema.optionalKey(Schema.String),
  toolName: Schema.optionalKey(Schema.String),
  toolCalls: Schema.optionalKey(Schema.Array(AgentToolCallSchema)),
  timestamp: Schema.optionalKey(Schema.Number),
});
export type AgentTurnMessage = typeof AgentTurnMessageSchema.Type;

export const AgentBurstStateSchema = Schema.Struct({
  version: Schema.Literal(CHECKPOINT_SCHEMA_VERSION),
  runId: Schema.String,
  ownerHash: Schema.String,
  kind: WorkflowRunKindSchema,
  burstSeq: Schema.Number,
  turnIdx: Schema.Number,
  status: AgentBurstStatusSchema,
  messages: Schema.Array(AgentTurnMessageSchema),
  pendingDoOps: Schema.Array(PendingDoToolOpSchema),
  pendingInterrupt: Schema.NullOr(WorkflowInterruptSchema),
  trustedTools: Schema.Array(Schema.String),
  finalOutput: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  totalSubrequests: Schema.Number,
  updatedAt: Schema.Number,
});
export type AgentBurstState = typeof AgentBurstStateSchema.Type;

/** Compact step return value kept strictly <= 512 B so Workflows never approaches its 1 MiB step-return cap. */
export interface BurstReceipt {
  readonly runId: string;
  readonly burstSeq: number;
  readonly turnIdx: number;
  readonly turnsInBurst: number;
  readonly subrequestsInBurst: number;
  readonly status: AgentBurstStatus;
  readonly yieldReason: BurstYieldReason;
  readonly checkpointKey: string | null;
  readonly checkpointBytes: number;
  readonly interruptId?: string;
  readonly errorCode?: string;
}

export interface CheckpointSizeLimits {
  readonly maxUncompressedBytes?: number;
  readonly maxCompressedBytes?: number;
}

export interface CheckpointSaveResult {
  readonly key: string;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
}

export interface CheckpointCleanupResult {
  readonly deletedKeys: readonly string[];
  readonly deletedCount: number;
}

export interface CheckpointBucketObject {
  readonly arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface CheckpointBucketListResult {
  readonly objects: readonly { readonly key: string }[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

/** Minimal structural subset of Cloudflare `R2Bucket` needed for gzipped checkpoints. */
export interface CheckpointBucket {
  readonly put: (
    key: string,
    value: Uint8Array | ArrayBuffer,
    options?: {
      readonly httpMetadata?: { readonly contentType?: string; readonly contentEncoding?: string };
      readonly customMetadata?: Record<string, string>;
    },
  ) => Promise<unknown>;
  readonly get: (key: string) => Promise<CheckpointBucketObject | null>;
  readonly list: (options?: {
    readonly prefix?: string;
    readonly cursor?: string;
    readonly limit?: number;
  }) => Promise<CheckpointBucketListResult>;
  readonly delete: (keys: string | string[]) => Promise<void>;
}

export class CheckpointKeyError extends Schema.TaggedError<
  CheckpointKeyError,
  { readonly brand: unique symbol }
>()(
  "CheckpointKeyError",
  {
    field: Schema.String,
    value: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `invalid_checkpoint_key:${this.field}:${this.reason}`;
  }
}

export class CheckpointSizeLimitError extends Schema.TaggedError<
  CheckpointSizeLimitError,
  { readonly brand: unique symbol }
>()(
  "CheckpointSizeLimitError",
  {
    phase: Schema.Literals(["uncompressed", "compressed", "receipt"]),
    actual: Schema.Number,
    limit: Schema.Number,
  },
) {
  override get message(): string {
    return `checkpoint_size_limit_exceeded:${this.phase}:${this.actual}>${this.limit}`;
  }
}

export class CheckpointCorruptError extends Schema.TaggedError<
  CheckpointCorruptError,
  { readonly brand: unique symbol }
>()(
  "CheckpointCorruptError",
  {
    key: Schema.optionalKey(Schema.String),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.key
      ? `checkpoint_corrupt:${this.key}:${this.detail}`
      : `checkpoint_corrupt:${this.detail}`;
  }
}

const VALID_KEY_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const decodeBurstState = Schema.decodeUnknownSync(AgentBurstStateSchema);
const isCheckpointSizeLimitError = Schema.is(CheckpointSizeLimitError);

function assertKeySegment(field: "ownerHash" | "runId", raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 128 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    !VALID_KEY_SEGMENT_RE.test(trimmed)
  ) {
    throw new CheckpointKeyError({
      field,
      value: raw.slice(0, 64),
      reason: "must be 1..128 safe path characters [A-Za-z0-9._-] without '..'",
    });
  }
  return trimmed;
}

function assertBurstSeq(burstSeq: number): number {
  if (!Number.isInteger(burstSeq) || burstSeq < 0) {
    throw new CheckpointKeyError({
      field: "burstSeq",
      value: String(burstSeq),
      reason: "must be a non-negative integer",
    });
  }
  return burstSeq;
}

export function workflowCheckpointPrefix(ownerHash: string, runId: string): string {
  const owner = assertKeySegment("ownerHash", ownerHash);
  const run = assertKeySegment("runId", runId);
  return `wf/${owner}/${run}/`;
}

export function workflowCheckpointKey(ownerHash: string, runId: string, burstSeq: number): string {
  const prefix = workflowCheckpointPrefix(ownerHash, runId);
  const seq = assertBurstSeq(burstSeq);
  return `${prefix}b${seq}.bin`;
}

function clipText(raw: string, maxLen: number): string {
  return raw.length <= maxLen ? raw : raw.slice(0, maxLen);
}

export function measureReceiptBytes(receipt: BurstReceipt): number {
  return textEncoder.encode(JSON.stringify(receipt)).byteLength;
}

/** Builds a compact `BurstReceipt` guaranteed to stay <= `MAX_BURST_RECEIPT_BYTES` (512 B). */
export function buildBurstReceipt(input: BurstReceipt): BurstReceipt {
  const base: BurstReceipt = {
    runId: clipText(input.runId, 96),
    burstSeq: input.burstSeq,
    turnIdx: input.turnIdx,
    turnsInBurst: input.turnsInBurst,
    subrequestsInBurst: input.subrequestsInBurst,
    status: input.status,
    yieldReason: input.yieldReason,
    checkpointKey: input.checkpointKey,
    checkpointBytes: input.checkpointBytes,
    ...(input.interruptId !== undefined ? { interruptId: clipText(input.interruptId, 64) } : {}),
    ...(input.errorCode !== undefined ? { errorCode: clipText(input.errorCode, 64) } : {}),
  };

  let size = measureReceiptBytes(base);
  if (size <= MAX_BURST_RECEIPT_BYTES) {
    return base;
  }

  const compact: BurstReceipt = {
    runId: clipText(base.runId, 48),
    burstSeq: base.burstSeq,
    turnIdx: base.turnIdx,
    turnsInBurst: base.turnsInBurst,
    subrequestsInBurst: base.subrequestsInBurst,
    status: base.status,
    yieldReason: base.yieldReason,
    checkpointKey: base.checkpointKey ? clipText(base.checkpointKey, 160) : null,
    checkpointBytes: base.checkpointBytes,
    ...(base.interruptId !== undefined ? { interruptId: clipText(base.interruptId, 32) } : {}),
    ...(base.errorCode !== undefined ? { errorCode: clipText(base.errorCode, 32) } : {}),
  };

  size = measureReceiptBytes(compact);
  if (size > MAX_BURST_RECEIPT_BYTES) {
    throw new CheckpointSizeLimitError({
      phase: "receipt",
      actual: size,
      limit: MAX_BURST_RECEIPT_BYTES,
    });
  }
  return compact;
}

async function readStreamWithCap(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  phase: "compressed" | "uncompressed",
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel("checkpoint_size_limit_exceeded").catch(() => undefined);
        throw new CheckpointSizeLimitError({
          phase,
          actual: total,
          limit: maxBytes,
        });
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export async function encodeWorkflowCheckpoint(
  state: AgentBurstState,
  limits?: CheckpointSizeLimits,
): Promise<{ readonly bytes: Uint8Array; readonly uncompressedBytes: number }> {
  const maxUncompressed = limits?.maxUncompressedBytes ?? MAX_CHECKPOINT_UNCOMPRESSED_BYTES;
  const maxCompressed = limits?.maxCompressedBytes ?? MAX_CHECKPOINT_COMPRESSED_BYTES;

  const validated = decodeBurstState(state);
  const rawBytes = textEncoder.encode(JSON.stringify(validated));
  if (rawBytes.byteLength > maxUncompressed) {
    throw new CheckpointSizeLimitError({
      phase: "uncompressed",
      actual: rawBytes.byteLength,
      limit: maxUncompressed,
    });
  }

  const compressedStream = streamFromBytes(rawBytes).pipeThrough(new CompressionStream("gzip"));
  const compressed = await readStreamWithCap(compressedStream, maxCompressed, "compressed");
  return { bytes: compressed, uncompressedBytes: rawBytes.byteLength };
}

export async function decodeWorkflowCheckpoint(
  bytes: Uint8Array,
  limits?: CheckpointSizeLimits,
  key?: string,
): Promise<AgentBurstState> {
  const maxUncompressed = limits?.maxUncompressedBytes ?? MAX_CHECKPOINT_UNCOMPRESSED_BYTES;
  const maxCompressed = limits?.maxCompressedBytes ?? MAX_CHECKPOINT_COMPRESSED_BYTES;

  if (bytes.byteLength > maxCompressed) {
    throw new CheckpointSizeLimitError({
      phase: "compressed",
      actual: bytes.byteLength,
      limit: maxCompressed,
    });
  }

  let decompressed: Uint8Array;
  try {
    const decompressedStream = streamFromBytes(bytes).pipeThrough(new DecompressionStream("gzip"));
    decompressed = await readStreamWithCap(decompressedStream, maxUncompressed, "uncompressed");
  } catch (err) {
    if (isCheckpointSizeLimitError(err)) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new CheckpointCorruptError({
      ...(key !== undefined ? { key } : {}),
      detail: `gzip_decode_failed:${detail}`,
    });
  }

  let parsed: unknown;
  try {
    const text = textDecoder.decode(decompressed);
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CheckpointCorruptError({
      ...(key !== undefined ? { key } : {}),
      detail: `json_decode_failed:${detail}`,
    });
  }

  try {
    return decodeBurstState(parsed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CheckpointCorruptError({
      ...(key !== undefined ? { key } : {}),
      detail: `schema_validation_failed:${detail}`,
    });
  }
}

export async function saveWorkflowCheckpoint(
  bucket: CheckpointBucket,
  state: AgentBurstState,
  limits?: CheckpointSizeLimits,
): Promise<CheckpointSaveResult> {
  const key = workflowCheckpointKey(state.ownerHash, state.runId, state.burstSeq);
  const { bytes, uncompressedBytes } = await encodeWorkflowCheckpoint(state, limits);
  await bucket.put(key, bytes, {
    httpMetadata: {
      contentType: "application/json",
      contentEncoding: "gzip",
    },
    customMetadata: {
      runId: state.runId,
      ownerHash: state.ownerHash,
      burstSeq: String(state.burstSeq),
      turnIdx: String(state.turnIdx),
      status: state.status,
      uncompressedBytes: String(uncompressedBytes),
    },
  });
  return {
    key,
    compressedBytes: bytes.byteLength,
    uncompressedBytes,
  };
}

export async function loadWorkflowCheckpointByKey(
  bucket: CheckpointBucket,
  key: string,
  limits?: CheckpointSizeLimits,
): Promise<AgentBurstState | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const buf = await obj.arrayBuffer();
  return decodeWorkflowCheckpoint(new Uint8Array(buf), limits, key);
}

export async function loadWorkflowCheckpoint(
  bucket: CheckpointBucket,
  ownerHash: string,
  runId: string,
  burstSeq: number,
  limits?: CheckpointSizeLimits,
): Promise<AgentBurstState | null> {
  const key = workflowCheckpointKey(ownerHash, runId, burstSeq);
  return loadWorkflowCheckpointByKey(bucket, key, limits);
}

export async function cleanupWorkflowCheckpoints(
  bucket: CheckpointBucket,
  ownerHash: string,
  runId: string,
  options?: { readonly keepBurstSeq?: number },
): Promise<CheckpointCleanupResult> {
  const prefix = workflowCheckpointPrefix(ownerHash, runId);
  const keepKey =
    options?.keepBurstSeq !== undefined
      ? workflowCheckpointKey(ownerHash, runId, options.keepBurstSeq)
      : null;

  const keysToDelete: string[] = [];
  let cursor: string | undefined;

  while (true) {
    const listed = await bucket.list({
      prefix,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: MAX_R2_DELETE_BATCH,
    });
    for (const obj of listed.objects) {
      if (keepKey !== null && obj.key === keepKey) continue;
      keysToDelete.push(obj.key);
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  for (let i = 0; i < keysToDelete.length; i += MAX_R2_DELETE_BATCH) {
    const batch = keysToDelete.slice(i, i + MAX_R2_DELETE_BATCH);
    if (batch.length > 0) {
      await bucket.delete(batch);
    }
  }

  return {
    deletedKeys: keysToDelete,
    deletedCount: keysToDelete.length,
  };
}
