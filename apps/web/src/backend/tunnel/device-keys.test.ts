import { afterEach, describe, expect, it, vi } from "vitest"
import { browserDeviceName, forgetDevice, loadDevice, newDeviceKey, saveDevice } from "./device-keys"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("newDeviceKey", () => {
  it("makes a non-extractable P-256 signing key pair", async () => {
    const pair = await newDeviceKey()
    expect(pair.privateKey.type).toBe("private")
    expect(pair.privateKey.extractable).toBe(false)
    expect(pair.privateKey.algorithm).toMatchObject({ name: "ECDSA", namedCurve: "P-256" })
    expect(pair.publicKey).toBeInstanceOf(Uint8Array)
    expect(pair.publicKey).toHaveLength(65)
    expect(pair.publicKey[0]).toBe(4)
  })
})

describe("device storage without IndexedDB", () => {
  it("loads null when IndexedDB is missing", async () => {
    vi.stubGlobal("indexedDB", undefined)
    await expect(loadDevice("relay-1")).resolves.toBeNull()
  })

  it("loads null when IndexedDB throws", async () => {
    vi.stubGlobal("indexedDB", {
      open() {
        throw new Error("private mode")
      },
    })
    await expect(loadDevice("relay-1")).resolves.toBeNull()
  })

  it("loads null when the database is blocked", async () => {
    const request: { onblocked?: () => void } = {}
    vi.stubGlobal("indexedDB", {
      open() {
        setTimeout(() => request.onblocked?.(), 0)
        return request
      },
    })
    await expect(loadDevice("relay-1")).resolves.toBeNull()
  })

  it("forgets without failing when IndexedDB is missing", async () => {
    vi.stubGlobal("indexedDB", undefined)
    await expect(forgetDevice("relay-1")).resolves.toBeUndefined()
  })
})

const maybeIt = typeof indexedDB === "undefined" ? it.skip : it
maybeIt("round-trips a device through IndexedDB", async () => {
  const pair = await newDeviceKey()
  const relayId = `relay-${Math.random().toString(36).slice(2)}`
  const serverPublicKey = new Uint8Array(65).fill(7)
  await saveDevice({
    relayId,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    serverPublicKey,
    serverName: "My Mac",
  })
  const loaded = await loadDevice(relayId)
  expect(loaded).not.toBeNull()
  expect(loaded!.relayId).toBe(relayId)
  expect(loaded!.privateKey).toBeInstanceOf(CryptoKey)
  expect(loaded!.privateKey.extractable).toBe(false)
  expect(loaded!.privateKey.algorithm).toMatchObject({ name: "ECDSA", namedCurve: "P-256" })
  expect(Array.from(loaded!.publicKey)).toEqual(Array.from(pair.publicKey))
  expect(Array.from(loaded!.serverPublicKey)).toEqual(Array.from(serverPublicKey))
  expect(loaded!.serverName).toBe("My Mac")
  expect(typeof loaded!.savedAt).toBe("number")

  await forgetDevice(relayId)
  await expect(loadDevice(relayId)).resolves.toBeNull()
})

const setNavigator = (value: { userAgent?: string; userAgentData?: { brands?: Array<{ brand: string }>; platform?: string } }) => {
  vi.stubGlobal("navigator", value)
}

describe("browserDeviceName", () => {
  it("names Chrome on macOS", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    })
    expect(browserDeviceName()).toBe("Chrome on macOS")
  })

  it("names Safari on iOS", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    })
    expect(browserDeviceName()).toBe("Safari on iOS")
  })

  it("names Safari on iPadOS", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    })
    expect(browserDeviceName()).toBe("Safari on iPadOS")
  })

  it("names Firefox on Windows", () => {
    setNavigator({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
    })
    expect(browserDeviceName()).toBe("Firefox on Windows")
  })

  it("names Edge before Chrome", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    })
    expect(browserDeviceName()).toBe("Edge on Windows")
  })

  it("names Opera before Chrome", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0",
    })
    expect(browserDeviceName()).toBe("Opera on Linux")
  })

  it("names Chrome on ChromeOS and Android", () => {
    setNavigator({
      userAgent:
        "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    })
    expect(browserDeviceName()).toBe("Chrome on ChromeOS")
    setNavigator({
      userAgent:
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    })
    expect(browserDeviceName()).toBe("Chrome on Android")
  })

  it("falls back to Browser on this device", () => {
    setNavigator({ userAgent: "curl/8.6.0" })
    expect(browserDeviceName()).toBe("Browser on this device")
  })

  it("prefers userAgentData brands and platform when present", () => {
    setNavigator({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
      userAgentData: {
        brands: [{ brand: "Not?A_Brand" }, { brand: "Chromium" }, { brand: "Microsoft Edge" }],
        platform: "Windows",
      },
    })
    expect(browserDeviceName()).toBe("Edge on Windows")
    setNavigator({
      userAgent: "Mozilla/5.0",
      userAgentData: { brands: [{ brand: "Google Chrome" }, { brand: "Chromium" }], platform: "Chrome OS" },
    })
    expect(browserDeviceName()).toBe("Chrome on ChromeOS")
    setNavigator({
      userAgent: "Mozilla/5.0",
      userAgentData: { brands: [{ brand: "Google Chrome" }], platform: "macOS" },
    })
    expect(browserDeviceName()).toBe("Chrome on macOS")
  })

  it("is at most 120 characters and handles a missing navigator", () => {
    vi.stubGlobal("navigator", undefined)
    expect(browserDeviceName()).toBe("Browser on this device")
    expect(browserDeviceName().length).toBeLessThanOrEqual(120)
  })
})
