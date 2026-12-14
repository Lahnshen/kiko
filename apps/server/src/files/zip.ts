import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Zip from "effect/encoding/Zip";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const DEFAULT_RATIO_CHECK_MIN_BYTES = 1024 * 1024;
const MIN_ARCHIVE_DECOMPRESSED_CEILING = 64 * 1024 * 1024;
const DEFAULT_MAX_ZIP_ENTRIES = 2000;

export class ZipLimitError extends Schema.TaggedError<
  ZipLimitError,
  { readonly brand: unique symbol }
>()("ZipLimitError", {
  code: Schema.Literals(["entry_too_large", "total_too_large", "compression_ratio_exceeded", "too_many_entries"]),
  detail: Schema.String,
  entryName: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const isZipLimitError = Schema.is(ZipLimitError);

export interface UnzipFilteredOptions {
  readonly acceptName?: (name: string) => boolean;
  readonly onEntry?: (name: string) => void;
  readonly maxEntryBytes?: number;
  readonly maxTotalBytes: number;
  readonly maxCompressionRatio?: number;
  readonly ratioCheckMinBytes?: number;
  readonly maxEntries?: number;
  readonly maxArchiveBytes?: number;
  readonly maxCompressedBytes?: number;
}

/** Encodes archive paths to string or byte contents as a deflated ZIP. The entries are built here, so a failure is a defect. */
export function zipEntries(
  entries: Readonly<Record<string, string | Uint8Array>>,
  opts?: { readonly method?: Zip.Method },
): Effect.Effect<Uint8Array<ArrayBuffer>> {
  const items = Object.entries(entries).map(([path, content]) =>
    Zip.file(path, content, opts?.method ? { method: opts.method } : undefined),
  );
  return Stream.fromIterable(items).pipe(
    Stream.pipeThroughChannel(Zip.encode()),
    Stream.runCollect,
    Effect.map((chunks) => Bytes.concat(chunks)),
    Effect.orDie,
  );
}

/**
 * Streams and decompresses selected ZIP entries from any byte stream while enforcing per-entry
 * limits, total uncompressed byte caps, and compression-ratio zip-bomb guards incrementally
 * per chunk across both accepted AND skipped entries.
 */
export function unzipStreamFiltered<E = never>(
  input: Stream.Stream<Uint8Array, E>,
  opts: UnzipFilteredOptions,
  knownCompressedBytes?: number,
): Effect.Effect<Record<string, Uint8Array<ArrayBuffer>>, E | ZipLimitError | Zip.ZipError> {
  return Effect.suspend(() => {
    const acceptName = opts.acceptName ?? (() => true);
    const onEntry = opts.onEntry;
    const maxEntryBytes = opts.maxEntryBytes;
    const maxTotalBytes = opts.maxTotalBytes;
    const maxArchiveBytes =
      opts.maxArchiveBytes ?? Math.max(maxTotalBytes * 4, MIN_ARCHIVE_DECOMPRESSED_CEILING);
    const maxCompressedBytes = opts.maxCompressedBytes;
    const maxRatio = opts.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;
    const ratioMinBytes = opts.ratioCheckMinBytes ?? DEFAULT_RATIO_CHECK_MIN_BYTES;
    const maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES));
    let seenCompressedBytes = Math.max(0, knownCompressedBytes ?? 0);

    const entries: Record<string, Uint8Array<ArrayBuffer>> = Object.create(null);
    let acceptedTotal = 0;
    let archiveTotal = 0;
    let entryCount = 0;

    const checkArchiveLimits = (totalDecompressed: number): ZipLimitError | null => {
      if (totalDecompressed > maxArchiveBytes) {
        return new ZipLimitError({
          code: "total_too_large",
          detail: "zip_total_size_exceeded",
        });
      }
      const compressedBase = Math.max(1, seenCompressedBytes);
      if (totalDecompressed > ratioMinBytes && totalDecompressed / compressedBase > maxRatio) {
        return new ZipLimitError({
          code: "compression_ratio_exceeded",
          detail: "zip_compression_ratio_exceeded",
        });
      }
      return null;
    };

    const checkAcceptedLimits = (
      name: string,
      entryBytes: number,
      totalAccepted: number,
      totalArchive: number,
    ): ZipLimitError | null => {
      if (maxEntryBytes !== undefined && entryBytes > maxEntryBytes) {
        return new ZipLimitError({
          code: "entry_too_large",
          detail: `zip_entry_too_large:${name}`,
          entryName: name,
        });
      }
      if (totalAccepted > maxTotalBytes) {
        return new ZipLimitError({
          code: "total_too_large",
          detail: "zip_total_size_exceeded",
        });
      }
      return checkArchiveLimits(totalArchive);
    };

    const meteredInput =
      knownCompressedBytes !== undefined && maxCompressedBytes === undefined
        ? input
        : input.pipe(
            Stream.mapEffect((chunk) => {
              if (knownCompressedBytes === undefined) {
                seenCompressedBytes += chunk.byteLength;
              }
              if (maxCompressedBytes !== undefined && seenCompressedBytes > maxCompressedBytes) {
                return Effect.fail(
                  new ZipLimitError({
                    code: "total_too_large",
                    detail: "zip_compressed_size_exceeded",
                  }),
                );
              }
              return Effect.succeed(chunk);
            }),
          );

    const program = meteredInput.pipe(
      Stream.pipeThroughChannel(Zip.decode()),
      Stream.runForEach((entry) =>
        Effect.gen(function* () {
          entryCount += 1;
          if (entryCount > maxEntries) {
            return yield* new ZipLimitError({
              code: "too_many_entries",
              detail: `zip_too_many_entries_exceeds_${maxEntries}`,
            });
          }
          const name = entry.header.path;
          onEntry?.(name);
          const accepted = acceptName(name);

          if (entry.header.size !== undefined) {
            const preErr = accepted
              ? checkAcceptedLimits(
                  name,
                  entry.header.size,
                  acceptedTotal + entry.header.size,
                  archiveTotal + entry.header.size,
                )
              : checkArchiveLimits(archiveTotal + entry.header.size);
            if (preErr) return yield* preErr;
          }

          if (!accepted) {
            // Drain skipped entries with ratio/size enforcement so unselected deflated zip bombs
            // cannot expand unchecked inside Zip.decode()'s advance() loop.
            yield* entry.body.pipe(
              Stream.runForEach((chunk) =>
                Effect.gen(function* () {
                  archiveTotal += chunk.byteLength;
                  const err = checkArchiveLimits(archiveTotal);
                  if (err) return yield* err;
                }),
              ),
            );
            return;
          }

          const chunks: Uint8Array[] = [];
          let entrySize = 0;
          yield* entry.body.pipe(
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                entrySize += chunk.byteLength;
                acceptedTotal += chunk.byteLength;
                archiveTotal += chunk.byteLength;
                const err = checkAcceptedLimits(name, entrySize, acceptedTotal, archiveTotal);
                if (err) return yield* err;
                chunks.push(chunk);
              }),
            ),
          );
          entries[name] = Bytes.concat(chunks);
        }),
      ),
    );

    return Effect.as(program, entries);
  });
}

/**
 * Streams and decompresses selected ZIP entries while enforcing per-entry limits,
 * total uncompressed byte caps, and compression-ratio zip-bomb guards incrementally
 * per chunk across both accepted AND skipped entries (aborting before oversized or
 * high-ratio deflated entries can exhaust Worker CPU/memory).
 */
export function unzipFiltered(
  bytes: Uint8Array,
  opts: UnzipFilteredOptions,
): Effect.Effect<Record<string, Uint8Array<ArrayBuffer>>, ZipLimitError | Zip.ZipError> {
  return unzipStreamFiltered(Stream.make(bytes), opts, bytes.byteLength);
}
