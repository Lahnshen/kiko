/// <reference types="bun" />
import { describe, expect, test } from "bun:test"
import { createHash, createHmac } from "node:crypto"
import {
  CLIENT_AUTH_BYTES,
  CLIENT_HELLO_BYTES,
  HandshakeType,
  MAX_RECORD_BYTES,
  RecordKind,
  SERVER_HELLO_BYTES,
  SERVER_SIGNATURE_CONTEXT,
  TUNNEL_VERSION,
  TunnelError,
  answerClientHello,
  exportSigningKey,
  finishClientHandshake,
  finishServerHandshake,
  fromBase64Url,
  generateSigningKeyPair,
  importSigningKey,
  keyFingerprint,
  newPairingCode,
  pairingCodeHash,
  pairingTag,
  startClientHandshake,
  toBase64Url,
  verifyPairingTag,
  type ClientHandshake,
  type ServerHandshake,
  type SigningKeyPair,
  type TunnelCipher,
  type TunnelErrorCode,
} from "./tunnel"

const ascii = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)

const copy = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes)

const concat = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const randomBytes = (length: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(length)
  for (let offset = 0; offset < length; offset += 0x10000) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 0x10000, length)))
  }
  return bytes
}

const equalBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index])

const replaceByte = (bytes: Uint8Array, index: number, value: number): Uint8Array => {
  const out = new Uint8Array(bytes)
  out[index] = value
  return out
}

const flipBit = (bytes: Uint8Array, index: number): Uint8Array => {
  const out = new Uint8Array(bytes)
  out[index] = out[index]! ^ 1
  return out
}

async function expectCode(promise: Promise<unknown>, code: TunnelErrorCode): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(TunnelError)
  expect((caught as TunnelError).code).toBe(code)
}

async function newKeys(): Promise<{ identity: SigningKeyPair; device: SigningKeyPair }> {
  return { identity: await generateSigningKeyPair(true), device: await generateSigningKeyPair(false) }
}

interface HandshakeParts {
  identity: SigningKeyPair
  device: SigningKeyPair
  clientHandshake: ClientHandshake
  serverHandshake: ServerHandshake
  auth: Uint8Array
  client: TunnelCipher
}

async function handshakeParts(): Promise<HandshakeParts> {
  const { identity, device } = await newKeys()
  const clientHandshake = await startClientHandshake()
  const serverHandshake = await answerClientHello(clientHandshake.hello, identity)
  const { auth, cipher: client } = await finishClientHandshake(clientHandshake, serverHandshake.hello, {
    device,
    serverPublicKey: identity.publicKey,
  })
  return { identity, device, clientHandshake, serverHandshake, auth, client }
}

interface Session extends HandshakeParts {
  client: TunnelCipher
  server: TunnelCipher
  serverDeviceKey: Uint8Array
}

async function runHandshake(): Promise<Session> {
  const parts = await handshakeParts()
  const { cipher: server, devicePublicKey } = await finishServerHandshake(
    parts.serverHandshake,
    parts.auth,
    async (key) => equalBytes(key, parts.device.publicKey),
  )
  return { ...parts, server, serverDeviceKey: devicePublicKey }
}

describe("base64url encoding", () => {
  test("round trips lengths 0 through 70", () => {
    for (let length = 0; length <= 70; length++) {
      const bytes = randomBytes(length)
      const encoded = toBase64Url(bytes)
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/)
      expect(encoded).not.toContain("+")
      expect(encoded).not.toContain("/")
      expect(encoded).not.toContain("=")
      expect(equalBytes(fromBase64Url(encoded), bytes)).toBe(true)
    }
  })

  test("round trips 100 KiB", () => {
    const bytes = randomBytes(100 * 1024)
    const encoded = toBase64Url(bytes)
    expect(equalBytes(fromBase64Url(encoded), bytes)).toBe(true)
  })

  test("matches known encoding", () => {
    expect(toBase64Url(new Uint8Array([0xfb, 0xff]))).toBe("-_8")
    expect(equalBytes(fromBase64Url("-_8"), new Uint8Array([0xfb, 0xff]))).toBe(true)
    expect(toBase64Url(new Uint8Array(0))).toBe("")
    expect(fromBase64Url("").length).toBe(0)
  })

  test("rejects other alphabets, padding and impossible lengths", () => {
    for (const bad of ["a+b", "a/b", "ab==", "a=b", "a", "abcde", "a b", "!!", "abc="]) {
      expect(() => fromBase64Url(bad)).toThrow()
    }
  })
})

