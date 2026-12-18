// @effect-diagnostics extendsNativeError:off
/**
 * The end-to-end encrypted tunnel between the owner's browser and a server linked with the setup command.
 *
 * app.kiko.works carries the tunnel (browser → gateway → relay → the server's agent) but holds no key that opens it:
 * the browser and the server authenticate each other with keys that never leave them, and every byte inside is
 * AES-256-GCM. Inside, the browser speaks the relay's own frames (`./relay.ts`): `req`/`res`/`end`/`ws-open`… so a
 * request through the tunnel is answered exactly as one arriving at the server directly.
 *
 * Keys
 * - Server identity: an ECDSA P-256 key pair the server makes on first start (`data/identity.json`).
 * - Device key: an ECDSA P-256 key pair a browser makes for itself; its private half is non-extractable and stays in
 *   that browser's IndexedDB. The server keeps the public halves it accepts (`data/devices.json`).
 * - Both learn the other's public key at pairing, authenticated by the one-time code (see `pairingTag`): the code is
 *   made by the browser and only reaches the server through the command the user pastes, so app.kiko.works, which
 *   only ever sees the code's hash, cannot swap either key.
 *
 * Handshake (each message is one binary WebSocket message; all public keys are uncompressed P-256 points, 65 bytes;
 * all signatures are ECDSA P-256 with SHA-256 in IEEE P1363 form, r||s, 64 bytes, as WebCrypto produces):
 *
 *   ClientHello  = [0x10][version=1][client ephemeral ECDH public key, 65][client nonce, 32]                 99 bytes
 *   ServerHello  = [0x11][version=1][server ephemeral ECDH public key, 65][server nonce, 32][signature, 64]   163 bytes
 *                  signature: by the server identity key over
 *                  ascii("kiko-tunnel-v1/server") || ClientHello || ServerHello[0, 99)
 *   ClientAuth   = [0x12][version=1][device public key, 65][signature, 64]                                  131 bytes
 *                  signature: by the device key over ascii("kiko-tunnel-v1/client") || ClientHello || ServerHello
 *
 *   The browser refuses a ServerHello whose signature does not verify with the server key it pinned at pairing; the
 *   server refuses a ClientAuth from a device key it does not hold, or whose signature does not verify.
 *
 *   shared = ECDH(client ephemeral, server ephemeral), 32 bytes (WebCrypto deriveBits, 256 bits)
 *   okm    = HKDF-SHA256(ikm = shared, salt = SHA-256(ClientHello || ServerHello || ClientAuth),
 *                        info = ascii("kiko-tunnel-v1/keys"), length = 64 bytes)
 *   browser → server key = okm[0, 32), server → browser key = okm[32, 64); both AES-256-GCM.
 *
 * Records (every message after ClientAuth, both directions, one binary WebSocket message each):
 *   ciphertext = AES-256-GCM(key of the direction, iv = 4 zero bytes || uint64 big-endian counter, no additional data,
 *                            plaintext = [kind, 1 byte] || payload)
 *   Each direction counts its own records from 0 and the counter is never sent: a record dropped, replayed or reordered
 *   fails to decrypt, and the tunnel closes. The server's first record is a `meta` `ready`.
 */

export const TUNNEL_PATH = "/api/v1/tunnel"
export const TUNNEL_VERSION = 1

export const HandshakeType = { clientHello: 0x10, serverHello: 0x11, clientAuth: 0x12 } as const

export const PUBLIC_KEY_BYTES = 65
const NONCE_BYTES = 32
const SIGNATURE_BYTES = 64
export const CLIENT_HELLO_BYTES = 2 + PUBLIC_KEY_BYTES + NONCE_BYTES
export const SERVER_HELLO_BYTES = CLIENT_HELLO_BYTES + SIGNATURE_BYTES
export const CLIENT_AUTH_BYTES = 2 + PUBLIC_KEY_BYTES + SIGNATURE_BYTES

export const SERVER_SIGNATURE_CONTEXT = "kiko-tunnel-v1/server"
const CLIENT_SIGNATURE_CONTEXT = "kiko-tunnel-v1/client"
const KEY_DERIVATION_INFO = "kiko-tunnel-v1/keys"

