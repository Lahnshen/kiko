import { createHash, randomBytes } from "node:crypto"
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { DeviceInfo } from "@kiko/protocol/host"
import {
  fromBase64Url,
  generateSigningKeyPair,
  exportSigningKey,
  importSigningKey,
  PUBLIC_KEY_BYTES,
  toBase64Url,
  type PrivateJwk,
  type SigningKeyPair,
} from "@kiko/protocol/tunnel"

/**
 * This server's identity key and the browsers it accepts through the encrypted tunnel.
 *
 * - `<data>/identity.json` = `{ "v": 1, "privateJwk": <ECDSA P-256 private JWK> }`, made on first `loadIdentity`
 *   (mode 0600, written to a staging file and linked into place only if none exists yet).
 * - `<data>/devices.json`  = `{ "v": 1, "devices": StoredDevice[] }`, same write rules. Read fresh on every call, so a
 *   device added by `kiko add-device` (another process) or removed in Settings counts at the next handshake.
 */

export interface StoredDevice extends DeviceInfo {
  /** The device's raw P-256 public key as unpadded base64url (87 characters). */
  readonly publicKey: string
}

const IDENTITY_FILE = "identity.json"
const DEVICES_FILE = "devices.json"
const TOUCH_INTERVAL_MS = 60_000
const DEFAULT_DEVICE_NAME = "Browser"
const MAX_DEVICE_NAME_LENGTH = 120

const identityCache = new Map<string, Promise<SigningKeyPair>>()

/** Test hook: forget every cached identity so the next `loadIdentity` reads the file again. */
export function __resetIdentityCacheForTests(): void {
  identityCache.clear()
}

function writeJson(path: string, value: unknown): void {
  // Its own staging name: the running server and a `kiko add-device` in another process may write at the same time.
  const staging = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  writeFileSync(staging, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  chmodSync(staging, 0o600)
  renameSync(staging, path)
}

const identityPath = (dataDir: string): string => join(dataDir, IDENTITY_FILE)
const devicesPath = (dataDir: string): string => join(dataDir, DEVICES_FILE)

export async function createIdentity(dataDir: string): Promise<SigningKeyPair> {
  const pair = await generateSigningKeyPair(true)
  const privateJwk = await exportSigningKey(pair.privateKey)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const path = identityPath(dataDir)
  const staging = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  const text = `${JSON.stringify({ v: 1, privateJwk }, null, 2)}\n`
  try {
    writeFileSync(staging, text, { mode: 0o600 })
    chmodSync(staging, 0o600)
    try {
      // Another process (the setup command's `kiko pair` and the server itself) may have made one meanwhile: keep that one.
      linkSync(staging, path)
      return pair
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return await loadOrCreateIdentity(dataDir)
      // A file system without hard links (exFAT, some network shares): create the file exclusively instead.
      try {
        writeFileSync(path, text, { mode: 0o600, flag: "wx" })
        return pair
      } catch (second) {
        if ((second as NodeJS.ErrnoException).code !== "EEXIST") throw second
        return await loadOrCreateIdentity(dataDir)
      }
    }
  } finally {
    try {
      unlinkSync(staging)
    } catch {
      // The staging file was never written or is already gone.
    }
  }
}

function corruptIdentity(path: string): Error {
  // The message deliberately omits the file's contents: they hold the server's private key.
  return new Error(
    `The server identity at ${path} is unreadable or corrupt. Restore identity.json from a backup instead of deleting it; deleting it would unpin every browser.`,
  )
}

async function loadOrCreateIdentity(dataDir: string): Promise<SigningKeyPair> {
  const path = identityPath(dataDir)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return createIdentity(dataDir)
    throw corruptIdentity(path)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw corruptIdentity(path)
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) throw corruptIdentity(path)
  const privateJwk = (parsed as { privateJwk?: unknown }).privateJwk as PrivateJwk
  try {
    return await importSigningKey(privateJwk)
  } catch {
    throw corruptIdentity(path)
  }
}

/** This server's identity key pair, created and saved on first use. */
export function loadIdentity(dataDir: string): Promise<SigningKeyPair> {
  const key = resolve(dataDir)
  const cached = identityCache.get(key)
  if (cached !== undefined) return cached
  const loading = loadOrCreateIdentity(key)
  identityCache.set(key, loading)
  loading.catch(() => {
    // Do not pin a failed load in the cache: once the file is restored, the next call should read it.
    if (identityCache.get(key) === loading) identityCache.delete(key)
  })
  return loading
}

const sha256 = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest()

/**
 * A device's id: the first 16 hex characters of SHA-256(raw public key). `fingerprint` (in `DeviceInfo`) is the same
 * as `keyFingerprint` in @kiko/protocol/tunnel: the first 8 bytes of that SHA-256 as hex in groups of four.
 */
export function deviceId(publicKey: Uint8Array): string {
  return sha256(publicKey).subarray(0, 8).toString("hex")
}

