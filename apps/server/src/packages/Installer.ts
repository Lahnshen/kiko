import {
  diffPermissions,
  isApiVersionCompatible,
  PACKAGE_LIMITS,
  TOCK_PACKAGE_API_VERSION,
  type PackagePermissions,
  type PackageSource,
  type PackageUpdateCandidate,
} from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as SemVer from "effect/SemVer";
import * as Stream from "effect/Stream";
import { constantTimeEqual } from "../lib/crypto.js";
import { PackageFetchError, PackageInvalid, PackageNotFound } from "./errors.js";
import {
  decodeGitHubRelease,
  decodeMarketplaceEntryText,
  decodeMarketplaceIndex,
  decodeMarketplaceIndexText,
  decodeNpmMeta,
  DEFAULT_MARKETPLACE_INDEX_URL,
  DEFAULT_NPM_REGISTRY_URL,
  HEX_SHA1_RE,
  HEX_SHA256_RE,
  isSemVerGreater,
  MarketplaceIndex,
  MarketplacePackageEntry,
  METADATA_CACHE_CAPACITY,
  METADATA_CACHE_TTL,
  parsePackageSourceRef,
  parseSriToken,
  parseTagToSemVer,
  REQUEST_TIMEOUT,
  selectGitHubReleaseDownload,
  selectMarketplaceEntry,
  selectNpmVersion,
  toFetchError,
  type CheckUpdateInput,
  type GitHubRelease,
  type PackageInstallError,
  type ParsedPackageSourceRef,
  type PreparedPackage,
  type PrepareFromBytesInput,
  type PrepareFromRefOptions,
} from "./installer-sources.js";
import { decodeArchiveTextFiles, unpackPackageArchive } from "./TarArchive.js";
import { PackageValidator } from "./Validator.js";

export {
  DEFAULT_MARKETPLACE_INDEX_URL,
  DEFAULT_NPM_REGISTRY_URL,
  MarketplaceIndex,
  MarketplacePackageEntry,
  parsePackageSourceRef,
  type CheckUpdateInput,
  type PackageInstallError,
  type ParsedPackageSourceRef,
  type PreparedPackage,
  type PrepareFromBytesInput,
  type PrepareFromRefOptions,
};

/**
 * Unified Package Installer supporting Marketplace JSON indexes, `npm:` tarballs,
 * `github:` releases/archives, direct `https://` URLs, and raw `.tgz`/`.tar`/`.zip` uploads.
 * Returns a validated `PreparedPackage` so the Registry can commit atomically.
 */
export class PackageInstaller extends Context.Service<
  PackageInstaller,
  {
    readonly prepareFromRef: (
      sourceRef: string,
      opts?: PrepareFromRefOptions,
    ) => Effect.Effect<PreparedPackage, PackageInstallError>;
    readonly prepareFromBytes: (
      input: PrepareFromBytesInput,
    ) => Effect.Effect<PreparedPackage, PackageInvalid>;
    readonly checkUpdate: (
      current: CheckUpdateInput,
    ) => Effect.Effect<Option.Option<PackageUpdateCandidate>, PackageInstallError>;
  }
>()("@kiko/server/packages/Installer/PackageInstaller") {}