/** What a record's plaintext carries after its kind byte. */
export const RecordKind = {
  /** UTF-8 of a relay control frame, exactly as `encodeControl` makes it. */
  control: 1,
  /** A relay data frame, exactly as `encodeData` makes it. */
  data: 2,
  /** UTF-8 JSON of a `TunnelMeta`. */
  meta: 3,
} as const
export type RecordKind = (typeof RecordKind)[keyof typeof RecordKind]

export type TunnelMeta =
  /** The server's first record. */
  | { readonly t: "ready"; readonly serverName: string; readonly version: string }
  | { readonly t: "error"; readonly error: string; readonly message: string }
  /** The browser sends one every `TUNNEL_PING_MS`; the server answers each with a `pong`. */
  | { readonly t: "ping" }
  | { readonly t: "pong" }

/** How often the browser pings inside the tunnel; it closes a tunnel that has sent nothing for twice this plus 10 s. */
export const TUNNEL_PING_MS = 25_000
/** How long the server waits for the whole handshake before closing with `TUNNEL_CLOSE_BAD_HANDSHAKE`. */
export const TUNNEL_HANDSHAKE_TIMEOUT_MS = 15_000

/** WebSocket close codes the server ends a tunnel with. */
export const TUNNEL_CLOSE_BAD_HANDSHAKE = 4400
/** The device key is not one this server accepts (never added, or removed in Settings). */
export const TUNNEL_CLOSE_DEVICE_UNAUTHORIZED = 4401
export const TUNNEL_CLOSE_INTERNAL = 4500

/** Largest record either side accepts: a relay WebSocket message (32 MiB) plus framing. */
export const MAX_RECORD_BYTES = 32 * 1024 * 1024 + 1024

export type TunnelErrorCode =
  /** The server's signature did not verify with the pinned key: not the server this browser paired with. */
  | "server_unverified"
  /** The server does not accept this browser's device key. */
  | "device_unauthorized"
  /** A malformed or unexpected handshake message. */
  | "bad_handshake"
  /** A record failed to decrypt (tampered, dropped, replayed or reordered), or was malformed. */
  | "bad_record"

/**
 * Construct with `new TunnelError({ code, message })`. A plain Error, so the runner and the browser use this module
 * without Effect.
 */
export class TunnelError extends Error {
  override readonly name = "TunnelError"
  readonly code: TunnelErrorCode
  constructor(options: { readonly code: TunnelErrorCode; readonly message: string }) {
    super(options.message)
    this.code = options.code
  }
}

// ── Encoding helpers ─────────────────────────────────────────────────────────────────────────────────────────────

const ascii = (text: string): Uint8Array => new TextEncoder().encode(text)

/** WebCrypto wants bytes backed by a plain ArrayBuffer. */
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes)

const concat = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const randomBytes = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length))

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

/** Decodes unpadded base64url; throws on any other alphabet. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error("not base64url")
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/** A short, human-comparable name for a public key: the first 8 bytes of its SHA-256 as hex in groups of four. */
export async function keyFingerprint(publicKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", own(publicKey)))
  return (toHex(digest.subarray(0, 8)).match(/.{4}/g) ?? []).join(" ")
}

// ── Keys ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const

export interface SigningKeyPair {
  readonly privateKey: CryptoKey
  /** The raw uncompressed public point, 65 bytes. */
  readonly publicKey: Uint8Array
}

const rawPublic = async (key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.exportKey("raw", key))

/** A fresh ECDSA P-256 key pair. `extractable` only for the server identity, which is stored as a JWK. */
export async function generateSigningKeyPair(extractable: boolean): Promise<SigningKeyPair> {
  const pair = await crypto.subtle.generateKey(ECDSA, extractable, ["sign", "verify"])
  return { privateKey: pair.privateKey, publicKey: await rawPublic(pair.publicKey) }
}

/** A P-256 private key as a JSON Web Key: what the server stores its identity as. */
export interface PrivateJwk {
  readonly kty: "EC"
  readonly crv: "P-256"
  readonly x: string
  readonly y: string
  readonly d: string
}

const isPrivateJwk = (value: unknown): value is PrivateJwk => {
  const jwk = value as Partial<Record<keyof PrivateJwk, unknown>> | null
  return jwk?.kty === "EC" && jwk.crv === "P-256" && typeof jwk.x === "string" && typeof jwk.y === "string" && typeof jwk.d === "string"
}

