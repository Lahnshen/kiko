import { expect, it } from "vitest"
import { threadWriteMode } from "./storage-worker"

it("only appends to an anchored prefix and never advances a partial or stale cache", () => {
  const stream = { streamId: "s", seq: 5 }
  const window = { oldestCursor: "b", hasOlder: true }
  const prior = { sessionId: "chat", stream, window, count: 2, updatedAt: 10 }
  expect(threadWriteMode(prior, stream, 3, window)).toBe("tail")
  expect(threadWriteMode(prior, stream, 3, { oldestCursor: "a", hasOlder: false })).toBe("replace")
  expect(threadWriteMode(prior, stream, 2, { oldestCursor: "c", hasOlder: true })).toBe("replace")
  expect(threadWriteMode(prior, { ...stream, seq: 4 }, 3, window)).toBe("keep")
  expect(threadWriteMode(prior, { ...stream, seq: 6 }, 1, window)).toBe("keep")
  expect(threadWriteMode(prior, { streamId: "new", seq: 1 }, 1, window)).toBe("replace")
  const legacy = { sessionId: "chat", stream, count: 2, updatedAt: 10 }
  expect(threadWriteMode(legacy, stream, 3, window)).toBe("replace")
})
