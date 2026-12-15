import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/** The browser refused Web Storage: disabled (SecurityError) or full (QuotaExceededError). Anything else is a bug. */
export const isStorageRefused = (error: unknown): boolean => error instanceof DOMException

const storageArea = (area: "local" | "session"): Storage | undefined => {
  if (typeof window === "undefined") return undefined
  try {
    return area === "local" ? window.localStorage : window.sessionStorage
  } catch (error) {
    if (isStorageRefused(error)) return undefined
    throw error
  }
}

/** Runs one Web Storage call; a refusal by the browser is `undefined` (the value just is not kept). */
export const withStorage = <A>(area: "local" | "session", use: (storage: Storage) => A): A | undefined => {
  const storage = storageArea(area)
  if (!storage) return undefined
  try {
    return use(storage)
  } catch (error) {
    if (isStorageRefused(error)) return undefined
    throw error
  }
}

/**
 * One JSON value kept in Web Storage under `key`, decoded with `schema`. A missing, corrupt or foreign value reads as
 * `fallback` (drop it and continue), and a write the browser refuses is dropped.
 */
export const storedJson = <
  S extends Schema.Constraint & { readonly DecodingServices: never; readonly EncodingServices: never },
  const F = S["Type"],
>(
  key: string,
  schema: S,
  fallback: F,
  area: "local" | "session" = "local",
) => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema))
  const encode = Schema.encodeUnknownOption(Schema.fromJsonString(schema))
  return {
    read: (): S["Type"] | F => {
      const raw = withStorage(area, (storage) => storage.getItem(key))
      return typeof raw === "string" ? Option.getOrElse(decode(raw), (): S["Type"] | F => fallback) : fallback
    },
    write: (value: S["Type"]): void => {
      const raw = encode(value)
      if (Option.isSome(raw)) withStorage(area, (storage) => storage.setItem(key, raw.value))
    },
    remove: (): void => {
      withStorage(area, (storage) => storage.removeItem(key))
    },
  }
}
