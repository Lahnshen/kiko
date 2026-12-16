import {
  ComputeTimeoutError,
  executeComputeOperation,
  type ComputeOperationName,
  type ComputeOperationOutputs,
  type ComputeOperationPayloads,
  type ComputeWorkerRequest,
  type DatasetStage,
  type ExtractTextFromFileInput,
  type ExtractTextFromFileResult,
  type ParseCsvInput,
  type ParseCsvResult,
  type RunSandboxedTransformInput,
  type SandboxedTransformResult,
  type TransformDatasetInput,
} from "./compute-worker"

export { ComputeTimeoutError } from "./compute-worker"
export type {
  ComputeOperationName,
  ComputeOperationOutputs,
  ComputeOperationPayloads,
  DatasetAggregateClause,
  DatasetAggregateOperator,
  DatasetFilterClause,
  DatasetFilterOperator,
  DatasetRow,
  DatasetSortClause,
  DatasetStage,
  ExtractTextFromFileInput,
  ExtractTextFromFileResult,
  ParseCsvInput,
  ParseCsvResult,
  RunSandboxedTransformInput,
  SandboxedTransformResult,
  TransformDatasetInput,
} from "./compute-worker"

export const DEFAULT_COMPUTE_TIMEOUT_MS = 3_000

export interface ArtifactComputeClientOptions {
  readonly timeoutMs?: number
  /** Override worker creation; pass `null` to force direct execution (for tests or unsupported environments). */
  readonly workerFactory?: (() => Worker) | null
}

export interface ComputeCallOptions {
  readonly timeoutMs?: number
}

// @effect-diagnostics extendsNativeError:off
export class ComputeOperationError extends Error {
  readonly operation: ComputeOperationName | null
  readonly remoteName: string | undefined
  readonly remoteStack: string | undefined

  constructor(
    operation: ComputeOperationName | null,
    message: string,
    options?: {
      readonly cause?: unknown
      readonly remoteName?: string
      readonly remoteStack?: string
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "ComputeOperationError"
    this.operation = operation
    this.remoteName = options?.remoteName
    this.remoteStack = options?.remoteStack
  }
}

interface PendingComputeCall {
  readonly id: number
  readonly op: ComputeOperationName
  readonly timeoutMs: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeTimeoutMs(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError("timeoutMs must be a positive finite number")
  }
  return value
}

function createBrowserComputeWorker(): Worker {
  return new Worker(new URL("./compute-worker.ts", import.meta.url), {
    type: "module",
    name: "artifact-compute-worker",
  })
}

/**
 * Typed RPC client for the artifact compute worker. Requests are correlated by id; every call is guarded by a hard
 * wall-clock timeout. On timeout the worker is terminated and a fresh worker is spawned so a runaway transform cannot
 * wedge the client. Environments without `Worker` fall back to executing the same pure helpers directly.
 */
export class ArtifactComputeClient {
  private readonly timeoutMs: number
  private readonly workerFactory: (() => Worker) | null
  private workerUnavailable: boolean
  private worker: Worker | null = null
  private nextRequestId = 1
  private readonly pending = new Map<number, PendingComputeCall>()

  constructor(options: ArtifactComputeClientOptions = {}) {
    this.timeoutMs =
      options.timeoutMs === undefined ? DEFAULT_COMPUTE_TIMEOUT_MS : normalizeTimeoutMs(options.timeoutMs)
    if (options.workerFactory === undefined) {
      if (typeof Worker === "function") {
        this.workerFactory = createBrowserComputeWorker
        this.workerUnavailable = false
      } else {
        this.workerFactory = null
        this.workerUnavailable = true
      }
    } else if (options.workerFactory === null) {
      this.workerFactory = null
      this.workerUnavailable = true
    } else {
      this.workerFactory = options.workerFactory
      this.workerUnavailable = false
    }
  }