/** The private JWK of an extractable signing key, to store. */
export async function exportSigningKey(privateKey: CryptoKey): Promise<PrivateJwk> {
  const jwk: unknown = await crypto.subtle.exportKey("jwk", privateKey)
  if (!isPrivateJwk(jwk)) throw new Error("not a P-256 private key")
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }
}

/** A stored private JWK back as a signing key pair (the public point is rebuilt from the JWK's x and y). Throws on anything else. */
export async function importSigningKey(jwk: unknown): Promise<SigningKeyPair> {
  if (!isPrivateJwk(jwk)) throw new Error("not a P-256 private key")
  const x = fromBase64Url(jwk.x)
  const y = fromBase64Url(jwk.y)
  if (x.length !== 32 || y.length !== 32) throw new Error("not a P-256 private key")
  const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d }, ECDSA, false, ["sign"])
  return { privateKey, publicKey: concat(new Uint8Array([4]), x, y) }
}

const sign = async (privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.sign(SIGN, privateKey, own(data)))

/** False for a key that is not a valid P-256 point, as for a signature that does not verify. */
async function verifySignature(publicKey: Uint8Array, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey("raw", own(publicKey), ECDSA, false, ["verify"])
  } catch {
    return false
  }
  return crypto.subtle.verify(SIGN, key, own(signature), own(data))
}

// ── Pairing ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** 16 random bytes as 32 lowercase hex characters: the one-time code a browser puts in the setup command. */
export function newPairingCode(): string {
  return toHex(randomBytes(16))
}

/** What app.kiko.works stores and looks a code up by: hex SHA-256 of ascii("kiko-pair-v1/route:" + code). */
export async function pairingCodeHash(code: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", own(ascii(`kiko-pair-v1/route:${code}`)))))
}

const tagKey = (code: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", own(ascii(code)), { name: "HMAC", hash: "SHA-256" }, false, [usage])

/**
 * Proof that a public key was sent by whoever holds the code: base64url HMAC-SHA256 with key = utf8(code) over
 * ascii("kiko-pair-v1/" + role) || publicKey. The browser tags its device key, the server tags its identity key.
 */
export async function pairingTag(code: string, role: "device" | "server", publicKey: Uint8Array): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await tagKey(code, "sign"), concat(ascii(`kiko-pair-v1/${role}`), publicKey))
  return toBase64Url(new Uint8Array(mac))
}

/** Constant-time check of a `pairingTag`. False (never a throw) for a malformed tag. */
export async function verifyPairingTag(code: string, role: "device" | "server", publicKey: Uint8Array, tag: string): Promise<boolean> {
  let mac: Uint8Array<ArrayBuffer>
  try {
    mac = fromBase64Url(tag)
  } catch {
    return false
  }
  if (mac.length !== 32 || code === "") return false
  // WebCrypto's HMAC verify compares in constant time.
  return crypto.subtle.verify("HMAC", await tagKey(code, "verify"), mac, concat(ascii(`kiko-pair-v1/${role}`), publicKey))
}

// ── Records ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface OpenedRecord {
  readonly kind: number
  readonly payload: Uint8Array
}

/**
 * One side's record layer after the handshake. `seal` and `open` each keep their own counter, assigned when called,
 * and each serialises internally so its promises resolve in call order: send sealed records in the order `seal` was
 * called, and call `open` in the order records arrived.
 */
export interface TunnelCipher {
  readonly seal: (kind: RecordKind, payload: Uint8Array) => Promise<Uint8Array>
  /** Throws `TunnelError("bad_record")` on any failure; after one failure every later call fails too. */
  readonly open: (record: Uint8Array) => Promise<OpenedRecord>
}

const GCM_TAG_BYTES = 16

const nonceFor = (counter: number): Uint8Array<ArrayBuffer> => {
  const iv = new Uint8Array(12)
  const view = new DataView(iv.buffer)
  view.setUint32(4, Math.floor(counter / 2 ** 32))
  view.setUint32(8, counter >>> 0)
  return iv
}

const badRecord = (message: string) => new TunnelError({ code: "bad_record", message })

