import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { bytesToBase64 } from "../src/lib/crypto.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { Vault, layer as vaultLayer } from "../src/storage/Vault.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const API = "https://api.example.test";

const withVault = (
  body: (
    keyed: ReturnType<typeof makeDomainRuntime>,
    keyless: ReturnType<typeof makeDomainRuntime>,
  ) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`vault-sealed-grants-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(
      makeDomainRuntime(testSeed({ ctx: state, env: testEnv })),
      makeDomainRuntime(
        testSeed({ ctx: state, env: { ...testEnv, VAULT_MASTER_KEY: "" } }),
      ),
    ),
  );
};

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (
        exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error as
          | { _tag?: string }
          | undefined
      )?._tag
    : "success";

const expectedNeedles = (value: string): string[] => {
  if (value.length < 6) return [];
  const needles = [value];
  const urlEncoded = encodeURIComponent(value);
  if (urlEncoded !== value) needles.push(urlEncoded);
  const b64 = bytesToBase64(new TextEncoder().encode(value));
  if (b64.length >= 8 && b64 !== value) needles.push(b64);
  return needles;
};

describe("Vault edge grants and read cache", () => {
  it("exports exact grants with needles and missing names, deduplicated and origin-locked", async () => {
    await withVault(async (domain) => {
      const vault = domain.runSync(Vault);
      const value = "s3cret token/+";
      await domain.runPromise(vault.set("API_KEY", value, "", "", "api.example.test/v1"));
      await domain.runPromise(vault.set("UNBOUND", "unbound-value"));
      await domain.runPromise(vault.set("SHORT", "abc", "", "", "https://short.example.test"));

      const locked = await domain.runPromise(
        vault.exportGrantsForEdge(["API_KEY", "API_KEY", "UNBOUND", "NOPE", ""]),
      );
      expect(locked.grants).toEqual([
        {
          name: "API_KEY",
          origin: API,
          value,
          needles: expectedNeedles(value),
        },
      ]);
      expect(locked.missing).toEqual(["UNBOUND", "NOPE", ""]);

      const optional = await domain.runPromise(
        vault.exportGrantsForEdge(["UNBOUND", "SHORT"], { requireOrigin: false }),
      );
      expect(optional.grants).toEqual([
        {
          name: "UNBOUND",
          origin: "",
          value: "unbound-value",
          needles: expectedNeedles("unbound-value"),
        },
        {
          name: "SHORT",
          origin: "https://short.example.test",
          value: "abc",
          needles: [],
        },
      ]);
      expect(optional.missing).toEqual([]);
    });
  });

  it("caps each export at 16 deduplicated secrets and reports overflow as missing", async () => {
    await withVault(async (domain) => {
      const vault = domain.runSync(Vault);
      const names = Array.from({ length: 17 }, (_, i) => `SECRET_${i}`);
      for (const name of names) {
        await domain.runPromise(vault.set(name, `value-for-${name}`, "", "", API));
      }
      const result = await domain.runPromise(
        vault.exportGrantsForEdge([...names, "SECRET_0", "SECRET_1"]),
      );
      expect(result.grants.map((grant) => grant.name)).toEqual(names.slice(0, 16));
      expect(result.missing).toEqual(["SECRET_16"]);
    });
  });

  it("fails closed without a vault key when exporting stored secrets", async () => {
    await withVault(async (keyed, keyless) => {
      await keyed.runPromise(
        Effect.flatMap(Vault, (vault) => vault.set("API_KEY", "s3cret-value", "", "", API)),
      );
      const vault = keyless.runSync(Vault);
      expect(
        failureTag(
          await keyless.runPromiseExit(vault.exportGrantsForEdge(["API_KEY"])),
        ),
      ).toBe("VaultKeyMissing");
    });
  });

  it("serves repeated resolve/redact/export from the LRU cache and invalidates on set, rotate and delete", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`vault-cache-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (_instance, state) => {
      const raw = state.storage.sql;
      raw.exec(`CREATE TABLE IF NOT EXISTS tock_secrets (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL DEFAULT '',
        scopes TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT '',
        ciphertext_b64 TEXT NOT NULL,
        iv_b64 TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`);

      const makeVaultRuntime = (queries: string[]) => {
        const sql = {
          exec: (query: string, ...bindings: SqlStorageValue[]) => {
            queries.push(query);
            return raw.exec(query, ...bindings);
          },
        } as unknown as SqlStorage;
        const deps = Layer.mergeAll(
          Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql })),
          Layer.succeed(DoEnv, DoEnv.of(testEnv)),
          SecureRandom.layerWebCrypto,
        );
        return ManagedRuntime.make(vaultLayer.pipe(Layer.provide(deps)));
      };

      // Seed through a separate Vault instance so the test instance starts cold.
      const seedQueries: string[] = [];
      const seeder = makeVaultRuntime(seedQueries);
      await seeder.runPromise(
        Effect.flatMap(Vault, (vault) =>
          Effect.gen(function* () {
            yield* vault.set("API_KEY", "first-token-value", "", "", API);
            yield* vault.set("OTHER_KEY", "second-token-value", "", "", API);
          }),
        ),
      );
      await seeder.dispose();

      const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
      const queries: string[] = [];
      const runtime = makeVaultRuntime(queries);
      const vault = runtime.runSync(Vault);

      try {
        // First resolve misses the cache: one SQLite lookup and one AES-GCM decrypt.
        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("API_KEY"))).toBe("first-token-value");
        expect(queries).toHaveLength(1);
        expect(decryptSpy).toHaveBeenCalledTimes(1);

        // Repeated resolves are pure cache hits.
        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("API_KEY"))).toBe("first-token-value");
        expect(await runtime.runPromise(vault.resolve("API_KEY"))).toBe("first-token-value");
        expect(queries).toHaveLength(0);
        expect(decryptSpy).not.toHaveBeenCalled();

        // Redact loads the remaining secret once, then repeats without SQLite or decryption.
        queries.length = 0;
        decryptSpy.mockClear();
        expect(
          await runtime.runPromise(
            vault.redact("first-token-value and second-token-value"),
          ),
        ).toBe("[REDACTED:API_KEY] and [REDACTED:OTHER_KEY]");
        expect(decryptSpy).toHaveBeenCalledTimes(1);

        queries.length = 0;
        decryptSpy.mockClear();
        expect(
          await runtime.runPromise(
            vault.redact("first-token-value and second-token-value"),
          ),
        ).toBe("[REDACTED:API_KEY] and [REDACTED:OTHER_KEY]");
        expect(await runtime.runPromise(vault.exportGrantsForEdge(["API_KEY"]))).toMatchObject({
          grants: [{ name: "API_KEY", origin: API, value: "first-token-value" }],
        });
        expect(queries).toHaveLength(0);
        expect(decryptSpy).not.toHaveBeenCalled();

        // set() replaces the cached value immediately (no stale plaintext).
        await runtime.runPromise(vault.set("API_KEY", "rotated-token-value", "", "", API));
        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("API_KEY"))).toBe("rotated-token-value");
        expect(queries).toHaveLength(0);
        expect(decryptSpy).not.toHaveBeenCalled();

        // update() with a new value also rotates the cache entry.
        await runtime.runPromise(
          vault.update("API_KEY", { value: "updated-token-value" }),
        );
        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("API_KEY"))).toBe("updated-token-value");
        expect(queries).toHaveLength(0);
        expect(decryptSpy).not.toHaveBeenCalled();

        // delete() drops the cached value immediately.
        expect(await runtime.runPromise(vault.delete("API_KEY"))).toBe(true);
        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("API_KEY"))).toBeUndefined();
        expect(queries).toHaveLength(1);
        expect(decryptSpy).not.toHaveBeenCalled();
      } finally {
        decryptSpy.mockRestore();
        await runtime.dispose();
      }
    });
  });

  it("bounds the decrypted-secret cache to 32 LRU entries", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`vault-cache-lru-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (_instance, state) => {
      const raw = state.storage.sql;
      raw.exec(`CREATE TABLE IF NOT EXISTS tock_secrets (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL DEFAULT '',
        scopes TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT '',
        ciphertext_b64 TEXT NOT NULL,
        iv_b64 TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      const makeVaultRuntime = (queries: string[]) => {
        const sql = {
          exec: (query: string, ...bindings: SqlStorageValue[]) => {
            queries.push(query);
            return raw.exec(query, ...bindings);
          },
        } as unknown as SqlStorage;
        const deps = Layer.mergeAll(
          Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql })),
          Layer.succeed(DoEnv, DoEnv.of(testEnv)),
          SecureRandom.layerWebCrypto,
        );
        return ManagedRuntime.make(vaultLayer.pipe(Layer.provide(deps)));
      };

      const seeder = makeVaultRuntime([]);
      await seeder.runPromise(
        Effect.flatMap(Vault, (vault) =>
          Effect.forEach(
            Array.from({ length: 33 }, (_, i) => `S${i}`),
            (name) => vault.set(name, `value-for-${name}`, "", "", API),
          ),
        ),
      );
      await seeder.dispose();

      const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
      const queries: string[] = [];
      const runtime = makeVaultRuntime(queries);
      const vault = runtime.runSync(Vault);
      try {
        for (let i = 0; i < 32; i++) {
          expect(await runtime.runPromise(vault.resolve(`S${i}`))).toBe(`value-for-S${i}`);
        }
        expect(decryptSpy).toHaveBeenCalledTimes(32);

        // Touch S0 so S1 becomes the least-recently-used entry.
        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("S0"))).toBe("value-for-S0");
        expect(queries).toHaveLength(0);
        expect(decryptSpy).not.toHaveBeenCalled();

        // S32 evicts S1, not the recently used S0.
        await runtime.runPromise(vault.resolve("S32"));
        expect(decryptSpy).toHaveBeenCalledTimes(1);

        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("S0"))).toBe("value-for-S0");
        expect(queries).toHaveLength(0);
        expect(decryptSpy).not.toHaveBeenCalled();

        queries.length = 0;
        decryptSpy.mockClear();
        expect(await runtime.runPromise(vault.resolve("S1"))).toBe("value-for-S1");
        expect(queries).toHaveLength(1);
        expect(decryptSpy).toHaveBeenCalledTimes(1);
      } finally {
        decryptSpy.mockRestore();
        await runtime.dispose();
      }
    });
  });

  it("never writes decrypted cache contents back to SQLite", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`vault-cache-secret-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const vault = domain.runSync(Vault);
      const plaintext = "cache-probe-secret-value";
      await domain.runPromise(vault.set("API_KEY", plaintext, "", "", API));
      expect(await domain.runPromise(vault.resolve("API_KEY"))).toBe(plaintext);
      const rows = state.storage.sql
        .exec(`SELECT name, description, scopes, origin, ciphertext_b64, iv_b64 FROM tock_secrets`)
        .toArray();
      expect(JSON.stringify(rows)).not.toContain(plaintext);
    });
  });
});