const fingerprintFor = (publicKey: Uint8Array): string => {
  const hex = sha256(publicKey).subarray(0, 8).toString("hex")
  return (hex.match(/.{4}/g) ?? []).join(" ")
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

function parseDevice(value: unknown): StoredDevice | null {
  if (!isRecord(value)) return null
  const { id, name, fingerprint, addedAt, lastSeenAt, publicKey } = value
  if (typeof id !== "string" || typeof name !== "string" || typeof fingerprint !== "string" || typeof publicKey !== "string") {
    return null
  }
  if (typeof addedAt !== "number" || !Number.isFinite(addedAt)) return null
  if (lastSeenAt !== null && (typeof lastSeenAt !== "number" || !Number.isFinite(lastSeenAt))) return null
  let raw: Uint8Array
  try {
    raw = fromBase64Url(publicKey)
  } catch {
    return null
  }
  if (raw.length !== PUBLIC_KEY_BYTES || toBase64Url(raw) !== publicKey) return null
  if (id !== deviceId(raw) || fingerprint !== fingerprintFor(raw)) return null
  return { id, name, fingerprint, addedAt, lastSeenAt, publicKey }
}

const devicesUnreadable = (path: string): Error => new Error(`the device list is unreadable: ${path}`)

/** Every accepted device, oldest first; [] only when the file does not exist. Throws when it is unreadable or corrupt. */
export function readDevices(dataDir: string): StoredDevice[] {
  const path = devicesPath(dataDir)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw devicesUnreadable(path)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw devicesUnreadable(path)
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.devices)) throw devicesUnreadable(path)
  const devices: StoredDevice[] = []
  for (const entry of parsed.devices) {
    const device = parseDevice(entry)
    if (device !== null) devices.push(device)
  }
  return devices.sort((a, b) => a.addedAt - b.addedAt)
}

function writeDevices(dataDir: string, devices: readonly StoredDevice[]): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  writeJson(devicesPath(dataDir), { v: 1, devices })
}

function normalizeName(name: string): string {
  const trimmed = name.trim().slice(0, MAX_DEVICE_NAME_LENGTH)
  return trimmed === "" ? DEFAULT_DEVICE_NAME : trimmed
}

function newDevice(device: { readonly name: string; readonly publicKey: Uint8Array }): StoredDevice {
  if (device.publicKey.length !== PUBLIC_KEY_BYTES) {
    throw new Error(`A device public key must be ${PUBLIC_KEY_BYTES} bytes, got ${device.publicKey.length}.`)
  }
  return {
    id: deviceId(device.publicKey),
    name: normalizeName(device.name),
    fingerprint: fingerprintFor(device.publicKey),
    addedAt: Date.now(),
    lastSeenAt: null,
    publicKey: toBase64Url(device.publicKey),
  }
}

/** Accepts a device (the same key again only renames it and keeps its `addedAt`). Throws on a key that is not 65 bytes. */
export function addDevice(dataDir: string, device: { readonly name: string; readonly publicKey: Uint8Array }): StoredDevice {
  if (device.publicKey.length !== PUBLIC_KEY_BYTES) {
    throw new Error(`A device public key must be ${PUBLIC_KEY_BYTES} bytes, got ${device.publicKey.length}.`)
  }
  const publicKey = toBase64Url(device.publicKey)
  const name = normalizeName(device.name)
  const devices = readDevices(dataDir)
  const existing = devices.findIndex((entry) => entry.publicKey === publicKey)
  let saved: StoredDevice
  if (existing >= 0) {
    const previous = devices[existing]!
    saved = { ...previous, name }
    devices[existing] = saved
  } else {
    saved = newDevice(device)
    devices.push(saved)
  }
  writeDevices(dataDir, devices)
  return saved
}

/** Makes `device` the only accepted device: a new link starts from a fresh set of browsers. */
export function resetDevices(dataDir: string, device: { readonly name: string; readonly publicKey: Uint8Array }): StoredDevice {
  const saved = newDevice(device)
  writeDevices(dataDir, [saved])
  return saved
}

/** False when no device has that id. */
export function removeDevice(dataDir: string, id: string): boolean {
  const devices = readDevices(dataDir)
  const index = devices.findIndex((device) => device.id === id)
  if (index < 0) return false
  devices.splice(index, 1)
  writeDevices(dataDir, devices)
  return true
}

/** The accepted device with this public key, or null. */
export function findDevice(dataDir: string, publicKey: Uint8Array): StoredDevice | null {
  const key = toBase64Url(publicKey)
  try {
    return readDevices(dataDir).find((device) => device.publicKey === key) ?? null
  } catch {
    return null
  }
}

const lastTouches = new Map<string, number>()

/** Records that a device connected now; writes at most once a minute per device. Never throws. */
export function touchDevice(dataDir: string, id: string): void {
  try {
    const key = `${resolve(dataDir)}\0${id}`
    const now = Date.now()
    const last = lastTouches.get(key)
    if (last !== undefined && now - last < TOUCH_INTERVAL_MS) return
    const devices = readDevices(dataDir)
    const index = devices.findIndex((device) => device.id === id)
    if (index < 0) return
    lastTouches.set(key, now)
    devices[index] = { ...devices[index]!, lastSeenAt: now }
    writeDevices(dataDir, devices)
  } catch {
    // Recording activity is best-effort; a failed write must never break a tunnel.
  }
}
