import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/**
 * The backend Worker the control plane deploys into a user's account, packed as one asset
 * (`_bundles/kiko-server.bundle`): a Worker may make only 50 subrequests per request on Cloudflare's free plan, and
 * each read from its own assets is one, so a package of one file per module (72 of them) could never be read whole.
 * Layout: a 4-byte little-endian header length, the JSON header, then every module's bytes at the offsets it names.
 */
export const SERVER_BUNDLE_FILE = "kiko-server.bundle"

const Span = Schema.Struct({ offset: Schema.Int, length: Schema.Int })
const ServerBundleHeader = Schema.Struct({
  compatibilityDate: Schema.String,
  compatibilityFlags: Schema.Array(Schema.String),
  main: Span,
  modules: Schema.Array(Schema.Struct({ name: Schema.String, contentType: Schema.String, offset: Schema.Int, length: Schema.Int })),
})
const decodeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(ServerBundleHeader))
const encodeHeader = Schema.encodeSync(Schema.fromJsonString(ServerBundleHeader))

export interface PackedModule {
  readonly name: string
  readonly contentType: string
  readonly bytes: Uint8Array
}

export interface ServerBundle {
  readonly compatibilityDate: string
  readonly compatibilityFlags: ReadonlyArray<string>
  readonly main: Uint8Array
  readonly modules: ReadonlyArray<PackedModule>
}

export const packServerBundle = (bundle: ServerBundle): Uint8Array => {
  let offset = bundle.main.length
  const modules = bundle.modules.map(({ name, contentType, bytes }) => {
    const span = { name, contentType, offset, length: bytes.length }
    offset += bytes.length
    return span
  })
  const header = new TextEncoder().encode(
    encodeHeader({
      compatibilityDate: bundle.compatibilityDate,
      compatibilityFlags: bundle.compatibilityFlags,
      main: { offset: 0, length: bundle.main.length },
      modules,
    }),
  )
  const out = new Uint8Array(4 + header.length + offset)
  new DataView(out.buffer).setUint32(0, header.length, true)
  out.set(header, 4)
  const body = 4 + header.length
  out.set(bundle.main, body)
  bundle.modules.forEach((module, index) => out.set(module.bytes, body + modules[index]!.offset))
  return out
}

/** The bundle a packed file holds; none when it is not one, or a span runs past its end. */
export const unpackServerBundle = (bytes: Uint8Array): Option.Option<ServerBundle> => {
  if (bytes.length < 4) return Option.none()
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
  const body = 4 + headerLength
  if (body > bytes.length) return Option.none()
  return Option.flatMap(decodeHeader(new TextDecoder().decode(bytes.subarray(4, body))), (header) => {
    const fits = (span: typeof Span.Type) => span.offset >= 0 && span.length >= 0 && body + span.offset + span.length <= bytes.length
    if (!fits(header.main) || !header.modules.every(fits)) return Option.none()
    const slice = (span: typeof Span.Type) => bytes.subarray(body + span.offset, body + span.offset + span.length)
    return Option.some({
      compatibilityDate: header.compatibilityDate,
      compatibilityFlags: header.compatibilityFlags,
      main: slice(header.main),
      modules: header.modules.map((module) => ({ name: module.name, contentType: module.contentType, bytes: slice(module) })),
    })
  })
}