describe("keyFingerprint", () => {
  test("has the grouped hex format and is deterministic", async () => {
    const { publicKey } = await generateSigningKeyPair(false)
    const first = await keyFingerprint(publicKey)
    expect(first).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
    expect(await keyFingerprint(publicKey)).toBe(first)
  })

  test("differs between keys and matches the first 8 SHA-256 bytes", async () => {
    const firstKey = (await generateSigningKeyPair(false)).publicKey
    const secondKey = (await generateSigningKeyPair(false)).publicKey
    expect(await keyFingerprint(firstKey)).not.toBe(await keyFingerprint(secondKey))
    const digest = createHash("sha256").update(Buffer.from(firstKey)).digest("hex")
    const expected = [digest.slice(0, 4), digest.slice(4, 8), digest.slice(8, 12), digest.slice(12, 16)].join(" ")
    expect(await keyFingerprint(firstKey)).toBe(expected)
  })
})

describe("signing keys", () => {
  test("public keys are uncompressed P-256 points", async () => {
    const first = await generateSigningKeyPair(false)
    const second = await generateSigningKeyPair(false)
    expect(first.publicKey.length).toBe(65)
    expect(first.publicKey[0]).toBe(0x04)
    expect(second.publicKey.length).toBe(65)
    expect(second.publicKey[0]).toBe(0x04)
    expect(equalBytes(first.publicKey, second.publicKey)).toBe(false)
  })

  test("a non-extractable private key cannot be exported but can sign", async () => {
    const pair = await generateSigningKeyPair(false)
    expect(pair.privateKey.extractable).toBe(false)
    await expect(crypto.subtle.exportKey("jwk", pair.privateKey)).rejects.toThrow()
    await expect(exportSigningKey(pair.privateKey)).rejects.toThrow()

    const data = ascii("sign me")
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data))
    const verifyKey = await crypto.subtle.importKey("raw", copy(pair.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, signature, data)).toBe(true)
  })

  test("an extractable key round trips through exportSigningKey and importSigningKey", async () => {
    const original = await generateSigningKeyPair(true)
    const jwk = await exportSigningKey(original.privateKey)
    expect(jwk.kty).toBe("EC")
    expect(jwk.crv).toBe("P-256")
    expect(jwk.x).toBe(toBase64Url(original.publicKey.subarray(1, 33)))
    expect(jwk.y).toBe(toBase64Url(original.publicKey.subarray(33, 65)))
    expect(typeof jwk.d).toBe("string")

    const imported = await importSigningKey(jwk)
    expect(equalBytes(imported.publicKey, original.publicKey)).toBe(true)
    expect(imported.privateKey.extractable).toBe(false)

    const data = ascii("signed by both halves")
    const verifyKey = await crypto.subtle.importKey("raw", copy(original.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    for (const key of [original.privateKey, imported.privateKey]) {
      const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data))
      expect(signature.length).toBe(64)
      expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, signature, data)).toBe(true)
    }
  })

  test("importSigningKey rejects anything but a full P-256 private JWK", async () => {
    const original = await generateSigningKeyPair(true)
    const jwk = await exportSigningKey(original.privateKey)
    const { d: _d, ...withoutD } = jwk
    const junk: unknown[] = [
      null,
      undefined,
      {},
      "jwk",
      withoutD,
      { ...jwk, crv: "P-384" },
      { ...jwk, kty: "OKP" },
      { ...jwk, d: 123 },
      { ...jwk, x: "AA" },
      { ...jwk, x: "a+b" },
      { ...jwk, y: toBase64Url(new Uint8Array(31)) },
    ]
    for (const value of junk) {
      await expect(importSigningKey(value)).rejects.toThrow()
    }
  })
})