async function makeCipher(sendKey: CryptoKey, receiveKey: CryptoKey): Promise<TunnelCipher> {
  let sent = 0
  let received = 0
  let sealing: Promise<unknown> = Promise.resolve()
  let opening: Promise<unknown> = Promise.resolve()
  let failed = false
  const quiet = () => undefined
  return {
    seal: (kind, payload) => {
      const counter = sent++
      const plaintext = concat(new Uint8Array([kind]), payload)
      const sealed = sealing.then(
        async () => new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonceFor(counter) }, sendKey, plaintext)),
      )
      sealing = sealed.then(quiet, quiet)
      return sealed
    },
    open: (record) => {
      const counter = received++
      const opened = opening.then(async (): Promise<OpenedRecord> => {
        if (failed) throw badRecord("the tunnel already failed")
        if (record.length < GCM_TAG_BYTES + 1 || record.length > MAX_RECORD_BYTES) {
          failed = true
          throw badRecord("a record of the wrong size")
        }
        let plaintext: Uint8Array
        try {
          plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonceFor(counter) }, receiveKey, own(record)))
        } catch {
          failed = true
          throw badRecord("a record that does not decrypt (tampered, dropped, replayed or reordered)")
        }
        if (plaintext.length < 1) {
          failed = true
          throw badRecord("an empty record")
        }
        return { kind: plaintext[0]!, payload: plaintext.subarray(1) }
      })
      opening = opened.then(quiet, quiet)
      return opened
    },
  }
}

/** Both directions' AES keys from the ECDH secret and the whole handshake transcript. */
async function deriveCipher(
  ownEphemeral: CryptoKey,
  peerEphemeral: Uint8Array,
  transcript: Uint8Array,
  side: "client" | "server",
): Promise<TunnelCipher> {
  let peer: CryptoKey
  try {
    peer = await crypto.subtle.importKey("raw", own(peerEphemeral), ECDH, false, [])
  } catch {
    throw new TunnelError({ code: "bad_handshake", message: "the peer's ephemeral key is not a P-256 point" })
  }
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, ownEphemeral, 256)
  const salt = await crypto.subtle.digest("SHA-256", own(transcript))
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"])
  const okm = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: own(ascii(KEY_DERIVATION_INFO)) }, hkdf, 512),
  )
  const aes = (bytes: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") =>
    crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [usage])
  const toServer = okm.slice(0, 32)
  const toClient = okm.slice(32, 64)
  return side === "client"
    ? makeCipher(await aes(toServer, "encrypt"), await aes(toClient, "decrypt"))
    : makeCipher(await aes(toClient, "encrypt"), await aes(toServer, "decrypt"))
}

// ── Handshake ────────────────────────────────────────────────────────────────────────────────────────────────────

const badHandshake = (message: string) => new TunnelError({ code: "bad_handshake", message })

function expectMessage(bytes: Uint8Array, type: number, length: number, name: string): void {
  if (bytes.length !== length || bytes[0] !== type) throw badHandshake(`expected a ${name}`)
  if (bytes[1] !== TUNNEL_VERSION) throw badHandshake(`a ${name} of tunnel version ${bytes[1]}, not ${TUNNEL_VERSION}`)
}

async function newEphemeral(): Promise<{ readonly pair: CryptoKeyPair; readonly publicKey: Uint8Array<ArrayBuffer> }> {
  const pair = await crypto.subtle.generateKey(ECDH, false, ["deriveBits"])
  return { pair, publicKey: await rawPublic(pair.publicKey) }
}

/** Opaque state a client keeps between its ClientHello and the ServerHello. */
export interface ClientHandshake {
  readonly hello: Uint8Array
  /** @internal */ readonly ephemeral: CryptoKeyPair
}

export async function startClientHandshake(): Promise<ClientHandshake> {
  const ephemeral = await newEphemeral()
  const hello = concat(new Uint8Array([HandshakeType.clientHello, TUNNEL_VERSION]), ephemeral.publicKey, randomBytes(NONCE_BYTES))
  return { hello, ephemeral: ephemeral.pair }
}

export interface ClientCredentials {
  readonly device: SigningKeyPair
  /** The server identity public key pinned at pairing. */
  readonly serverPublicKey: Uint8Array
}

/**
 * Checks the ServerHello against the pinned server key and answers it. Throws `TunnelError("server_unverified")` when
 * the signature does not verify, `TunnelError("bad_handshake")` when the message is malformed.
 */
