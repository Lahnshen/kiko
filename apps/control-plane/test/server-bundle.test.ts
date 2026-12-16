import { packServerBundle, unpackServerBundle } from "@kiko/protocol";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";

describe("server bundle unpacking", () => {
  it("returns zero-copy views into the packed buffer", () => {
    const main = new Uint8Array([1, 2, 3, 4]);
    const moduleBytes = new Uint8Array([5, 6, 7, 8, 9]);
    const packed = packServerBundle({
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_compat"],
      main,
      modules: [{ name: "mod.mjs", contentType: "application/javascript+module", bytes: moduleBytes }],
    });

    const unpacked = unpackServerBundle(packed);
    expect(Option.isSome(unpacked)).toBe(true);
    if (Option.isNone(unpacked)) return;
    const bundle = unpacked.value;
    expect([...bundle.main]).toEqual([...main]);
    expect([...bundle.modules[0]!.bytes]).toEqual([...moduleBytes]);
    expect(bundle.main.buffer).toBe(packed.buffer);
    expect(bundle.modules[0]!.bytes.buffer).toBe(packed.buffer);
    expect(bundle.main.byteOffset).toBeGreaterThan(0);
  });

  it("rejects a truncated or malformed packed bundle", () => {
    expect(Option.isNone(unpackServerBundle(new Uint8Array([1, 2, 3])))).toBe(true);
    expect(Option.isNone(unpackServerBundle(new Uint8Array([255, 255, 255, 255])))).toBe(true);
  });
});