describe("pairing", () => {
  test("newPairingCode is 32 lowercase hex characters and unique across 1000 calls", () => {
    const codes = new Set<string>()
    for (let i = 0; i < 1000; i++) {
      const code = newPairingCode()
      expect(code).toMatch(/^[0-9a-f]{32}$/)
      codes.add(code)
    }
    expect(codes.size).toBe(1000)
  })

  test("pairingCodeHash matches an independent SHA-256 and is deterministic", async () => {
    const code = newPairingCode()
    const hash = await pairingCodeHash(code)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(await pairingCodeHash(code)).toBe(hash)
    const expected = createHash("sha256").update(`kiko-pair-v1/route:${code}`, "utf8").digest("hex")
    expect(hash).toBe(expected)
  })

  test("pairingTag matches an independent HMAC-SHA256 for both roles", async () => {
    const code = newPairingCode()
    const { publicKey } = await generateSigningKeyPair(false)
    for (const role of ["device", "server"] as const) {
      const tag = await pairingTag(code, role, publicKey)
      expect(tag).toMatch(/^[A-Za-z0-9_-]{43}$/)
      const expected = createHmac("sha256", Buffer.from(code, "utf8"))
        .update(`kiko-pair-v1/${role}`, "utf8")
        .update(Buffer.from(publicKey))
        .digest("base64url")
      expect(tag).toBe(expected)
      expect(await verifyPairingTag(code, role, publicKey, tag)).toBe(true)
    }
  })

  test("verifyPairingTag rejects wrong inputs and malformed tags without throwing", async () => {
    const code = newPairingCode()
    const deviceKey = (await generateSigningKeyPair(false)).publicKey
    const otherKey = (await generateSigningKeyPair(false)).publicKey
    const tag = await pairingTag(code, "device", deviceKey)

    expect(await verifyPairingTag(newPairingCode(), "device", deviceKey, tag)).toBe(false)
    expect(await verifyPairingTag(code, "server", deviceKey, tag)).toBe(false)
    expect(await verifyPairingTag(code, "device", otherKey, tag)).toBe(false)
    const changed = (tag.startsWith("A") ? "B" : "A") + tag.slice(1)
    expect(await verifyPairingTag(code, "device", deviceKey, changed)).toBe(false)
    expect(await verifyPairingTag(code, "device", deviceKey, "")).toBe(false)
    expect(await verifyPairingTag(code, "device", deviceKey, "!!")).toBe(false)
    expect(await verifyPairingTag(code, "device", deviceKey, `${tag}A`)).toBe(false)
    expect(await verifyPairingTag(code, "device", deviceKey, tag.slice(0, 42))).toBe(false)
    expect(await verifyPairingTag("", "device", deviceKey, tag)).toBe(false)
  })
})