export async function finishClientHandshake(
  handshake: ClientHandshake,
  serverHello: Uint8Array,
  credentials: ClientCredentials,
): Promise<{ readonly auth: Uint8Array; readonly cipher: TunnelCipher }> {
  expectMessage(serverHello, HandshakeType.serverHello, SERVER_HELLO_BYTES, "ServerHello")
  const signed = serverHello.subarray(0, CLIENT_HELLO_BYTES)
  const signature = serverHello.subarray(CLIENT_HELLO_BYTES)
  const verified = await verifySignature(credentials.serverPublicKey, signature, concat(ascii(SERVER_SIGNATURE_CONTEXT), handshake.hello, signed))
  if (!verified) throw new TunnelError({ code: "server_unverified", message: "the server did not prove it holds the key this browser paired with" })
  const deviceSignature = await sign(credentials.device.privateKey, concat(ascii(CLIENT_SIGNATURE_CONTEXT), handshake.hello, serverHello))
  const auth = concat(new Uint8Array([HandshakeType.clientAuth, TUNNEL_VERSION]), credentials.device.publicKey, deviceSignature)
  if (auth.length !== CLIENT_AUTH_BYTES) throw badHandshake("this browser's device key is not a P-256 point")
  const cipher = await deriveCipher(handshake.ephemeral.privateKey, serverHello.subarray(2, 2 + PUBLIC_KEY_BYTES), concat(handshake.hello, serverHello, auth), "client")
  return { auth, cipher }
}

/** Opaque state a server keeps between its ServerHello and the ClientAuth. */
export interface ServerHandshake {
  readonly hello: Uint8Array
  /** @internal */ readonly clientHello: Uint8Array
  /** @internal */ readonly ephemeral: CryptoKeyPair
}

/** Answers a ClientHello, signed with the server identity. Throws `TunnelError("bad_handshake")` when malformed. */
export async function answerClientHello(clientHello: Uint8Array, identity: SigningKeyPair): Promise<ServerHandshake> {
  expectMessage(clientHello, HandshakeType.clientHello, CLIENT_HELLO_BYTES, "ClientHello")
  const ownHello = new Uint8Array(clientHello)
  const ephemeral = await newEphemeral()
  const unsigned = concat(new Uint8Array([HandshakeType.serverHello, TUNNEL_VERSION]), ephemeral.publicKey, randomBytes(NONCE_BYTES))
  const signature = await sign(identity.privateKey, concat(ascii(SERVER_SIGNATURE_CONTEXT), ownHello, unsigned))
  return { hello: concat(unsigned, signature), clientHello: ownHello, ephemeral: ephemeral.pair }
}

/**
 * Checks the ClientAuth: its signature must verify and the device key must be one `isAllowedDevice` accepts. Throws
 * `TunnelError("bad_handshake")` or `TunnelError("device_unauthorized")`.
 */
export async function finishServerHandshake(
  handshake: ServerHandshake,
  clientAuth: Uint8Array,
  isAllowedDevice: (devicePublicKey: Uint8Array) => boolean | Promise<boolean>,
): Promise<{ readonly cipher: TunnelCipher; readonly devicePublicKey: Uint8Array }> {
  expectMessage(clientAuth, HandshakeType.clientAuth, CLIENT_AUTH_BYTES, "ClientAuth")
  const devicePublicKey = new Uint8Array(clientAuth.subarray(2, 2 + PUBLIC_KEY_BYTES))
  const signature = clientAuth.subarray(2 + PUBLIC_KEY_BYTES)
  const verified = await verifySignature(devicePublicKey, signature, concat(ascii(CLIENT_SIGNATURE_CONTEXT), handshake.clientHello, handshake.hello))
  if (!verified) throw badHandshake("the browser did not prove it holds its device key")
  if (!(await isAllowedDevice(devicePublicKey))) {
    throw new TunnelError({ code: "device_unauthorized", message: "this server does not accept this browser" })
  }
  const cipher = await deriveCipher(
    handshake.ephemeral.privateKey,
    handshake.clientHello.subarray(2, 2 + PUBLIC_KEY_BYTES),
    concat(handshake.clientHello, handshake.hello, clientAuth),
    "server",
  )
  return { cipher, devicePublicKey }
}
