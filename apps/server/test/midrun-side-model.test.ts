import type { Models } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { sideModel } from "../src/do/midrun/sideModel.js";

const registry = (catalog: Record<string, readonly string[]>) =>
  ({
    getModel: (provider: string, id: string) =>
      catalog[provider]?.includes(id) ? { id, provider, reasoning: true } : undefined,
  }) as unknown as Models;

const catalog = registry({
  "opencode-go": ["iceman-contributor-free", "deepseek-v4.1-flash", "claude-haiku-5-5"],
  openai: ["gpt-6", "gpt-5.4-nano"],
  slowonly: ["big-thinker"],
});
const env = {};
const choose = (configured: { backgroundModel?: string | null; chatModel?: string; model?: string | null }) =>
  sideModel(catalog, env, { backgroundModel: configured.backgroundModel ?? null, chatModel: configured.chatModel, model: configured.model ?? null });

describe("the model a side reply speaks with", () => {
  it("is a fast model from the chat model's own provider when no background model is set", () => {
    expect(choose({ chatModel: "opencode-go/iceman-contributor-free" })).toMatchObject({ spec: "opencode-go/claude-haiku-5-5", fast: true });
    expect(choose({ chatModel: "openai/gpt-6" })).toMatchObject({ spec: "openai/gpt-5.4-nano", fast: true });
  });

  it("falls back to the owner's default model's provider when the chat names none", () => {
    expect(choose({ model: "opencode-go/deepseek-v4.1-flash" })).toMatchObject({ spec: "opencode-go/claude-haiku-5-5", fast: true });
  });

  it("is the owner's background model when one is set, fast or not", () => {
    expect(choose({ backgroundModel: "opencode-go/deepseek-v4.1-flash", chatModel: "opencode-go/iceman-contributor-free" })).toMatchObject({
      spec: "opencode-go/deepseek-v4.1-flash",
      fast: false,
    });
  });

  it("is the chat model itself when its provider offers no fast model", () => {
    expect(choose({ chatModel: "slowonly/big-thinker" })).toMatchObject({ spec: "slowonly/big-thinker", fast: false });
    expect(choose({ chatModel: "slowonly/big-thinker" }).model).toBeDefined();
  });

  it("never leaves a provider the owner connected", () => {
    const chosen = choose({ chatModel: "slowonly/big-thinker" });
    expect(chosen.spec.startsWith("slowonly/")).toBe(true);
  });
});