describe("handshake", () => {
  test("message size constants match the wire format", () => {
    expect(CLIENT_HELLO_BYTES).toBe(99)
    expect(SERVER_HELLO_BYTES).toBe(163)
    expect(CLIENT_AUTH_BYTES).toBe(131)
  })

  test("happy path produces messages with the right lengths, types and versions", async () => {
    const { identity, device } = await newKeys()
    const clientHandshake = await startClientHandshake()
    expect(clientHandshake.hello.length).toBe(CLIENT_HELLO_BYTES)
    expect(clientHandshake.hello[0]).toBe(HandshakeType.clientHello)
    expect(clientHandshake.hello[1]).toBe(TUNNEL_VERSION)

    const serverHandshake = await answerClientHello(clientHandshake.hello, identity)
    expect(serverHandshake.hello.length).toBe(SERVER_HELLO_BYTES)
    expect(serverHandshake.hello[0]).toBe(HandshakeType.serverHello)
    expect(serverHandshake.hello[1]).toBe(TUNNEL_VERSION)

    const { auth, cipher: client } = await finishClientHandshake(clientHandshake, serverHandshake.hello, {
      device,
      serverPublicKey: identity.publicKey,
    })
    expect(auth.length).toBe(CLIENT_AUTH_BYTES)
    expect(auth[0]).toBe(HandshakeType.clientAuth)
    expect(auth[1]).toBe(TUNNEL_VERSION)
    expect(equalBytes(auth.subarray(2, 67), device.publicKey)).toBe(true)

    const { cipher: server, devicePublicKey } = await finishServerHandshake(serverHandshake, auth, async (key) =>
      equalBytes(key, device.publicKey),
    )
    expect(equalBytes(devicePublicKey, device.publicKey)).toBe(true)
    const sealed = await client.seal(RecordKind.meta, ascii('{"t":"ping"}'))
    const opened = await server.open(sealed)
    expect(opened.kind).toBe(RecordKind.meta)
    expect(new TextDecoder().decode(opened.payload)).toBe('{"t":"ping"}')
  })

  test("isAllowedDevice may be synchronous and is only consulted after the signature verifies", async () => {
    const parts = await handshakeParts()
    const syncAllowed = await finishServerHandshake(parts.serverHandshake, parts.auth, () => true)
    expect(syncAllowed.cipher).toBeDefined()
    expect(equalBytes(syncAllowed.devicePublicKey, parts.device.publicKey)).toBe(true)

    const syncDenied = await finishServerHandshake(parts.serverHandshake, parts.auth, () => false)
      .then(() => "resolved")
      .catch((error: unknown) => (error instanceof TunnelError ? error.code : "other"))
    expect(syncDenied).toBe("device_unauthorized")
  })

  test("rejects malformed ClientHello, ServerHello and ClientAuth", async () => {
    const parts = await handshakeParts()
    const credentials = { device: parts.device, serverPublicKey: parts.identity.publicKey }
    const appendZero = (message: Uint8Array) => concat(message, new Uint8Array([0]))

    const badHellos = [
      parts.clientHandshake.hello.slice(0, CLIENT_HELLO_BYTES - 1),
      appendZero(parts.clientHandshake.hello),
      replaceByte(parts.clientHandshake.hello, 0, HandshakeType.serverHello),
      replaceByte(parts.clientHandshake.hello, 1, TUNNEL_VERSION + 1),
    ]
    for (const bad of badHellos) {
      await expectCode(answerClientHello(bad, parts.identity), "bad_handshake")
    }

    const badServerHellos = [
      parts.serverHandshake.hello.slice(0, SERVER_HELLO_BYTES - 1),
      appendZero(parts.serverHandshake.hello),
      replaceByte(parts.serverHandshake.hello, 0, HandshakeType.clientHello),
      replaceByte(parts.serverHandshake.hello, 1, TUNNEL_VERSION + 1),
    ]
    for (const bad of badServerHellos) {
      await expectCode(finishClientHandshake(parts.clientHandshake, bad, credentials), "bad_handshake")
    }

    const badClientAuths = [
      parts.auth.slice(0, CLIENT_AUTH_BYTES - 1),
      appendZero(parts.auth),
      replaceByte(parts.auth, 0, HandshakeType.clientHello),
      replaceByte(parts.auth, 1, TUNNEL_VERSION + 1),
    ]
    for (const bad of badClientAuths) {
      await expectCode(finishServerHandshake(parts.serverHandshake, bad, () => true), "bad_handshake")
    }
  })

  test("rejects a ServerHello signed by another identity", async () => {
    const { identity, device } = await newKeys()
    const otherIdentity = await generateSigningKeyPair(true)
    const clientHandshake = await startClientHandshake()
    const impostorHello = await answerClientHello(clientHandshake.hello, otherIdentity)
    await expectCode(
      finishClientHandshake(clientHandshake, impostorHello.hello, { device, serverPublicKey: identity.publicKey }),
      "server_unverified",
    )
  })

  test("rejects a tampered ServerHello ephemeral key", async () => {
    const { identity, device, clientHandshake, serverHandshake } = await handshakeParts()
    const tampered = flipBit(serverHandshake.hello, 10)
    await expectCode(
      finishClientHandshake(clientHandshake, tampered, { device, serverPublicKey: identity.publicKey }),
      "server_unverified",
    )
  })

  test("rejects a properly signed ServerHello whose ephemeral key is not a P-256 point", async () => {
    const { identity, device, clientHandshake } = await handshakeParts()
    const unsigned = concat(
      new Uint8Array([HandshakeType.serverHello, TUNNEL_VERSION]),
      new Uint8Array(65),
      randomBytes(32),
    )
    const signedData = concat(ascii(SERVER_SIGNATURE_CONTEXT), clientHandshake.hello, unsigned)
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, identity.privateKey, signedData),
    )
    const serverHello = concat(unsigned, signature)
    await expectCode(
      finishClientHandshake(clientHandshake, serverHello, { device, serverPublicKey: identity.publicKey }),
      "bad_handshake",
    )
  })

  test("rejects a ClientAuth from a device the server does not allow", async () => {
    const parts = await handshakeParts()
    const otherDevice = (await generateSigningKeyPair(false)).publicKey
    await expectCode(
      finishServerHandshake(parts.serverHandshake, parts.auth, async (key) => equalBytes(key, otherDevice)),
      "device_unauthorized",
    )
    await expectCode(
      finishServerHandshake(parts.serverHandshake, parts.auth, (key) => equalBytes(key, otherDevice)),
      "device_unauthorized",
    )
  })

  test("rejects a ClientAuth signed over another session's transcript", async () => {
    const first = await handshakeParts()
    const second = await handshakeParts()
    await expectCode(finishServerHandshake(second.serverHandshake, first.auth, () => true), "bad_handshake")
  })

  test("rejects a ClientAuth with a tampered signature", async () => {
    const parts = await handshakeParts()
    const tampered = flipBit(parts.auth, CLIENT_AUTH_BYTES - 1)
    await expectCode(finishServerHandshake(parts.serverHandshake, tampered, () => true), "bad_handshake")
  })
})

