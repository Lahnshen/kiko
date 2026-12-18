import type { EntryRecord } from "@earendil-works/pi-durable";
import { MIDRUN_ENTRY_KIND, MIDRUN_STEER_KIND, type MidRunEntryData } from "@kiko/protocol";

/** What an edge slice entry carries when it was sent mid-turn (see `midrun/edgeTurn.ts`). */
export interface MidRunSliceFields {
  /** role `user` only: the operationId of the mid-run send this hands into the turn (a hidden `kiko.midrun.steer`). */
  readonly steerOf?: string;
  /** role `midrun` only: a side exchange, written where it happened as a display-only `kiko.midrun` entry. */
  readonly midrun?: MidRunEntryData;
}

/**
 * How an edge slice stores what was sent mid-turn: a side exchange as the display-only `kiko.midrun` entry, a handoff
 * as a `kiko.midrun.steer` the model reads and the transcript hides. Undefined for every other slice entry.
 */
export function midRunSliceDraft(
  entry: MidRunSliceFields & { readonly role: string; readonly content: string },
  at: number,
): Omit<EntryRecord, "id" | "conversationId"> | undefined {
  if (entry.role === "midrun") return { kind: MIDRUN_ENTRY_KIND, data: { ...entry.midrun } };
  if (entry.role === "user" && entry.steerOf !== undefined) {
    return { kind: MIDRUN_STEER_KIND, data: { operationId: entry.steerOf }, model: [{ role: "user", content: entry.content, timestamp: at }] };
  }
  return undefined;
}
