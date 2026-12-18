import { expect, it } from "vitest"
import { threadWriteMode } from "./storage-worker"

it("enforces stream-seq monotonicity and never lets an older larger cache block a newer window", () => {
  const stream = { streamId: "s", seq: 5 }
  const window = { oldestCursor: "b", hasOlder: true }
  const prior = { sessionId: "chat", stream, window, count: 2, updatedAt: 10 }
  expect(threadWriteMode(prior, stream, 3, window)).toBe("tail")
  expect(threadWriteMode(prior, stream, 3, { oldestCursor: "a", hasOlder: false })).toBe("replace")
  expect(threadWriteMode(prior, stream, 2, { oldestCursor: "c", hasOlder: true })).toBe("replace")
  expect(threadWriteMode(prior, { ...stream, seq: 4 }, 3, window)).toBe("keep")
  // Same seq with strictly fewer entries keeps the fuller stored window.
  expect(threadWriteMode(prior, stream, 1, window)).toBe("keep")
  // Strictly newer seq MUST replace disk even when count < existing.count (e.g. fresh tail after older huge history).
  expect(threadWriteMode(prior, { ...stream, seq: 6 }, 1, window)).toBe("replace")
  expect(threadWriteMode(prior, { ...stream, seq: 6 }, 3, window)).toBe("tail")
  expect(threadWriteMode(prior, { streamId: "new", seq: 1 }, 1, window)).toBe("replace")
  const legacy = { sessionId: "chat", stream, count: 2, updatedAt: 10 }
  expect(threadWriteMode(legacy, stream, 3, window)).toBe("replace")
})
