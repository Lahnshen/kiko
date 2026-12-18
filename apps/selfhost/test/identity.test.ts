import { afterEach, describe, expect, it } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { toBase64Url } from "@kiko/protocol/tunnel"
import {
  __resetIdentityCacheForTests,
  addDevice,
  createIdentity,
  deviceId,
  findDevice,
  loadIdentity,
  readDevices,
  removeDevice,
  touchDevice,
} from "../src/identity.ts"

const parents: string[] = []

/** A data folder inside a fresh temporary directory (the folder itself does not exist yet). */
function freshDir(): string {
  const parent = mkdtempSync(join(tmpdir(), "kiko-identity-"))
  parents.push(parent)
  return join(parent, "data")
}

afterEach(() => {
  __resetIdentityCacheForTests()
  for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true })
})

const expectedId = (key: Uint8Array): string => createHash("sha256").update(key).digest("hex").slice(0, 16)
const expectedFingerprint = (key: Uint8Array): string => (expectedId(key).match(/.{4}/g) ?? []).join(" ")

describe("server identity", () => {
  it("creates an identity once and reloads the same key from disk", async () => {
    const dir = freshDir()
    const first = await loadIdentity(dir)
    const second = await loadIdentity(dir)
    expect(second.publicKey).toEqual(first.publicKey)

    const file = join(dir, "identity.json")
    const stored = JSON.parse(readFileSync(file, "utf8")) as {
      v: number
      privateJwk: { kty: string; crv: string; x: string; y: string; d: string }
    }
    expect(stored.v).toBe(1)
    expect(stored.privateJwk.kty).toBe("EC")
    expect(stored.privateJwk.crv).toBe("P-256")
    expect(typeof stored.privateJwk.x).toBe("string")
    expect(typeof stored.privateJwk.y).toBe("string")
    expect(typeof stored.privateJwk.d).toBe("string")
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
    }

    __resetIdentityCacheForTests()
    const reloaded = await loadIdentity(dir)
    expect(reloaded.publicKey).toEqual(first.publicKey)
  })

  it("shares one creation between concurrent first calls and keeps separate folders separate", async () => {
    const dir = freshDir()
    const [a, b] = await Promise.all([loadIdentity(dir), loadIdentity(dir)])
    expect(a.publicKey).toEqual(b.publicKey)
    expect(JSON.parse(readFileSync(join(dir, "identity.json"), "utf8"))).toMatchObject({ v: 1 })

    const other = await loadIdentity(freshDir())
    expect(other.publicKey).not.toEqual(a.publicKey)
  })

  it("throws instead of replacing a corrupt, malformed or unreadable identity", async () => {
    const corruptDir = freshDir()
    mkdirSync(corruptDir, { recursive: true })
    const corruptFile = join(corruptDir, "identity.json")
    writeFileSync(corruptFile, "{ not json", { mode: 0o600 })
    await expect(loadIdentity(corruptDir)).rejects.toThrow(/identity/i)
    expect(readFileSync(corruptFile, "utf8")).toBe("{ not json")

    const malformedDir = freshDir()
    mkdirSync(malformedDir, { recursive: true })
    const malformedFile = join(malformedDir, "identity.json")
    writeFileSync(malformedFile, JSON.stringify({ v: 1, privateJwk: { kty: "EC", crv: "P-256", x: "1", y: "2", d: "secret-key" } }))
    const error = await loadIdentity(malformedDir).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/identity/i)
    expect((error as Error).message).not.toContain("secret-key")
    expect(readFileSync(malformedFile, "utf8")).toContain("secret-key")

    const unreadableDir = freshDir()
    mkdirSync(join(unreadableDir, "identity.json"), { recursive: true })
    await expect(loadIdentity(unreadableDir)).rejects.toThrow(/identity/i)
  })
})

