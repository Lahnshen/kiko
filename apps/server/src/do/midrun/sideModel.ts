import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { Env } from "../../env.js";
import { chatModelSpec, parseModelSpec, resolveModel, usesDemo } from "../../runtime/model-spec.js";

/**
 * Small models that start answering in well under a second, by the ids providers list them under, best first. A side
 * reply has to feel instant; a reasoning chat model spends seconds thinking before its first word (measured: ~7.7 s
 * for a reasoning model at its lowest effort against ~0.7 s for Claude Haiku 5.5 on the same provider).
 */
export const FAST_SIDE_MODEL_IDS: readonly string[] = [
  "claude-haiku-5-5",
  "anthropic/claude-haiku-5.5",
  "claude-haiku-5.5",
  "anthropic.claude-haiku-5-5",
  "claude-haiku-4-5",
  "anthropic/claude-haiku-4.5",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",
  "gpt-5.4-nano",
  "gpt-5-nano",
];

export interface SideModelChoice {
  /** The spec the side reply runs on; a demo spec has no `model`. */
  readonly spec: string;
  readonly model: Model<Api> | undefined;
  /** A fast model picked for the side lane: ask it for no reasoning, so its first word comes at once. */
  readonly fast: boolean;
}

/**
 * The model a side reply speaks with. The owner's background model wins when set. Otherwise a fast model from the
 * chat model's own provider, so it runs on credentials the owner already connected; otherwise the chat model itself.
 */
export function sideModel(
  registry: Models,
  env: Pick<Env, "AI_GATEWAY_URL" | "BACKGROUND_MODEL" | "DEV_ALLOW_ANON" | "KIKO_MODEL" | "TOCK_MODEL">,
  configured: { readonly backgroundModel: string | null; readonly chatModel: string | null | undefined; readonly model: string | null },
): SideModelChoice {
  const background = configured.backgroundModel || env.BACKGROUND_MODEL;
  const chatSpec = chatModelSpec(env, background || configured.chatModel || configured.model);
  if (background || usesDemo(chatSpec)) {
    return { spec: chatSpec, model: usesDemo(chatSpec) ? undefined : resolveModel(registry, chatSpec, env), fast: false };
  }
  const provider = parseModelSpec(chatSpec)?.provider;
  if (provider !== undefined) {
    for (const id of FAST_SIDE_MODEL_IDS) {
      const spec = `${provider}/${id}`;
      const model = resolveModel(registry, spec, env);
      if (model) return { spec, model, fast: true };
    }
  }
  return { spec: chatSpec, model: resolveModel(registry, chatSpec, env), fast: false };
}