  call<K extends ComputeOperationName>(
    op: K,
    payload: ComputeOperationPayloads[K],
    options?: ComputeCallOptions,
  ): Promise<ComputeOperationOutputs[K]> {
    let timeoutMs: number
    try {
      timeoutMs = normalizeTimeoutMs(options?.timeoutMs ?? this.timeoutMs)
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }

    const worker = this.spawnWorker()
    if (!worker) return this.executeDirect(op, payload, timeoutMs)

    const id = this.nextRequestId++
    return new Promise<ComputeOperationOutputs[K]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handleTimeout(id, op, timeoutMs)
      }, timeoutMs)
      this.pending.set(id, {
        id,
        op,
        timeoutMs,
        timer,
        resolve: (value) => resolve(value as ComputeOperationOutputs[K]),
        reject,
      })
      try {
        const request = { id, op, payload } as ComputeWorkerRequest
        worker.postMessage(request)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(this.mapOperationError(op, error, timeoutMs))
      }
    })
  }

  transformDataset(
    rows: readonly unknown[],
    stages: readonly DatasetStage[],
    options?: ComputeCallOptions,
  ): Promise<readonly unknown[]> {
    const payload: TransformDatasetInput = { rows, stages }
    return this.call("transformDataset", payload, options)
  }

  parseCsv(input: string | ParseCsvInput, options?: ComputeCallOptions): Promise<ParseCsvResult> {
    const payload: ParseCsvInput = typeof input === "string" ? { text: input } : input
    return this.call("parseCsv", payload, options)
  }

  extractTextFromFile(
    input: ExtractTextFromFileInput,
    options?: ComputeCallOptions,
  ): Promise<ExtractTextFromFileResult> {
    return this.call("extractTextFromFile", input, options)
  }

  runSandboxedTransform(
    input: RunSandboxedTransformInput,
    options?: ComputeCallOptions,
  ): Promise<SandboxedTransformResult> {
    return this.call("runSandboxedTransform", input, options)
  }

  dispose(): void {
    const active = this.worker
    this.worker = null
    if (active) {
      try {
        active.terminate()
      } catch {
        // Worker may already be terminated.
      }
    }
    this.rejectPending((call) => new ComputeOperationError(call.op, "Artifact compute client was disposed"))
  }

  private spawnWorker(): Worker | null {
    if (this.worker) return this.worker
    if (this.workerUnavailable || !this.workerFactory) return null
    let created: Worker
    try {
      created = this.workerFactory()
    } catch {
      // Worker creation failure degrades cleanly to main-thread pure helpers.
      this.workerUnavailable = true
      return null
    }
    this.worker = created
    created.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (this.worker !== created) return
      this.handleWorkerMessage(event.data)
    })
    created.addEventListener("error", (event: ErrorEvent) => {
      if (this.worker !== created) return
      const detail =
        typeof event.message === "string" && event.message.length > 0 ? event.message : "unknown worker error"
      this.handleWorkerCrash(created, `Artifact compute worker crashed: ${detail}`)
    })
    created.addEventListener("messageerror", () => {
      if (this.worker !== created) return
      this.handleWorkerCrash(created, "Artifact compute worker received an unreadable message")
    })
    return created
  }

  private handleWorkerMessage(data: unknown): void {
    if (!isRecord(data) || typeof data.id !== "number") return
    const pending = this.pending.get(data.id)
    if (!pending) return
    this.pending.delete(data.id)
    clearTimeout(pending.timer)
    if (data.ok === true) {
      pending.resolve(data.result)
      return
    }
    if (data.ok === false && isRecord(data.error)) {
      const remoteName = typeof data.error.name === "string" ? data.error.name : "Error"
      const remoteMessage =
        typeof data.error.message === "string" && data.error.message.length > 0
          ? data.error.message
          : "Compute operation failed"
      const remoteStack = typeof data.error.stack === "string" ? data.error.stack : undefined
      if (remoteName === "ComputeTimeoutError") {
        pending.reject(new ComputeTimeoutError(pending.op, pending.timeoutMs))
      } else {
        pending.reject(
          new ComputeOperationError(pending.op, remoteMessage, {
            ...(remoteStack !== undefined ? { remoteStack } : {}),
            remoteName,
          }),
        )
      }
      return
    }
    pending.reject(new ComputeOperationError(pending.op, "Artifact compute worker returned a malformed response"))
  }

  private handleTimeout(id: number, op: ComputeOperationName, timeoutMs: number): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.reject(new ComputeTimeoutError(op, timeoutMs))

    const active = this.worker
    if (!active) return
    this.worker = null
    try {
      active.terminate()
    } catch {
      // Worker may already be terminated.
    }
    this.rejectPending(
      (call) =>
        new ComputeOperationError(
          call.op,
          `Artifact compute worker was terminated because "${op}" timed out after ${timeoutMs}ms`,
        ),
    )
    // Respawn immediately so the next call starts on a clean worker.
    this.spawnWorker()
  }

  private handleWorkerCrash(worker: Worker, message: string): void {
    if (this.worker !== worker) return
    this.worker = null
    try {
      worker.terminate()
    } catch {
      // Worker may already be terminated.
    }
    this.rejectPending((call) => new ComputeOperationError(call.op, message))
  }

  private rejectPending(createError: (pending: PendingComputeCall) => Error): void {
    const inflight = [...this.pending.values()]
    this.pending.clear()
    for (const pending of inflight) {
      clearTimeout(pending.timer)
      pending.reject(createError(pending))
    }
  }

  private async executeDirect<K extends ComputeOperationName>(
    op: K,
    payload: ComputeOperationPayloads[K],
    timeoutMs: number,
  ): Promise<ComputeOperationOutputs[K]> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const execution = Promise.resolve().then(() => executeComputeOperation(op, payload))
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ComputeTimeoutError(op, timeoutMs)), timeoutMs)
    })
    try {
      const result = await Promise.race([execution, timeout])
      return result as ComputeOperationOutputs[K]
    } catch (error) {
      throw this.mapOperationError(op, error, timeoutMs)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private mapOperationError(op: ComputeOperationName, error: unknown, timeoutMs: number): Error {
    if (error instanceof ComputeTimeoutError) return error
    if (error instanceof ComputeOperationError) return error
    if (error instanceof Error && error.name === "ComputeTimeoutError") {
      return new ComputeTimeoutError(op, timeoutMs)
    }
    if (error instanceof Error) {
      return new ComputeOperationError(op, error.message || "Compute operation failed", {
        cause: error,
        remoteName: error.name,
        ...(error.stack !== undefined ? { remoteStack: error.stack } : {}),
      })
    }
    return new ComputeOperationError(op, String(error))
  }
}

let defaultComputeClient: ArtifactComputeClient | null = null

export function getArtifactComputeClient(): ArtifactComputeClient {
  if (!defaultComputeClient) defaultComputeClient = new ArtifactComputeClient()
  return defaultComputeClient
}

export function resetArtifactComputeClientForTests(): void {
  defaultComputeClient?.dispose()
  defaultComputeClient = null
}