describe("records", () => {
  test("exchange every kind in both directions, including empty and 1 MiB payloads", async () => {
    const { client, server } = await runHandshake()
    for (const kind of [RecordKind.control, RecordKind.data, RecordKind.meta] as const) {
      const payload = randomBytes(37)
      const fromClient = await server.open(await client.seal(kind, payload))
      expect(fromClient.kind).toBe(kind)
      expect(equalBytes(fromClient.payload, payload)).toBe(true)

      const fromServer = await client.open(await server.seal(kind, payload))
      expect(fromServer.kind).toBe(kind)
      expect(equalBytes(fromServer.payload, payload)).toBe(true)
    }

    for (const [sealer, opener] of [[client, server], [server, client]] as const) {
      const empty = await opener.open(await sealer.seal(RecordKind.data, new Uint8Array(0)))
      expect(empty.kind).toBe(RecordKind.data)
      expect(empty.payload.length).toBe(0)

      const large = randomBytes(1024 * 1024)
      const opened = await opener.open(await sealer.seal(RecordKind.data, large))
      expect(opened.kind).toBe(RecordKind.data)
      expect(equalBytes(opened.payload, large)).toBe(true)
    }
  })

  test("opening many records in a row keeps counters in step", async () => {
    const { client, server } = await runHandshake()
    for (let i = 0; i < 100; i++) {
      const payload = ascii(`record ${i}`)
      const opened = await server.open(await client.seal(RecordKind.control, payload))
      expect(new TextDecoder().decode(opened.payload)).toBe(`record ${i}`)
      const reply = ascii(`reply ${i}`)
      const answered = await client.open(await server.seal(RecordKind.data, reply))
      expect(new TextDecoder().decode(answered.payload)).toBe(`reply ${i}`)
    }
  })

  test("concurrent seals resolve in call order and open in that order", async () => {
    const { client, server } = await runHandshake()
    const payloads = Array.from({ length: 50 }, (_, index) => ascii(`concurrent ${index}`))
    const resolvedOrder: number[] = []
    const sealed = await Promise.all(
      payloads.map((payload, index) =>
        client.seal(RecordKind.data, payload).then((record) => {
          resolvedOrder.push(index)
          return record
        }),
      ),
    )
    expect(resolvedOrder).toEqual(payloads.map((_, index) => index))
    for (let i = 0; i < payloads.length; i++) {
      const opened = await server.open(sealed[i]!)
      expect(opened.kind).toBe(RecordKind.data)
      expect(equalBytes(opened.payload, payloads[i]!)).toBe(true)
    }
  })

  test("replaying a record fails to open", async () => {
    const { client, server } = await runHandshake()
    const record = await client.seal(RecordKind.data, ascii("once"))
    expect((await server.open(record)).payload.length).toBe(4)
    await expectCode(server.open(record), "bad_record")
  })

  test("dropping a record fails to open the next one", async () => {
    const { client, server } = await runHandshake()
    const first = await client.seal(RecordKind.data, ascii("first"))
    await client.seal(RecordKind.data, ascii("second"))
    const third = await client.seal(RecordKind.data, ascii("third"))
    expect(equalBytes((await server.open(first)).payload, ascii("first"))).toBe(true)
    await expectCode(server.open(third), "bad_record")
  })

  test("reordering two records fails", async () => {
    const { client, server } = await runHandshake()
    const first = await client.seal(RecordKind.data, ascii("first"))
    const second = await client.seal(RecordKind.data, ascii("second"))
    await expectCode(server.open(second), "bad_record")
    await expectCode(server.open(first), "bad_record")
  })

  test("flipping a bit, truncating, or sending a wrong-size record fails", async () => {
    for (const corrupt of [
      (record: Uint8Array) => flipBit(record, record.length - 1),
      (record: Uint8Array) => flipBit(record, record.length - 20),
      (record: Uint8Array) => record.slice(0, record.length - 1),
      () => new Uint8Array(0),
      () => new Uint8Array(17),
      () => new Uint8Array(MAX_RECORD_BYTES + 1),
    ]) {
      const { client, server } = await runHandshake()
      const record = await client.seal(RecordKind.data, ascii("payload"))
      await expectCode(server.open(corrupt(record)), "bad_record")
    }
  })

  test("after one failed open every later call fails too", async () => {
    const { client, server } = await runHandshake()
    const first = await client.seal(RecordKind.data, ascii("first"))
    const second = await client.seal(RecordKind.data, ascii("second"))
    await expectCode(server.open(flipBit(first, first.length - 1)), "bad_record")
    await expectCode(server.open(second), "bad_record")
  })

  test("a record sealed by the client cannot be opened by the client's own cipher", async () => {
    const { client } = await runHandshake()
    const record = await client.seal(RecordKind.data, ascii("for the server"))
    await expectCode(client.open(record), "bad_record")
  })
})
