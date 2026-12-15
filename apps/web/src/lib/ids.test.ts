import { describe, expect, it } from "vitest"
import * as Schema from "effect/Schema"
import {
  AgentId,
  ChatId,
  FileId,
  HookId,
  KIKO_API,
  KIKO_ROUTES,
  RoutineId,
  RunId,
  isPrefixedId,
  newAgentId,
  newChatId,
  newConnectorId,
  newFileId,
  newHookId,
  newPipelineId,
  newPluginId,
  newRoutineId,
  newRunId,
  newSkillId,
  newVisualId,
  parseIdPrefix,
} from "@kiko/protocol"

describe("prefixed ULID IDs", () => {
  it("generates strictly prefixed, Crockford Base32 ULIDs for every entity", () => {
    const samples = [
      [newChatId(), "chat"],
      [newAgentId(), "agent"],
      [newRoutineId(), "rtn"],
      [newRunId(), "run"],
      [newFileId(), "file"],
      [newVisualId(), "vis"],
      [newHookId(), "hook"],
      [newConnectorId(), "conn"],
      [newPluginId(), "plg"],
      [newSkillId(), "skl"],
      [newPipelineId(), "pipe"],
    ] as const

    for (const [id, prefix] of samples) {
      expect(isPrefixedId(id, prefix)).toBe(true)
      expect(parseIdPrefix(id)).toBe(prefix)
      expect(id.length).toBe(prefix.length + 1 + 26)
    }
  })

  it("produces monotonically increasing IDs within the same millisecond", () => {
    const fixedNow = 1_760_000_000_000
    const a = newChatId(fixedNow)
    const b = newChatId(fixedNow)
    const c = newChatId(fixedNow + 1)
    expect(a < b).toBe(true)
    expect(b < c).toBe(true)
  })

  it("validates via Effect 4.2 branded Schemas and rejects wrong prefixes", () => {
    const chat = newChatId()
    const rtn = newRoutineId()
    const run = newRunId()
    const agent = newAgentId()
    const file = newFileId()
    const hook = newHookId()

    expect(Schema.decodeSync(ChatId)(chat)).toBe(chat)
    expect(Schema.decodeSync(RoutineId)(rtn)).toBe(rtn)
    expect(Schema.decodeSync(RunId)(run)).toBe(run)
    expect(Schema.decodeSync(AgentId)(agent)).toBe(agent)
    expect(Schema.decodeSync(FileId)(file)).toBe(file)
    expect(Schema.decodeSync(HookId)(hook)).toBe(hook)

    expect(() => Schema.decodeSync(ChatId)(rtn as string)).toThrow()
    expect(() => Schema.decodeSync(RoutineId)("not-a-valid-id")).toThrow()
    expect(() => Schema.decodeSync(ChatId)("chat_invalid")).toThrow()
  })

  it("builds canonical route and API v1 URLs", () => {
    expect(KIKO_ROUTES.chat("chat_01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe("/c/chat_01ARZ3NDEKTSV4RRFFQ69G5FAV")
    expect(KIKO_ROUTES.routine("rtn_01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe("/routines/rtn_01ARZ3NDEKTSV4RRFFQ69G5FAV")
    expect(KIKO_API.file("file_01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe("/api/v1/files/file_01ARZ3NDEKTSV4RRFFQ69G5FAV")
    expect(KIKO_API.health()).toBe("/api/v1/health")
  })
})
