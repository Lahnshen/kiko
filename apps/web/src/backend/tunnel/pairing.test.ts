import {
  generateSigningKeyPair,
  pairingCodeHash,
  pairingTag,
  toBase64Url,
  verifyPairingTag,
} from "@kiko/protocol/tunnel"
import { beforeEach, describe, expect, it, vi } from "vitest"

const deviceMocks = vi.hoisted(() => ({
  newDeviceKey: vi.fn(),
  saveDevice: vi.fn(),
  browserDeviceName: vi.fn(() => "Chrome on macOS"),
}))

vi.mock("./device-keys", () => ({
  newDeviceKey: deviceMocks.newDeviceKey,
  saveDevice: deviceMocks.saveDevice,
  browserDeviceName: deviceMocks.browserDeviceName,
}))

import { acceptServer, preparePairing } from "./pairing"

beforeEach(() => {
  deviceMocks.newDeviceKey.mockReset()
  deviceMocks.newDeviceKey.mockImplementation(() => generateSigningKeyPair(false))
  deviceMocks.saveDevice.mockReset()
  deviceMocks.saveDevice.mockResolvedValue(undefined)
  deviceMocks.browserDeviceName.mockReset()
  deviceMocks.browserDeviceName.mockReturnValue("Chrome on macOS")
})

describe("preparePairing", () => {
  it("makes a code and device key whose request fields verify with the code", async () => {
    const pending = await preparePairing("link")
    expect(pending.code).toMatch(/^[0-9a-f]{32}$/)
    expect(pending.request.purpose).toBe("link")
    expect(pending.request.codeHash).toBe(await pairingCodeHash(pending.code))
    expect(pending.request.devicePublicKey).toBe(toBase64Url(pending.device.publicKey))
    expect(pending.request.deviceTag).toBe(await pairingTag(pending.code, "device", pending.device.publicKey))
    expect(await verifyPairingTag(pending.code, "device", pending.device.publicKey, pending.request.deviceTag)).toBe(true)
    expect(pending.request.deviceName).toBe("Chrome on macOS")
  })

  it("tags a device-code request the same way, with its own purpose", async () => {
    const pending = await preparePairing("device")
    expect(pending.request.purpose).toBe("device")
    expect(await verifyPairingTag(pending.code, "device", pending.device.publicKey, pending.request.deviceTag)).toBe(true)
  })
})

describe("acceptServer", () => {
  const signedStatus = async (pending: Awaited<ReturnType<typeof preparePairing>>) => {
    const server = await generateSigningKeyPair(false)
    return {
      serverPublicKey: toBase64Url(server.publicKey),
      serverTag: await pairingTag(pending.code, "server", server.publicKey),
      serverKey: server.publicKey,
    }
  }

  it("waits until the status carries the server's relay id, key and tag", async () => {
    const pending = await preparePairing("link")
    const signed = await signedStatus(pending)
    for (const status of [
      { state: "waiting" as const },
      { state: "linked" as const, serverPublicKey: signed.serverPublicKey, serverTag: signed.serverTag },
      { state: "linked" as const, relayId: "a".repeat(32), serverTag: signed.serverTag },
      { state: "linked" as const, relayId: "a".repeat(32), serverPublicKey: signed.serverPublicKey },
    ]) {
      expect(await acceptServer(pending, status)).toBe("waiting")
    }
    expect(deviceMocks.saveDevice).not.toHaveBeenCalled()
  })

  it("saves the device with the pinned server key once the tag verifies", async () => {
    const pending = await preparePairing("link")
    const signed = await signedStatus(pending)
    const relayId = "b".repeat(32)
    const result = await acceptServer(pending, {
      state: "linked",
      relayId,
      serverPublicKey: signed.serverPublicKey,
      serverTag: signed.serverTag,
      serverName: "Ada's Mac",
    })
    expect(result).toBe("saved")
    expect(deviceMocks.saveDevice).toHaveBeenCalledTimes(1)
    const saved = deviceMocks.saveDevice.mock.calls[0]![0]
    expect(saved).toMatchObject({
      relayId,
      privateKey: pending.device.privateKey,
      publicKey: pending.device.publicKey,
      serverName: "Ada's Mac",
    })
    expect(Array.from(saved.serverPublicKey)).toEqual(Array.from(signed.serverKey))
  })

  it("refuses a key whose tag does not verify with the code, saving nothing", async () => {
    const pending = await preparePairing("link")
    const signed = await signedStatus(pending)
    const other = await generateSigningKeyPair(false)
    const result = await acceptServer(pending, {
      state: "linked",
      relayId: "c".repeat(32),
      serverPublicKey: toBase64Url(other.publicKey),
      serverTag: signed.serverTag,
      serverName: "Ada's Mac",
    })
    expect(result).toBe("unverified")
    expect(deviceMocks.saveDevice).not.toHaveBeenCalled()
  })

  it("refuses a key that is not a 65-byte P-256 point, saving nothing", async () => {
    const pending = await preparePairing("link")
    const short = new Uint8Array(64).fill(4)
    const result = await acceptServer(pending, {
      state: "linked",
      relayId: "d".repeat(32),
      serverPublicKey: toBase64Url(short),
      serverTag: await pairingTag(pending.code, "server", short),
      serverName: "Ada's Mac",
    })
    expect(result).toBe("unverified")
    expect(deviceMocks.saveDevice).not.toHaveBeenCalled()
  })

  it("refuses a server key that is not valid base64url", async () => {
    const pending = await preparePairing("link")
    const result = await acceptServer(pending, {
      state: "linked",
      relayId: "e".repeat(32),
      serverPublicKey: "not base64url!",
      serverTag: "A".repeat(43),
    })
    expect(result).toBe("unverified")
    expect(deviceMocks.saveDevice).not.toHaveBeenCalled()
  })
})
