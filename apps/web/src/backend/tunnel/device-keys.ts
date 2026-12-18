import { generateSigningKeyPair, type SigningKeyPair } from "@kiko/protocol/tunnel"

/**
 * This browser's device keys for servers linked with the setup command, in IndexedDB
 * (database "kiko-devices", object store "devices", keyed by relay id). The private key is a non-extractable CryptoKey:
 * scripts can use it to sign but never read it, and it never leaves this browser.
 */

export interface StoredDevice {
  readonly relayId: string
  readonly privateKey: CryptoKey
  /** Raw P-256 public point, 65 bytes. */
  readonly publicKey: Uint8Array
  /** The server identity key pinned at pairing (its tag verified with the code). */
  readonly serverPublicKey: Uint8Array
  readonly serverName: string
  readonly savedAt: number
}

const DB_NAME = "kiko-devices"
const DB_VERSION = 1
const STORE_NAME = "devices"

/** Opens (creating on first use) the device-key database. Fails when the browser has no usable IndexedDB. */
function openDevicesDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined" || indexedDB === null) {
      reject(new Error("IndexedDB is not available"))
      return
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch (error) {
      reject(error)
      return
    }
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: "relayId" })
    }
    request.onsuccess = () => {
      if (settled) {
        request.result.close()
        return
      }
      settled = true
      const db = request.result
      // Another tab upgrading or deleting the database must not be blocked by this connection staying open.
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = () => fail(request.error ?? new Error("could not open the device database"))
    request.onblocked = () => fail(new Error("the device database is blocked"))
  })
}

const isStoredDevice = (value: unknown, relayId: string): value is StoredDevice => {
  if (typeof value !== "object" || value === null) return false
  const device = value as Record<string, unknown>
  return (
    device.relayId === relayId &&
    typeof device.privateKey === "object" &&
    device.privateKey !== null &&
    ArrayBuffer.isView(device.publicKey) &&
    ArrayBuffer.isView(device.serverPublicKey) &&
    typeof device.serverName === "string" &&
    typeof device.savedAt === "number"
  )
}

/** A fresh, non-extractable device key pair. */
export function newDeviceKey(): Promise<SigningKeyPair> {
  return generateSigningKeyPair(false)
}

/** Saves (or replaces) the device for a relay. */
export async function saveDevice(device: Omit<StoredDevice, "savedAt">): Promise<void> {
  const db = await openDevicesDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error("could not save the device"))
      tx.onabort = () => reject(tx.error ?? new Error("could not save the device"))
      const record: StoredDevice = { ...device, savedAt: Date.now() }
      tx.objectStore(STORE_NAME).put(record)
    })
  } finally {
    db.close()
  }
}

/** The device for a relay, or null (also null when IndexedDB is unavailable). */
export async function loadDevice(relayId: string): Promise<StoredDevice | null> {
  let db: IDBDatabase
  try {
    db = await openDevicesDb()
  } catch {
    return null
  }
  try {
    return await new Promise<StoredDevice | null>((resolve) => {
      let found: StoredDevice | null = null
      let settled = false
      const finish = (value: StoredDevice | null) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      const tx = db.transaction(STORE_NAME, "readonly")
      const request = tx.objectStore(STORE_NAME).get(relayId)
      request.onsuccess = () => {
        found = isStoredDevice(request.result, relayId) ? request.result : null
      }
      tx.oncomplete = () => finish(found)
      tx.onerror = () => finish(null)
      tx.onabort = () => finish(null)
    })
  } catch {
    return null
  } finally {
    db.close()
  }
}

export async function forgetDevice(relayId: string): Promise<void> {
  if (typeof indexedDB === "undefined" || indexedDB === null) return
  let db: IDBDatabase
  try {
    db = await openDevicesDb()
  } catch {
    return
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite")
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error("could not forget the device"))
      tx.onabort = () => reject(tx.error ?? new Error("could not forget the device"))
      tx.objectStore(STORE_NAME).delete(relayId)
    })
  } finally {
    db.close()
  }
}

interface UserAgentDataLike {
  readonly brands?: ReadonlyArray<{ readonly brand?: unknown }>
  readonly platform?: unknown
}

const browserFromUserAgent = (ua: string): string => {
  // Edge and Opera name themselves with their own token before Chrome's, and Chrome carries Safari's token too.
  if (/\bEdg(?:e|A|iOS)?\//i.test(ua)) return "Edge"
  if (/\b(?:OPR|OPiOS)\/|\bOpera\b/i.test(ua)) return "Opera"
  if (/\b(?:Firefox|FxiOS)\//i.test(ua)) return "Firefox"
  if (/\b(?:Chrome|CriOS|Chromium)\//i.test(ua)) return "Chrome"
  if (/\bSafari\//i.test(ua)) return "Safari"
  return ""
}

const browserFromBrands = (brands: ReadonlyArray<{ readonly brand?: unknown }>): string => {
  const names = brands
    .map((entry) => (typeof entry?.brand === "string" ? entry.brand.toLowerCase() : ""))
    .filter((name) => name !== "")
  if (names.some((name) => name.includes("microsoft edge") || name === "edge")) return "Edge"
  if (names.some((name) => name.includes("opera"))) return "Opera"
  if (names.some((name) => name.includes("firefox"))) return "Firefox"
  if (names.some((name) => name.includes("google chrome") || name === "chrome" || name.includes("chromium"))) return "Chrome"
  return ""
}

const osFromPlatform = (platform: string): string => {
  switch (platform.toLowerCase()) {
    case "macos":
    case "mac os":
    case "mac os x":
      return "macOS"
    case "windows":
      return "Windows"
    case "linux":
    case "chromeos":
    case "chrome os":
    case "chromium os":
      return platform.toLowerCase().includes("chrome") ? "ChromeOS" : "Linux"
    case "android":
      return "Android"
    case "ios":
      return "iOS"
    case "ipados":
      return "iPadOS"
    default:
      return ""
  }
}

const osFromUserAgent = (ua: string): string => {
  // ChromeOS and Android carry "Linux" in their UA, and iOS carries "like Mac OS X", so check them first.
  if (/CrOS/i.test(ua)) return "ChromeOS"
  if (/Android/i.test(ua)) return "Android"
  if (/iPhone|iPod/i.test(ua)) return "iOS"
  if (/iPad/i.test(ua)) return "iPadOS"
  if (/Mac OS X|Macintosh/i.test(ua)) return "macOS"
  if (/Windows/i.test(ua)) return "Windows"
  if (/Linux/i.test(ua)) return "Linux"
  return ""
}

/** How this browser names itself in the server's device list, e.g. "Chrome on macOS" (at most 120 characters). */
export function browserDeviceName(): string {
  const nav = typeof navigator === "undefined" ? undefined : (navigator as Navigator & { readonly userAgentData?: UserAgentDataLike })
  const ua = typeof nav?.userAgent === "string" ? nav.userAgent : ""
  const data = nav?.userAgentData
  const brands = Array.isArray(data?.brands) ? data.brands : undefined
  const platform = typeof data?.platform === "string" ? data.platform : ""
  const browser = (brands === undefined ? "" : browserFromBrands(brands)) || browserFromUserAgent(ua) || "Browser"
  const os = (platform === "" ? "" : osFromPlatform(platform)) || osFromUserAgent(ua) || "this device"
  return `${browser} on ${os}`.slice(0, 120)
}
