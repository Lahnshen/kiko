import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSecrets, rotateAccessKey, secretsPath } from "../src/secrets.ts"

const dirs: string[] = []
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "kiko-secrets-"))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const stored = (dir: string) => JSON.parse(readFileSync(secretsPath(dir), "utf8")) as Record<string, string>

describe("loadSecrets", () => {
  it("generates the secrets once, keeps them private, and reuses them", () => {
    const dir = join(freshDir(), "data")
    const first = loadSecrets(dir, {})
    expect(first.generated).toEqual(["accessKey", "vaultMasterKey", "relayKey"])
    expect(first.accessKey).toMatch(/^[0-9a-f]{64}$/)
    expect(first.vaultMasterKey).toMatch(/^[0-9a-f]{64}$/)
    expect(first.relayKey).toMatch(/^[0-9a-f]{64}$/)
    expect(new Set([first.accessKey, first.vaultMasterKey, first.relayKey]).size).toBe(3)
    expect(stored(dir).relayKey).toBe(first.relayKey)
    if (process.platform !== "win32") {
      expect(statSync(secretsPath(dir)).mode & 0o777).toBe(0o600)
    }

    const second = loadSecrets(dir, {})
    expect(second.generated).toEqual([])
    expect(second.accessKey).toBe(first.accessKey)
    expect(second.vaultMasterKey).toBe(first.vaultMasterKey)
    expect(second.relayKey).toBe(first.relayKey)
  })

  it("adds the relay key to a file from before it existed, once", () => {
    const dir = freshDir()
    writeFileSync(secretsPath(dir), JSON.stringify({ accessKey: "a".repeat(64), vaultMasterKey: "b".repeat(64) }))
    const first = loadSecrets(dir, {})
    expect(first.generated).toEqual(["relayKey"])
    expect(first.accessKey).toBe("a".repeat(64))
    expect(first.vaultMasterKey).toBe("b".repeat(64))
    expect(stored(dir)).toEqual({ accessKey: "a".repeat(64), vaultMasterKey: "b".repeat(64), relayKey: first.relayKey })
    expect(loadSecrets(dir, {}).generated).toEqual([])
  })

  it("prefers the environment and never writes its values to the file", () => {
    const dir = freshDir()
    const loaded = loadSecrets(dir, { KIKO_ACCESS_KEY: "a-long-enough-access-key-from-env", VAULT_MASTER_KEY: "vault-from-env" })
    expect(loaded.accessKey).toBe("a-long-enough-access-key-from-env")
    expect(loaded.vaultMasterKey).toBe("vault-from-env")
    expect(loaded.relayKey).toMatch(/^[0-9a-f]{64}$/)
    expect(loaded.generated).toEqual(["relayKey"])
    expect(stored(dir)).toEqual({ relayKey: loaded.relayKey })

    const fresh = freshDir()
    const partial = loadSecrets(fresh, { VAULT_MASTER_KEY: "vault-from-env" })
    expect(partial.generated).toEqual(["accessKey", "relayKey"])
    expect(stored(fresh)).toEqual({ accessKey: partial.accessKey, relayKey: partial.relayKey })
  })

  it("warns about a vault key that no longer matches the stored one, and about short access keys", () => {
    const dir = freshDir()
    loadSecrets(dir, {})
    const mismatched = loadSecrets(dir, { VAULT_MASTER_KEY: "something-else" })
    expect(mismatched.warnings.some((warning) => warning.includes("VAULT_MASTER_KEY differs"))).toBe(true)
    expect(loadSecrets(dir, { KIKO_ACCESS_KEY: "short" }).warnings.some((warning) => warning.includes("only 5 characters"))).toBe(true)
  })

  it("refuses a corrupt secrets file instead of silently replacing the vault key", () => {
    const dir = freshDir()
    writeFileSync(secretsPath(dir), "{not json")
    expect(() => loadSecrets(dir, {})).toThrow(/not valid JSON/)
  })
})

describe("rotateAccessKey", () => {
  it("replaces the access key and keeps the vault key and relay key", () => {
    const dir = freshDir()
    const before = loadSecrets(dir, {})
    const rotated = rotateAccessKey(dir)
    expect(rotated).not.toBe(before.accessKey)
    const after = loadSecrets(dir, {})
    expect(after.accessKey).toBe(rotated)
    expect(after.vaultMasterKey).toBe(before.vaultMasterKey)
    expect(after.relayKey).toBe(before.relayKey)
  })
})
