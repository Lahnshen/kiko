import * as Effect from "effect/Effect";
import { Skills } from "../../memory/Skills.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

export const skillHandlers = {
  "skill.list": Effect.fn("Rpc.skill.list")(function* (_payload: Payload<"skill.list">) {
    const skills = yield* Skills;
    return yield* skills.list();
  }),
  "skill.upsert": Effect.fn("Rpc.skill.upsert")(function* (payload: Payload<"skill.upsert">) {
    const skills = yield* Skills;
    return yield* skills.upsert({
      name: payload.name,
      description: payload.description,
      bodyMd: payload.bodyMd,
      files: payload.files,
    });
  }),
  "skill.update": Effect.fn("Rpc.skill.update")(function* (payload: Payload<"skill.update">) {
    const skills = yield* Skills;
    return yield* skills
      .update(payload.name, { description: payload.description, bodyMd: payload.bodyMd })
      .pipe(asRpcFailure);
  }),
  "skill.import": Effect.fn("Rpc.skill.import")(function* (payload: Payload<"skill.import">) {
    const skills = yield* Skills;
    return yield* skills.importSource(payload.source).pipe(asRpcFailure);
  }),
  "skill.delete": Effect.fn("Rpc.skill.delete")(function* (payload: Payload<"skill.delete">) {
    const skills = yield* Skills;
    const deleted = yield* skills.delete(payload.name);
    return { deleted };
  }),
};