const make = Effect.gen(function* () {
  const baseHttp = yield* HttpClient.HttpClient;
  const validator = yield* PackageValidator;
  const digest = yield* Digest.Digest;

  const http = baseHttp.pipe(
    HttpClient.filterStatusOk,
    HttpClient.retryTransient({
      times: 2,
      schedule: Schedule.exponential("150 millis").pipe(Schedule.jittered),
    }),
  );

  const getWithTimeout = Effect.fnUntraced(function* (
    url: string,
    headers?: Readonly<Record<string, string>>,
  ): Effect.fn.Return<HttpClientResponse.HttpClientResponse, PackageFetchError> {
    return yield* http
      .get(url, headers ? { headers } : undefined)
      .pipe(
        Effect.timeoutOrElse({
          duration: REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(new PackageFetchError({ url, message: `Request timed out: ${url}` })),
        }),
        Effect.catchTag("HttpClientError", (err) => Effect.fail(toFetchError(url, err))),
      );
  });

  const downloadBoundedBytes = Effect.fn("PackageInstaller.downloadBytes")(function* (
    url: string,
    headers?: Readonly<Record<string, string>>,
  ): Effect.fn.Return<
    { readonly bytes: Uint8Array<ArrayBuffer>; readonly contentType: string },
    PackageFetchError | PackageInvalid
  > {
    const res = yield* getWithTimeout(url, headers);
    const contentType = res.headers["content-type"] ?? "";
    const contentLengthRaw = res.headers["content-length"];
    if (contentLengthRaw !== undefined) {
      const declaredLength = Number(contentLengthRaw);
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > PACKAGE_LIMITS.maxArchiveCompressedBytes
      ) {
        return yield* new PackageInvalid({
          code: "archive_compressed_too_large",
          stage: "archive",
          message: `Remote archive "${url}" size ${declaredLength} exceeds limit (${PACKAGE_LIMITS.maxArchiveCompressedBytes} bytes).`,
        });
      }
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    yield* res.stream.pipe(
      Stream.mapError((err) => toFetchError(url, err)),
      Stream.runForEach((chunk) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > PACKAGE_LIMITS.maxArchiveCompressedBytes) {
          return Effect.fail(
            new PackageInvalid({
              code: "archive_compressed_too_large",
              stage: "archive",
              message: `Remote archive "${url}" exceeds compressed limit (${PACKAGE_LIMITS.maxArchiveCompressedBytes} bytes).`,
            }),
          );
        }
        chunks.push(chunk);
        return Effect.void;
      }),
    );

    return { bytes: Bytes.concat(chunks), contentType };
  });

  const npmMetaCache = yield* Cache.makeWith(
    (url: string) =>
      getWithTimeout(url, { accept: "application/json" }).pipe(
        Effect.flatMap((res) =>
          decodeNpmMeta(res).pipe(
            Effect.catchTags({
              HttpClientError: (err) => Effect.fail(toFetchError(url, err)),
              SchemaError: (err) =>
                Effect.fail(
                  new PackageInvalid({
                    code: "invalid_npm_metadata",
                    stage: "manifest",
                    message: `Invalid npm registry metadata from "${url}": ${err.message}`,
                  }),
                ),
            }),
          ),
        ),
      ),
    {
      capacity: METADATA_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );

  const marketplaceIndexCache = yield* Cache.makeWith(
    (url: string) =>
      getWithTimeout(url, { accept: "application/json" }).pipe(
        Effect.flatMap((res) =>
          decodeMarketplaceIndex(res).pipe(
            Effect.catchTags({
              HttpClientError: (err) => Effect.fail(toFetchError(url, err)),
              SchemaError: (err) =>
                Effect.fail(
                  new PackageInvalid({
                    code: "invalid_marketplace_index",
                    stage: "manifest",
                    message: `Invalid marketplace index from "${url}": ${err.message}`,
                  }),
                ),
            }),
          ),
        ),
      ),
    {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );

  const githubReleaseCache = yield* Cache.makeWith(
    (url: string) =>
      getWithTimeout(url, {
        accept: "application/vnd.github+json",
        "user-agent": "tock-package-installer",
      }).pipe(
        Effect.flatMap((res) =>
          decodeGitHubRelease(res).pipe(
            Effect.catchTags({
              HttpClientError: (err) => Effect.fail(toFetchError(url, err)),
              SchemaError: (err) =>
                Effect.fail(
                  new PackageInvalid({
                    code: "invalid_github_release",
                    stage: "manifest",
                    message: `Invalid GitHub release payload from "${url}": ${err.message}`,
                  }),
                ),
            }),
          ),
        ),
      ),
    {
      capacity: METADATA_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? METADATA_CACHE_TTL : Duration.zero),
    },
  );

  const verifyArchiveIntegrity = Effect.fn("PackageInstaller.verifyIntegrity")(function* (
    bytes: Uint8Array,
    opts: {
      readonly packageId?: string | undefined;
      readonly expectedSha256?: string | undefined;
      readonly sriIntegrity?: string | undefined;
      readonly expectedSha1?: string | undefined;
    },
  ): Effect.fn.Return<string, PackageInvalid> {
    const actualSha256 = yield* digest.digestHex(Digest.sha256, bytes);

    if (opts.expectedSha256 !== undefined) {
      const normalizedExpected = opts.expectedSha256.trim().toLowerCase();
      if (!HEX_SHA256_RE.test(normalizedExpected) || !constantTimeEqual(actualSha256, normalizedExpected)) {
        return yield* new PackageInvalid({
          code: "sha256_mismatch",
          stage: "archive",
          ...(opts.packageId ? { packageId: opts.packageId } : {}),
          message: `Package SHA-256 mismatch: expected ${normalizedExpected}, got ${actualSha256}.`,
        });
      }
    }

    if (opts.sriIntegrity !== undefined && opts.sriIntegrity.trim().length > 0) {
      const tokens = opts.sriIntegrity
        .trim()
        .split(/\s+/)
        .map(parseSriToken)
        .filter((t): t is NonNullable<typeof t> => t !== null);
      if (tokens.length === 0) {
        return yield* new PackageInvalid({
          code: "invalid_sri_integrity",
          stage: "archive",
          ...(opts.packageId ? { packageId: opts.packageId } : {}),
          message: `Unsupported SRI integrity string "${opts.sriIntegrity}".`,
        });
      }
      let matched = false;
      for (const token of tokens) {
        const rawDigest = yield* digest.digest(token.algorithm, bytes);
        const actualB64 = Base64.encode(rawDigest);
        if (constantTimeEqual(actualB64, token.expectedBase64)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        return yield* new PackageInvalid({
          code: "integrity_mismatch",
          stage: "archive",
          ...(opts.packageId ? { packageId: opts.packageId } : {}),
          message: `Package SRI integrity verification failed (${opts.sriIntegrity}).`,
        });
      }
    } else if (opts.expectedSha1 !== undefined && opts.expectedSha1.trim().length > 0) {
      const normalizedSha1 = opts.expectedSha1.trim().toLowerCase();
      const actualSha1 = yield* digest.digestHex(Digest.sha1, bytes);
      if (!HEX_SHA1_RE.test(normalizedSha1) || !constantTimeEqual(actualSha1, normalizedSha1)) {
        return yield* new PackageInvalid({
          code: "integrity_mismatch",
          stage: "archive",
          ...(opts.packageId ? { packageId: opts.packageId } : {}),
          message: `Package SHA-1 shasum mismatch: expected ${normalizedSha1}, got ${actualSha1}.`,
        });
      }
    }

    return actualSha256;
  });

  const finalizePrepared = Effect.fn("PackageInstaller.finalizePrepared")(function* (
    bytes: Uint8Array,
    sha256: string,
    meta: {
      readonly source: PackageSource;
      readonly sourceRef: string | null;
      readonly previousPermissions?: PackagePermissions | undefined;
      readonly hostApiVersion?: string | undefined;
    },
  ): Effect.fn.Return<PreparedPackage, PackageInvalid> {
    const rawEntries = yield* unpackPackageArchive(bytes);
    const files = decodeArchiveTextFiles(rawEntries);
    const { manifest, report } = yield* validator.validateAndDecode({
      files,
      previousPermissions: meta.previousPermissions,
      hostApiVersion: meta.hostApiVersion,
    });
    return {
      id: manifest.name,
      manifest,
      version: manifest.version,
      sha256,
      source: meta.source,
      sourceRef: meta.sourceRef,
      files,
      validationReport: report,
    };
  });

  const prepareFromBytes = Effect.fn("PackageInstaller.prepareFromBytes")(function* (
    input: PrepareFromBytesInput,
  ): Effect.fn.Return<PreparedPackage, PackageInvalid> {
    const sha256 = yield* verifyArchiveIntegrity(input.bytes, {
      expectedSha256: input.expectedSha256,
    });
    return yield* finalizePrepared(input.bytes, sha256, {
      source: input.source ?? "upload",
      sourceRef: input.sourceRef ?? null,
      previousPermissions: input.previousPermissions,
      hostApiVersion: input.hostApiVersion,
    });
  });

  const prepareFromRef = Effect.fn("PackageInstaller.prepareFromRef")(function* (
    rawSourceRef: string,
    opts?: PrepareFromRefOptions,
  ): Effect.fn.Return<PreparedPackage, PackageInstallError> {
    const parsed = yield* parsePackageSourceRef(rawSourceRef);
    const npmBase = (opts?.npmRegistryUrl ?? DEFAULT_NPM_REGISTRY_URL).replace(/\/+$/, "");
    const marketplaceUrl = opts?.marketplaceIndexUrl ?? DEFAULT_MARKETPLACE_INDEX_URL;

    if (parsed.kind === "npm") {
      const metaUrl = `${npmBase}/${parsed.packageName}`;
      const meta = yield* Cache.get(npmMetaCache, metaUrl);
      const selected = selectNpmVersion(meta, parsed.versionSpec);
      if (Option.isNone(selected)) {
        return yield* new PackageNotFound({
          packageId: parsed.packageName,
          detail: `version:${parsed.versionSpec ?? "latest"}`,
        });
      }
      const versionMeta = selected.value;
      const { bytes } = yield* downloadBoundedBytes(versionMeta.dist.tarball);
      const sha256 = yield* verifyArchiveIntegrity(bytes, {
        packageId: parsed.packageName,
        expectedSha256: opts?.expectedSha256,
        sriIntegrity: versionMeta.dist.integrity,
        expectedSha1: versionMeta.dist.shasum,
      });
      return yield* finalizePrepared(bytes, sha256, {
        source: "npm",
        sourceRef: rawSourceRef.trim(),
        previousPermissions: opts?.previousPermissions,
        hostApiVersion: opts?.hostApiVersion,
      });
    }

    if (parsed.kind === "github") {
      const releaseUrl = parsed.ref
        ? `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/releases/tags/${encodeURIComponent(parsed.ref)}`
        : `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/releases/latest`;
      const releaseOpt = yield* Cache.get(githubReleaseCache, releaseUrl).pipe(
        Effect.asSome,
        Effect.catchTag("PackageFetchError", (err) =>
          err.status === 404 ? Effect.succeed(Option.none<GitHubRelease>()) : Effect.fail(err),
        ),
      );

      let downloadUrl: string;
      let releaseSha256: string | undefined;
      if (Option.isSome(releaseOpt)) {
        const chosen = selectGitHubReleaseDownload(releaseOpt.value);
        if (chosen) {
          downloadUrl = chosen.url;
          releaseSha256 = chosen.sha256;
        } else {
          const fallbackRef = parsed.ref ?? releaseOpt.value.tag_name;
          downloadUrl = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/${encodeURIComponent(fallbackRef)}`;
        }
      } else {
        downloadUrl = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/${encodeURIComponent(parsed.ref ?? "HEAD")}`;
      }

      const { bytes } = yield* downloadBoundedBytes(downloadUrl, {
        "user-agent": "tock-package-installer",
      });
      const sha256 = yield* verifyArchiveIntegrity(bytes, {
        expectedSha256: opts?.expectedSha256 ?? releaseSha256,
      });
      return yield* finalizePrepared(bytes, sha256, {
        source: "github",
        sourceRef: rawSourceRef.trim(),
        previousPermissions: opts?.previousPermissions,
        hostApiVersion: opts?.hostApiVersion,
      });
    }

    if (parsed.kind === "marketplace") {
      const index = yield* Cache.get(marketplaceIndexCache, marketplaceUrl);
      const entryOpt = selectMarketplaceEntry(index, parsed.packageId, parsed.version);
      if (Option.isNone(entryOpt)) {
        return yield* new PackageNotFound({
          packageId: parsed.packageId,
          detail: parsed.version ? `marketplace:${parsed.version}` : "marketplace",
        });
      }
      const entry = entryOpt.value;
      const { bytes } = yield* downloadBoundedBytes(entry.tarball);
      const sha256 = yield* verifyArchiveIntegrity(bytes, {
        packageId: entry.id,
        expectedSha256: opts?.expectedSha256 ?? entry.sha256,
      });
      return yield* finalizePrepared(bytes, sha256, {
        source: "marketplace",
        sourceRef: rawSourceRef.trim(),
        previousPermissions: opts?.previousPermissions,
        hostApiVersion: opts?.hostApiVersion,
      });
    }

    // Direct https:// URL (either Marketplace JSON manifest/index or raw tarball/zip)
    const { bytes, contentType } = yield* downloadBoundedBytes(parsed.url);
    const looksJson =
      contentType.toLowerCase().includes("application/json") ||
      parsed.url.toLowerCase().split("?")[0]!.endsWith(".json");

    if (looksJson) {
      const text = new TextDecoder().decode(bytes);
      const singleEntry = yield* Effect.option(decodeMarketplaceEntryText(text));

      let entry: MarketplacePackageEntry;
      if (Option.isSome(singleEntry)) {
        entry = singleEntry.value;
      } else {
        const index = yield* decodeMarketplaceIndexText(text).pipe(
          Effect.mapError(
            (err) =>
              new PackageInvalid({
                code: "invalid_marketplace_index",
                stage: "manifest",
                message: `Invalid registry JSON from "${parsed.url}": ${err.message}`,
              }),
          ),
        );
        const picked = opts?.expectedPackageId
          ? selectMarketplaceEntry(index, opts.expectedPackageId, null)
          : index.packages.length === 1
            ? Option.some(index.packages[0]!)
            : Option.none<MarketplacePackageEntry>();
        if (Option.isNone(picked)) {
          return yield* new PackageNotFound({
            packageId: opts?.expectedPackageId ?? parsed.url,
            detail: "registry_json",
          });
        }
        entry = picked.value;
      }

      const downloaded = yield* downloadBoundedBytes(entry.tarball);
      const sha256 = yield* verifyArchiveIntegrity(downloaded.bytes, {
        packageId: entry.id,
        expectedSha256: opts?.expectedSha256 ?? entry.sha256,
      });
      return yield* finalizePrepared(downloaded.bytes, sha256, {
        source: "marketplace",
        sourceRef: rawSourceRef.trim(),
        previousPermissions: opts?.previousPermissions,
        hostApiVersion: opts?.hostApiVersion,
      });
    }

    const sha256 = yield* verifyArchiveIntegrity(bytes, {
      expectedSha256: opts?.expectedSha256,
    });
    return yield* finalizePrepared(bytes, sha256, {
      source: "marketplace",
      sourceRef: rawSourceRef.trim(),
      previousPermissions: opts?.previousPermissions,
      hostApiVersion: opts?.hostApiVersion,
    });
  });

  const checkUpdate = Effect.fn("PackageInstaller.checkUpdate")(function* (
    current: CheckUpdateInput,
  ): Effect.fn.Return<Option.Option<PackageUpdateCandidate>, PackageInstallError> {
    if (
      current.source === "builtin" ||
      current.source === "upload" ||
      current.source === "local"
    ) {
      return Option.none();
    }

    const parsedCurrent = SemVer.parse(current.version);
    if (Result.isFailure(parsedCurrent)) {
      return yield* new PackageInvalid({
        code: "invalid_current_version",
        stage: "manifest",
        packageId: current.id,
        message: `Current version "${current.version}" is not valid SemVer.`,
      });
    }
    const currentSemVer = parsedCurrent.success;
    const hostApiVersion = current.hostApiVersion ?? TOCK_PACKAGE_API_VERSION;
    const npmBase = (current.npmRegistryUrl ?? DEFAULT_NPM_REGISTRY_URL).replace(/\/+$/, "");
    const marketplaceUrl = current.marketplaceIndexUrl ?? DEFAULT_MARKETPLACE_INDEX_URL;

    if (current.source === "npm") {
      const refParsed = current.sourceRef
        ? yield* parsePackageSourceRef(current.sourceRef)
        : ({ kind: "npm", packageName: current.id, versionSpec: null } as const);
      const packageName = refParsed.kind === "npm" ? refParsed.packageName : current.id;
      const meta = yield* Cache.get(npmMetaCache, `${npmBase}/${packageName}`);
      const latestOpt = selectNpmVersion(meta, null);
      if (Option.isNone(latestOpt)) return Option.none();

      const latestEntry = latestOpt.value;
      const latestParsed = SemVer.parse(latestEntry.version);
      if (Result.isFailure(latestParsed)) return Option.none();
      if (!isSemVerGreater(latestParsed.success, currentSemVer)) {
        return Option.none();
      }

      const apiRange = latestEntry.tock?.apiVersion ?? "^1.0.0";
      return Option.some({
        id: current.id,
        currentVersion: current.version,
        latestVersion: SemVer.format(latestParsed.success),
        sha256: null,
        apiCompatible: isApiVersionCompatible(apiRange, hostApiVersion),
        permissionDiff: diffPermissions(current.grantedPermissions, latestEntry.tock?.permissions),
      });
    }

    if (current.source === "marketplace") {
      const refParsed =
        current.sourceRef !== null ? yield* parsePackageSourceRef(current.sourceRef) : null;
      const indexUrl =
        refParsed?.kind === "url" && refParsed.url.toLowerCase().split("?")[0]!.endsWith(".json")
          ? refParsed.url
          : marketplaceUrl;
      const index = yield* Cache.get(marketplaceIndexCache, indexUrl);
      const latestOpt = selectMarketplaceEntry(index, current.id, null);
      if (Option.isNone(latestOpt)) return Option.none();

      const latestEntry = latestOpt.value;
      const latestParsed = SemVer.parse(latestEntry.version);
      if (Result.isFailure(latestParsed)) return Option.none();
      if (!isSemVerGreater(latestParsed.success, currentSemVer)) {
        return Option.none();
      }

      const apiRange = latestEntry.apiVersion ?? "^1.0.0";
      return Option.some({
        id: current.id,
        currentVersion: current.version,
        latestVersion: SemVer.format(latestParsed.success),
        sha256: latestEntry.sha256,
        apiCompatible: isApiVersionCompatible(apiRange, hostApiVersion),
        permissionDiff: diffPermissions(current.grantedPermissions, latestEntry.permissions),
      });
    }

    // GitHub source
    if (!current.sourceRef) return Option.none();
    const refParsed = yield* parsePackageSourceRef(current.sourceRef);
    if (refParsed.kind !== "github") return Option.none();

    const releaseUrl = `https://api.github.com/repos/${refParsed.owner}/${refParsed.repo}/releases/latest`;
    const releaseOpt = yield* Cache.get(githubReleaseCache, releaseUrl).pipe(
      Effect.asSome,
      Effect.catchTag("PackageFetchError", (err) =>
        err.status === 404 ? Effect.succeed(Option.none<GitHubRelease>()) : Effect.fail(err),
      ),
    );
    if (Option.isNone(releaseOpt)) return Option.none();

    const latestSemVerOpt = parseTagToSemVer(releaseOpt.value.tag_name);
    if (Option.isNone(latestSemVerOpt)) return Option.none();
    if (!isSemVerGreater(latestSemVerOpt.value, currentSemVer)) {
      return Option.none();
    }

    const chosen = selectGitHubReleaseDownload(releaseOpt.value);
    return Option.some({
      id: current.id,
      currentVersion: current.version,
      latestVersion: SemVer.format(latestSemVerOpt.value),
      sha256: chosen?.sha256 ?? null,
      apiCompatible: true,
      permissionDiff: diffPermissions(current.grantedPermissions, current.grantedPermissions),
    });
  });

  return PackageInstaller.of({
    prepareFromRef,
    prepareFromBytes,
    checkUpdate,
  });
});

export const layerWithoutDigest = Layer.effect(PackageInstaller, make);

export const layer = layerWithoutDigest.pipe(Layer.provide(Digest.layerWebCrypto));