describe("accepted devices", () => {
  it("adds, lists, finds, renames and removes devices", () => {
    const dir = freshDir()
    const keyA = randomBytes(65)
    const keyB = randomBytes(65)
    const keyC = randomBytes(65)

    const a = addDevice(dir, { name: "  My Laptop  ", publicKey: keyA })
    expect(a.id).toBe(expectedId(keyA))
    expect(a.id).toMatch(/^[0-9a-f]{16}$/)
    expect(a.fingerprint).toBe(expectedFingerprint(keyA))
    expect(a.fingerprint).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
    expect(a.publicKey).toBe(toBase64Url(keyA))
    expect(a.name).toBe("My Laptop")
    expect(a.lastSeenAt).toBeNull()
    expect(typeof a.addedAt).toBe("number")

    const b = addDevice(dir, { name: "   ", publicKey: keyB })
    expect(b.name).toBe("Browser")
    const c = addDevice(dir, { name: `  ${"x".repeat(200)}`, publicKey: keyC })
    expect(c.name).toHaveLength(120)
    expect(c.name).toBe("x".repeat(120))

    expect(readDevices(dir)).toEqual([a, b, c])
    const stored = JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")) as { v: number; devices: unknown[] }
    expect(stored.v).toBe(1)
    expect(stored.devices).toHaveLength(3)
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "devices.json")).mode & 0o777).toBe(0o600)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
    }

    expect(findDevice(dir, keyA)).toEqual(a)
    expect(findDevice(dir, randomBytes(65))).toBeNull()

    // The same key again keeps id and addedAt and only renames the device.
    const renamed = addDevice(dir, { name: "Renamed", publicKey: keyA })
    expect(renamed.id).toBe(a.id)
    expect(renamed.addedAt).toBe(a.addedAt)
    expect(renamed.lastSeenAt).toBe(a.lastSeenAt)
    expect(renamed.name).toBe("Renamed")
    const afterRename = readDevices(dir)
    expect(afterRename).toHaveLength(3)
    expect(afterRename.find((device) => device.id === a.id)).toEqual(renamed)

    expect(removeDevice(dir, "0000000000000000")).toBe(false)
    expect(removeDevice(dir, b.id)).toBe(true)
    expect(readDevices(dir).map((device) => device.id)).toEqual([a.id, c.id])
    expect(removeDevice(dir, b.id)).toBe(false)

    expect(() => addDevice(dir, { name: "short", publicKey: new Uint8Array(64) })).toThrow()
    expect(() => addDevice(dir, { name: "long", publicKey: new Uint8Array(66) })).toThrow()
    expect(deviceId(new Uint8Array(0))).toHaveLength(16)
  })

  it("reads devices fresh on every call and drops malformed entries", () => {
    const dir = freshDir()
    expect(readDevices(dir)).toEqual([])

    const key = randomBytes(65)
    const good = addDevice(dir, { name: "Good", publicKey: key })
    const otherKey = randomBytes(65)
    const other: typeof good = {
      id: expectedId(otherKey),
      name: "Other",
      fingerprint: expectedFingerprint(otherKey),
      addedAt: good.addedAt + 1,
      lastSeenAt: good.addedAt + 5,
      publicKey: toBase64Url(otherKey),
    }
    const file = join(dir, "devices.json")
    const malformed: unknown[] = [
      null,
      42,
      "string",
      {},
      { ...good, publicKey: "not base64!" },
      { ...good, publicKey: toBase64Url(randomBytes(64)) },
      { ...good, id: "0000000000000000" },
      { ...good, fingerprint: "0000 0000 0000 0000" },
      { ...good, addedAt: "yesterday" },
      { ...good, lastSeenAt: "now" },
      { ...good, name: 42 },
      { ...good, lastSeenAt: undefined },
    ]
    writeFileSync(file, JSON.stringify({ v: 1, devices: [...malformed, other, good] }))
    expect(readDevices(dir)).toEqual([good, other])

    // An external edit is visible on the next call (read fresh, not cached).
    writeFileSync(file, JSON.stringify({ v: 1, devices: [{ ...good, name: "Edited" }] }))
    expect(readDevices(dir)[0]!.name).toBe("Edited")

    writeFileSync(file, "not json")
    expect(() => readDevices(dir)).toThrow(/device list is unreadable/)
    writeFileSync(file, JSON.stringify({ v: 2, devices: [good] }))
    expect(() => readDevices(dir)).toThrow(/device list is unreadable/)
    writeFileSync(file, JSON.stringify({ v: 1, devices: "nope" }))
    expect(() => readDevices(dir)).toThrow(/device list is unreadable/)
    expect(findDevice(dir, key)).toBeNull()
  })

  it("refuses to overwrite a corrupt device list", () => {
    const dir = freshDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "devices.json")
    writeFileSync(file, "{ not json")
    const before = readFileSync(file)

    expect(() => addDevice(dir, { name: "New", publicKey: randomBytes(65) })).toThrow(/device list is unreadable/)
    expect(readFileSync(file).equals(before)).toBe(true)
    expect(() => removeDevice(dir, "0000000000000000")).toThrow(/device list is unreadable/)
    expect(readFileSync(file).equals(before)).toBe(true)
  })

  it("creates an identity exclusively when two creations race", async () => {
    const dir = freshDir()
    const [a, b] = await Promise.all([createIdentity(dir), createIdentity(dir)])

    expect(a.publicKey).toEqual(b.publicKey)
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([])
    __resetIdentityCacheForTests()
    const reloaded = await loadIdentity(dir)
    expect(reloaded.publicKey).toEqual(a.publicKey)
  })

  it("records activity at most once a minute and never throws", () => {
    const dir = freshDir()
    const key = randomBytes(65)
    const device = addDevice(dir, { name: "Browser", publicKey: key })

    touchDevice(dir, device.id)
    const touched = readDevices(dir)[0]!
    expect(touched.lastSeenAt).not.toBeNull()
    expect(Math.abs(touched.lastSeenAt! - Date.now())).toBeLessThan(5_000)

    // A second touch within the minute does not write: an outside edit stays as it is.
    const file = join(dir, "devices.json")
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { devices: Array<{ name: string }> }
    parsed.devices[0]!.name = "Edited By Hand"
    writeFileSync(file, JSON.stringify(parsed))
    touchDevice(dir, device.id)
    expect(readDevices(dir)[0]!.name).toBe("Edited By Hand")

    // Unknown ids, missing files and corrupt files are all quiet.
    touchDevice(dir, "0000000000000000")
    expect(() => touchDevice(freshDir(), device.id)).not.toThrow()
    writeFileSync(file, "not json")
    expect(() => touchDevice(dir, "ffffffffffffffff")).not.toThrow()
  })
})
