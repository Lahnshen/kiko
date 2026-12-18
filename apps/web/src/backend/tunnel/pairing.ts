import type { SelfHostedPairingRequest, SelfHostedPairingStatus } from "@kiko/protocol"
import {
  fromBase64Url,
  newPairingCode,
  pairingCodeHash,
  pairingTag,
  PUBLIC_KEY_BYTES,
  toBase64Url,
  verifyPairingTag,
  type SigningKeyPair,
} from "@kiko/protocol/tunnel"
import { browserDeviceName, newDeviceKey, saveDevice } from "./device-keys"

/** A pairing code and device key that exist only in memory, plus the request that hands their proof to the control plane. */
export interface PendingPairing {
  /** The one-time code in the command the user pastes. Never stored or sent anywhere. */
  readonly code: string
  readonly device: SigningKeyPair
  readonly request: SelfHostedPairingRequest
}

/** Makes a fresh one-time code and this browser's device key, and tags the key so the server can tell it apart. */
export async function preparePairing(purpose: "link" | "device"): Promise<PendingPairing> {
  const code = newPairingCode()
  const device = await newDeviceKey()
  const request: SelfHostedPairingRequest = {
    purpose,
    codeHash: await pairingCodeHash(code),
    devicePublicKey: toBase64Url(device.publicKey),
    deviceTag: await pairingTag(code, "device", device.publicKey),
    deviceName: browserDeviceName(),
  }
  return { code, device, request }
}

export type AcceptResult = "saved" | "waiting" | "unverified"

/**
 * Once the setup command has run and the control plane reports the server's identity key, pins it if the code's tag
 * proves the key came from the server that held the code. A key that does not verify is never saved.
 */
export async function acceptServer(pending: PendingPairing, status: SelfHostedPairingStatus): Promise<AcceptResult> {
  const { relayId, serverPublicKey, serverTag } = status
  if (!relayId || !serverPublicKey || !serverTag) return "waiting"
  let key: Uint8Array
  try {
    key = fromBase64Url(serverPublicKey)
  } catch {
    return "unverified"
  }
  if (key.length !== PUBLIC_KEY_BYTES) return "unverified"
  if (!(await verifyPairingTag(pending.code, "server", key, serverTag))) return "unverified"
  await saveDevice({
    relayId,
    privateKey: pending.device.privateKey,
    publicKey: pending.device.publicKey,
    serverPublicKey: key,
    serverName: status.serverName ?? "Your server",
  })
  return "saved"
}
