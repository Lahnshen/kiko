import * as Effect from "effect/Effect";
import { Skills } from "../../memory/Skills.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

export const skillHandlers = {
  "skill.list": Effect.fn("Rpc.skill.list")(function* (_payload: Payload<"skill.list">) {
    const skills = yield* Skills;
    return yield* skills.list();
  }),
  "skill.upsert": Effect.fn("Rpc.skill.upsert")(function* (payload: Payload<"skill.upsert">) {
    const skills = yield* Skills;
    const events = yield* DomainEvents;
    const saved = yield* skills.upsert({
      name: payload.name,
      description: payload.description,
      bodyMd: payload.bodyMd,
      files: payload.files,
    });
    yield* events.announce("domain.changed", { domain: "skills", action: "upsert", id: payload.name });
    return saved;
  }),
  "skill.update": Effect.fn("Rpc.skill.update")(function* (payload: Payload<"skill.update">) {
    const skills = yield* Skills;
    const events = yield* DomainEvents;
    const updated = yield* skills
      .update(payload.name, { description: payload.description, bodyMd: payload.bodyMd })
      .pipe(asRpcFailure);
    yield* events.announce("domain.changed", { domain: "skills", action: "update", id: payload.name });
    return updated;
  }),
  "skill.import": Effect.fn("Rpc.skill.import")(function* (payload: Payload<"skill.import">) {
    const skills = yield* Skills;
    const events = yield* DomainEvents;
    const imported = yield* skills.importSource(payload.source).pipe(asRpcFailure);
    yield* events.announce("domain.changed", { domain: "skills", action: "import" });
    return imported;
  }),
  "skill.delete": Effect.fn("Rpc.skill.delete")(function* (payload: Payload<"skill.delete">) {
    const skills = yield* Skills;
    const events = yield* DomainEvents;
    const deleted = yield* skills.delete(payload.name);
    if (deleted) yield* events.announce("domain.changed", { domain: "skills", action: "delete", id: payload.name });
    return { deleted };
  }),
};
