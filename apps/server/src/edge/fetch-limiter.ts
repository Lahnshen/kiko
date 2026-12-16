export const CLOUDFLARE_MAX_CONCURRENT_FETCHES = 6;

export interface FetchLimiter {
  readonly acquire: (signal?: AbortSignal) => Promise<() => void>;
  readonly activeCount: () => number;
  readonly waitingCount: () => number;
}

export interface IdleWatchdog {
  readonly touch: () => void;
  readonly stop: () => void;
  readonly idle: () => boolean;
}

interface Waiter {
  readonly resolve: (release: () => void) => void;
  readonly reject: (err: unknown) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const message = reason !== undefined ? String(reason) : "Fetch limiter wait aborted";
  return new DOMException(message, "AbortError");
}

export function createFetchLimiter(limit = CLOUDFLARE_MAX_CONCURRENT_FETCHES): FetchLimiter {
  const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : CLOUDFLARE_MAX_CONCURRENT_FETCHES;
  let active = 0;
  const waiters: Waiter[] = [];

  const createRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      pump();
    };
  };

  const pump = (): void => {
    while (active < max && waiters.length > 0) {
      const waiter = waiters.shift()!;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      active += 1;
      waiter.resolve(createRelease());
    }
  };

  const acquire = (signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (active < max && waiters.length === 0) {
      active += 1;
      return Promise.resolve(createRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        const onAbort = (): void => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          signal.removeEventListener("abort", onAbort);
          reject(abortError(signal));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      waiters.push(waiter);
    });
  };

  return {
    acquire,
    activeCount: () => active,
    waitingCount: () => waiters.length,
  };
}

export interface FetchAbortGuard {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly firstByteDeadline: Promise<never> | null;
  readonly timedOut: () => boolean;
  readonly clearFirstByte: () => void;
  readonly dispose: () => void;
}

export function createFetchAbortGuard(firstByteTimeoutMs: number, externalSignal?: AbortSignal): FetchAbortGuard {
  const controller = new AbortController();
  const onExternalAbort = (): void => { controller.abort(); };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  if (externalSignal?.aborted) controller.abort();

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstByteDeadline: Promise<never> | null = null;
  if (firstByteTimeoutMs > 0) {
    firstByteDeadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("first_byte_timeout"));
      }, firstByteTimeoutMs);
    });
    firstByteDeadline.catch(() => undefined);
  }
  const clearFirstByte = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };
  const dispose = (): void => {
    clearFirstByte();
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };
  return {
    signal: controller.signal,
    abort: () => { controller.abort(); },
    firstByteDeadline,
    timedOut: () => timedOut,
    clearFirstByte,
    dispose,
  };
}

export async function pipeStreamWithAbort(
  source: ReadableStream<Uint8Array>,
  target: WritableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<void> {
  const reader = source.getReader();
  const writer = target.getWriter();
  const releaseLocks = (): void => { try { reader.releaseLock(); writer.releaseLock(); } catch { /* already released */ } };
  let abortAction: Promise<unknown> = Promise.resolve();
  const onAbort = (): void => {
    abortAction = Promise.allSettled([reader.cancel(signal.reason), writer.abort(signal.reason)]);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  let error: unknown = null;
  try {
    while (!signal.aborted) {
      const step = await reader.read();
      if (signal.aborted) break;
      if (step.done) { await writer.close(); break; }
      await writer.write(step.value);
    }
  } catch (err) {
    if (!signal.aborted) error = err;
  }
  signal.removeEventListener("abort", onAbort);
  if (signal.aborted) { await abortAction; releaseLocks(); throw abortError(signal); }
  if (error !== null) {
    await Promise.allSettled([writer.abort(error), reader.cancel(error)]);
    releaseLocks();
    throw error;
  }
  releaseLocks();
}

export function replayStreamWithFirstChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  first: Uint8Array | null,
  done: boolean,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (done) { controller.close(); return; }
      if (first !== null) { controller.enqueue(first); first = null; return; }
      try {
        const next = await reader.read();
        if (next.done) { controller.close(); reader.releaseLock(); } else controller.enqueue(next.value);
      } catch (err) { controller.error(err); reader.releaseLock(); }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export function createIdleWatchdog(idleMs: number, onIdle: () => void): IdleWatchdog {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let fired = false;

  const clear = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = (): void => {
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (stopped || fired) return;
      fired = true;
      onIdle();
    }, idleMs);
  };

  if (idleMs > 0) arm();

  return {
    touch: () => {
      if (!stopped && !fired) arm();
    },
    stop: () => {
      stopped = true;
      clear();
    },
    idle: () => fired,
  };
}
