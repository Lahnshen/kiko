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
  it("generates both secrets once, keeps them private, and reuses them", () => {
    const dir = join(freshDir(), "data")
    const first = loadSecrets(dir, {})
    expect(first.generated).toEqual(["accessKey", "vaultMasterKey"])
    expect(first.accessKey).toMatch(/^[0-9a-f]{64}$/)
    expect(first.vaultMasterKey).toMatch(/^[0-9a-f]{64}$/)
    expect(first.accessKey).not.toBe(first.vaultMasterKey)
    expect(statSync(secretsPath(dir)).mode & 0o777).toBe(0o600)

    const second = loadSecrets(dir, {})
    expect(second.generated).toEqual([])
    expect(second.accessKey).toBe(first.accessKey)
    expect(second.vaultMasterKey).toBe(first.vaultMasterKey)
  })

  it("prefers the environment and never writes its values to the file", () => {
    const dir = freshDir()
    const loaded = loadSecrets(dir, { KIKO_ACCESS_KEY: "a-long-enough-access-key-from-env", VAULT_MASTER_KEY: "vault-from-env" })
    expect(loaded.accessKey).toBe("a-long-enough-access-key-from-env")
    expect(loaded.vaultMasterKey).toBe("vault-from-env")
    expect(loaded.generated).toEqual([])
    expect(() => statSync(secretsPath(dir))).toThrow()

    const partial = loadSecrets(dir, { VAULT_MASTER_KEY: "vault-from-env" })
    expect(partial.generated).toEqual(["accessKey"])
    expect(stored(dir)).toEqual({ accessKey: partial.accessKey })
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
  it("replaces the access key and keeps the vault key", () => {
    const dir = freshDir()
    const before = loadSecrets(dir, {})
    const rotated = rotateAccessKey(dir)
    expect(rotated).not.toBe(before.accessKey)
    const after = loadSecrets(dir, {})
    expect(after.accessKey).toBe(rotated)
    expect(after.vaultMasterKey).toBe(before.vaultMasterKey)
  })
})
