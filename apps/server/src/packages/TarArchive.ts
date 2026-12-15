import { PACKAGE_LIMITS } from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Stream from "effect/Stream";
import { isZipLimitError, unzipStreamFiltered } from "../files/zip.js";
import { PackageInvalid } from "./errors.js";

const DEFAULT_RATIO_CHECK_MIN_BYTES = 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

const utf8Decoder = new TextDecoder();

export interface UnpackArchiveOptions {
  readonly maxCompressedBytes?: number;
  readonly maxUnpackedBytes?: number;
  readonly maxEntryBytes?: number;
  readonly maxEntries?: number;
  readonly maxCompressionRatio?: number;
  readonly ratioCheckMinBytes?: number;
  readonly stripTopFolder?: boolean;
}

export function isGzipArchive(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function isZipArchive(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

const archiveError = (code: string, message: string): PackageInvalid =>
  new PackageInvalid({ code, stage: "archive", message });

const toArrayBufferView = (chunk: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (chunk.buffer instanceof ArrayBuffer) {
    return chunk as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy;
};

function* sliceChunks(bytes: Uint8Array, chunkSize: number): Generator<Uint8Array<ArrayBuffer>> {
  const view = toArrayBufferView(bytes);
  for (let offset = 0; offset < view.byteLength; offset += chunkSize) {
    yield view.subarray(offset, Math.min(offset + chunkSize, view.byteLength));
  }
}

/**
 * Validates and normalizes an archive entry path.
 * Returns `null` for harmless directory entries or macOS metadata (`__MACOSX`, `.DS_Store`),
 * and fails with `PackageInvalid` on NUL bytes, absolute paths, drive prefixes, or `..` traversal.
 */
export const normalizeArchiveEntryPath = Effect.fnUntraced(function* (
  rawPath: string,
  isDirectory = false,
): Effect.fn.Return<string | null, PackageInvalid> {
  if (rawPath.includes("\u0000")) {
    return yield* archiveError("archive_invalid_path", `Archive entry path contains NUL byte: "${rawPath}".`);
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || WINDOWS_DRIVE_RE.test(rawPath)) {
    return yield* archiveError("archive_path_traversal", `Absolute archive entry path rejected: "${rawPath}".`);
  }

  let normalized = rawPath.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  const trailingSlash = normalized.endsWith("/");
  const trimmed = trailingSlash ? normalized.replace(/\/+$/, "") : normalized;

  if (!trimmed || trimmed === ".") {
    return null;
  }

  const parts = trimmed.split("/");
  for (const part of parts) {
    if (part === "..") {
      return yield* archiveError("archive_path_traversal", `Path traversal rejected in archive entry: "${rawPath}".`);
    }
    if (part === "" || part === ".") {
      return yield* archiveError("archive_invalid_path", `Malformed path segment in archive entry: "${rawPath}".`);
    }
  }

  if (isDirectory || trailingSlash) {
    return null;
  }
  if (parts[0] === "__MACOSX" || parts.at(-1) === ".DS_Store") {
    return null;
  }

  return parts.join("/");
});

/** Strips a single common top-level directory (e.g. npm's `package/` or GitHub's `repo-sha/`). */
export function stripCommonArchiveFolder(
  entries: Readonly<Record<string, Uint8Array<ArrayBuffer>>>,
): Record<string, Uint8Array<ArrayBuffer>> {
  const keys = Object.keys(entries);
  const out: Record<string, Uint8Array<ArrayBuffer>> = Object.create(null);
  if (keys.length === 0) return out;

  const firstSegments = new Set(keys.map((k) => k.split("/")[0]));
  const allNested = keys.every((k) => k.includes("/"));
  if (allNested && firstSegments.size === 1) {
    const prefix = `${[...firstSegments][0]!}/`;
    for (const [key, value] of Object.entries(entries)) {
      out[key.slice(prefix.length)] = value;
    }
    return out;
  }

  for (const [key, value] of Object.entries(entries)) {
    out[key] = value;
  }
  return out;
}

function decompressGzipStream<E>(
  input: Stream.Stream<Uint8Array, E>,
): Stream.Stream<Uint8Array, E | PackageInvalid> {
  return Stream.unwrap(
    Effect.sync(() => {
      const decompressor = new DecompressionStream("gzip");
      const writer = decompressor.writable.getWriter();
      const feed = Stream.runForEach(input, (chunk) =>
        Effect.tryPromise({
          try: () => writer.write(toArrayBufferView(chunk)),
          catch: (cause) =>
            archiveError(
              "archive_gzip_error",
              `Failed to stream gzip archive: ${cause instanceof Error ? cause.message : String(cause)}`,
            ),
        }),
      ).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => writer.close(),
            catch: (cause) =>
              archiveError(
                "archive_gzip_error",
                `Failed to finalize gzip archive: ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
          }),
        ),
        Effect.onError(() =>
          Effect.sync(() => {
            writer.abort().catch(() => {});
          }),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            writer.abort().catch(() => {});
          }),
        ),
      );

      const output = Stream.fromReadableStream({
        evaluate: () => decompressor.readable,
        onError: (cause) =>
          archiveError(
            "archive_gzip_error",
            `Invalid gzip archive: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
      });

      return Stream.merge(output, Stream.fromEffectDrain(feed));
    }),
  );
}

/**
 * Streams a `.tar` or `.tar.gz`/`.tgz` byte stream through `effect/encoding/Tar`,
 * enforcing compressed size, per-entry size, total unpacked size, entry count,
 * compression ratio, path traversal, and symlink/hardlink rejection incrementally per chunk.
 */
export function unpackTarStream<E = never>(
  input: Stream.Stream<Uint8Array, E>,
  opts?: UnpackArchiveOptions & {
    readonly gzipped?: boolean;
    readonly knownCompressedBytes?: number;
  },
): Effect.Effect<Record<string, Uint8Array<ArrayBuffer>>, E | PackageInvalid> {
  return Effect.suspend(() => {
    const maxCompressedBytes = opts?.maxCompressedBytes ?? PACKAGE_LIMITS.maxArchiveCompressedBytes;
    const maxUnpackedBytes = opts?.maxUnpackedBytes ?? PACKAGE_LIMITS.maxArchiveUnpackedBytes;
    const maxEntryBytes = opts?.maxEntryBytes ?? PACKAGE_LIMITS.maxEntryBytes;
    const maxEntries = Math.max(1, Math.floor(opts?.maxEntries ?? PACKAGE_LIMITS.maxArchiveEntries));
    const maxRatio = opts?.maxCompressionRatio ?? PACKAGE_LIMITS.maxCompressionRatio;
    const ratioMinBytes = opts?.ratioCheckMinBytes ?? DEFAULT_RATIO_CHECK_MIN_BYTES;
    const stripTopFolder = opts?.stripTopFolder ?? true;
    const gzipped = opts?.gzipped ?? false;

    let seenCompressedBytes = Math.max(0, opts?.knownCompressedBytes ?? 0);
    let rawDecompressedBytes = 0;
    let unpackedTotal = 0;
    let entryCount = 0;
    const entries: Record<string, Uint8Array<ArrayBuffer>> = Object.create(null);

    const maxRawTarStreamBytes =
      maxUnpackedBytes + Math.min(maxEntries * 1536, 2 * 1024 * 1024) + 16_384;

    const checkCompressionRatio = (expandedBytes: number): PackageInvalid | null => {
      if (!gzipped) return null;
      const base = Math.max(1, seenCompressedBytes);
      if (expandedBytes > ratioMinBytes && expandedBytes / base > maxRatio) {
        return archiveError(
          "archive_compression_ratio_exceeded",
          `Archive compression ratio exceeds limit (${maxRatio}x).`,
        );
      }
      return null;
    };

    const checkEntryLimits = (
      entryPath: string,
      entryBytes: number,
      totalUnpacked: number,
    ): PackageInvalid | null => {
      if (entryBytes > maxEntryBytes) {
        return archiveError(
          "archive_entry_too_large",
          `Archive entry "${entryPath}" exceeds max size (${maxEntryBytes} bytes).`,
        );
      }
      if (totalUnpacked > maxUnpackedBytes) {
        return archiveError(
          "archive_unpacked_too_large",
          `Unpacked archive exceeds max size (${maxUnpackedBytes} bytes).`,
        );
      }
      return checkCompressionRatio(totalUnpacked);
    };

    if (seenCompressedBytes > maxCompressedBytes) {
      return Effect.fail(
        archiveError(
          "archive_compressed_too_large",
          `Archive exceeds compressed size limit (${maxCompressedBytes} bytes).`,
        ),
      );
    }

    const meteredInput: Stream.Stream<Uint8Array, E | PackageInvalid> = input.pipe(
      Stream.mapEffect((chunk) => {
        if (opts?.knownCompressedBytes === undefined) {
          seenCompressedBytes += chunk.byteLength;
        }
        if (seenCompressedBytes > maxCompressedBytes) {
          return Effect.fail(
            archiveError(
              "archive_compressed_too_large",
              `Archive exceeds compressed size limit (${maxCompressedBytes} bytes).`,
            ),
          );
        }
        return Effect.succeed(chunk);
      }),
    );

    const tarByteStream: Stream.Stream<Uint8Array, E | PackageInvalid> = gzipped
      ? decompressGzipStream(meteredInput).pipe(
          Stream.mapEffect((chunk) => {
            rawDecompressedBytes += chunk.byteLength;
            if (rawDecompressedBytes > maxRawTarStreamBytes) {
              return Effect.fail(
                archiveError(
                  "archive_unpacked_too_large",
                  `Decompressed tar stream exceeds max size (${maxUnpackedBytes} bytes).`,
                ),
              );
            }
            const ratioErr = checkCompressionRatio(rawDecompressedBytes);
            if (ratioErr) return Effect.fail(ratioErr);
            return Effect.succeed(chunk);
          }),
        )
      : meteredInput;

    const program = tarByteStream.pipe(
      Stream.pipeThroughChannel(Tar.decode()),
      Stream.runForEach((entry) =>
        Effect.gen(function* () {
          entryCount += 1;
          if (entryCount > maxEntries) {
            return yield* archiveError(
              "archive_too_many_entries",
              `Archive exceeds max entry count (${maxEntries}).`,
            );
          }

          if (entry.header.type === "Symlink" || entry.header.type === "Hardlink") {
            return yield* archiveError(
              "archive_symlink_rejected",
              `Archive link entry rejected (${entry.header.type}): "${entry.header.path}".`,
            );
          }
          if (entry.header.type !== "File" && entry.header.type !== "Directory") {
            return yield* archiveError(
              "archive_unsupported_entry_type",
              `Unsupported tar entry type "${entry.header.type}" for "${entry.header.path}".`,
            );
          }

          const normalized = yield* normalizeArchiveEntryPath(
            entry.header.path,
            entry.header.type === "Directory",
          );

          if (normalized === null) {
            yield* entry.body.pipe(
              Stream.runForEach((chunk) => {
                unpackedTotal += chunk.byteLength;
                if (unpackedTotal > maxUnpackedBytes) {
                  return Effect.fail(
                    archiveError(
                      "archive_unpacked_too_large",
                      `Unpacked archive exceeds max size (${maxUnpackedBytes} bytes).`,
                    ),
                  );
                }
                const ratioErr = checkCompressionRatio(unpackedTotal);
                return ratioErr ? Effect.fail(ratioErr) : Effect.void;
              }),
            );
            return;
          }

          const preErr = checkEntryLimits(
            normalized,
            entry.header.size,
            unpackedTotal + entry.header.size,
          );
          if (preErr) return yield* preErr;

          const chunks: Uint8Array[] = [];
          let entrySize = 0;
          yield* entry.body.pipe(
            Stream.runForEach((chunk) => {
              entrySize += chunk.byteLength;
              unpackedTotal += chunk.byteLength;
              const err = checkEntryLimits(normalized, entrySize, unpackedTotal);
              if (err) return Effect.fail(err);
              chunks.push(chunk);
              return Effect.void;
            }),
          );

          entries[normalized] = Bytes.concat(chunks);
        }),
      ),
      Effect.catchIf(Tar.isTarError, (err) =>
        Effect.fail(archiveError("archive_corrupt_tar", `Invalid tar archive (${err.kind}): ${err.message}`)),
      ),
      Effect.map(() => (stripTopFolder ? stripCommonArchiveFolder(entries) : entries)),
    );

    return program;
  });
}

/** Unpacks a `.tar` or `.tar.gz`/`.tgz` byte buffer with automatic gzip magic detection. */
export const unpackTarArchive = Effect.fn("TarArchive.unpackTar")(function* (
  bytes: Uint8Array,
  opts?: UnpackArchiveOptions,
): Effect.fn.Return<Record<string, Uint8Array<ArrayBuffer>>, PackageInvalid> {
  if (bytes.byteLength === 0) {
    return yield* archiveError("archive_empty", "Package archive is empty.");
  }
  const maxCompressedBytes = opts?.maxCompressedBytes ?? PACKAGE_LIMITS.maxArchiveCompressedBytes;
  if (bytes.byteLength > maxCompressedBytes) {
    return yield* archiveError(
      "archive_compressed_too_large",
      `Archive size ${bytes.byteLength} bytes exceeds limit (${maxCompressedBytes} bytes).`,
    );
  }
  return yield* unpackTarStream(Stream.fromIterable(sliceChunks(bytes, STREAM_CHUNK_BYTES)), {
    ...opts,
    gzipped: isGzipArchive(bytes),
    knownCompressedBytes: bytes.byteLength,
  });
});

/**
 * Unified package archive unpacker supporting `.zip` (magic `PK\x03\x04`),
 * `.tgz`/`.tar.gz` (magic `0x1f 0x8b`), and raw `.tar` archives with bomb guards,
 * path-traversal rejection, symlink rejection, and common top-level folder stripping.
 */
export const unpackPackageArchive = Effect.fn("TarArchive.unpackPackage")(function* (
  bytes: Uint8Array,
  opts?: UnpackArchiveOptions,
): Effect.fn.Return<Record<string, Uint8Array<ArrayBuffer>>, PackageInvalid> {
  if (bytes.byteLength === 0) {
    return yield* archiveError("archive_empty", "Package archive is empty.");
  }
  const maxCompressedBytes = opts?.maxCompressedBytes ?? PACKAGE_LIMITS.maxArchiveCompressedBytes;
  if (bytes.byteLength > maxCompressedBytes) {
    return yield* archiveError(
      "archive_compressed_too_large",
      `Archive size ${bytes.byteLength} bytes exceeds limit (${maxCompressedBytes} bytes).`,
    );
  }

  if (isZipArchive(bytes)) {
    const maxUnpackedBytes = opts?.maxUnpackedBytes ?? PACKAGE_LIMITS.maxArchiveUnpackedBytes;
    const maxEntryBytes = opts?.maxEntryBytes ?? PACKAGE_LIMITS.maxEntryBytes;
    const maxEntries = opts?.maxEntries ?? PACKAGE_LIMITS.maxArchiveEntries;
    const maxCompressionRatio = opts?.maxCompressionRatio ?? PACKAGE_LIMITS.maxCompressionRatio;
    const ratioCheckMinBytes = opts?.ratioCheckMinBytes ?? DEFAULT_RATIO_CHECK_MIN_BYTES;
    const stripTopFolder = opts?.stripTopFolder ?? true;

    const rawEntries = yield* unzipStreamFiltered(
      Stream.fromIterable(sliceChunks(bytes, STREAM_CHUNK_BYTES)),
      {
        maxTotalBytes: maxUnpackedBytes,
        maxEntryBytes,
        maxEntries,
        maxCompressionRatio,
        ratioCheckMinBytes,
        maxCompressedBytes,
        maxArchiveBytes: maxUnpackedBytes,
      },
      bytes.byteLength,
    ).pipe(
      Effect.mapError((err) => {
        if (isZipLimitError(err)) {
          const code =
            err.code === "entry_too_large"
              ? "archive_entry_too_large"
              : err.code === "too_many_entries"
                ? "archive_too_many_entries"
                : err.code === "compression_ratio_exceeded"
                  ? "archive_compression_ratio_exceeded"
                  : "archive_unpacked_too_large";
          return archiveError(code, err.message);
        }
        return archiveError("archive_corrupt_zip", `Invalid zip archive (${err.kind}): ${err.message}`);
      }),
    );

    const normalized: Record<string, Uint8Array<ArrayBuffer>> = Object.create(null);
    for (const [rawPath, content] of Object.entries(rawEntries)) {
      const safePath = yield* normalizeArchiveEntryPath(rawPath, rawPath.endsWith("/"));
      if (safePath !== null) {
        normalized[safePath] = content;
      }
    }
    return stripTopFolder ? stripCommonArchiveFolder(normalized) : normalized;
  }

  return yield* unpackTarArchive(bytes, opts);
});

/** Decodes unpacked archive byte entries into UTF-8 text files, omitting binary entries containing NUL bytes. */
export function decodeArchiveTextFiles(
  entries: Readonly<Record<string, Uint8Array>>,
): Record<string, string> {
  const files: Record<string, string> = Object.create(null);
  for (const [path, data] of Object.entries(entries)) {
    const text = utf8Decoder.decode(data);
    if (text.includes("\u0000")) continue;
    files[path] = text;
  }
  return files;
}
