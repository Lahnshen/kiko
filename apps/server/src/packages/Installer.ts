import {
  diffPermissions,
  isApiVersionCompatible,
  isPackageId,
  PACKAGE_LIMITS,
  PackageId,
  PackagePermissions,
  SemVerRangeString,
  SemVerString,
  TOCK_PACKAGE_API_VERSION,
  TockManifestSection,
  type PackageManifest,
  type PackageSource,
  type PackageUpdateCandidate,
  type PackageValidationReport,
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
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SemVer from "effect/SemVer";
import * as SemVerRange from "effect/SemVerRange";
import * as Stream from "effect/Stream";
import { constantTimeEqual } from "../lib/crypto.js";
import { PackageFetchError, PackageInvalid, PackageNotFound } from "./errors.js";
import { decodeArchiveTextFiles, unpackPackageArchive } from "./TarArchive.js";
import { PackageValidator } from "./Validator.js";

export const DEFAULT_NPM_REGISTRY_URL = "https://registry.npmjs.org";
export const DEFAULT_MARKETPLACE_INDEX_URL = "https://registry.tock.works/index.json";

const METADATA_CACHE_TTL = Duration.minutes(5);
const METADATA_CACHE_CAPACITY = 64;
const REQUEST_TIMEOUT = Duration.seconds(15);
const GITHUB_SEG_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const ARCHIVE_ASSET_EXT_RE = /\.(?:tgz|tar\.gz|zip|tar)$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;

const isSemVerGreater = Order.isGreaterThan(SemVer.Order);

const NpmDistSchema = Schema.Struct({
  tarball: Schema.String,
  integrity: Schema.optionalKey(Schema.String),
  shasum: Schema.optionalKey(Schema.String),
});

const NpmVersionEntrySchema = Schema.Struct({
  version: Schema.String,
  dist: NpmDistSchema,
  tock: Schema.optionalKey(TockManifestSection),
});

const NpmPackageMetadataSchema = Schema.Struct({
  name: Schema.String,
  "dist-tags": Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  versions: Schema.Record(Schema.String, NpmVersionEntrySchema),
});
type NpmPackageMetadata = typeof NpmPackageMetadataSchema.Type;

const GitHubReleaseAssetSchema = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
  digest: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const GitHubReleaseSchema = Schema.Struct({
  tag_name: Schema.String,
  tarball_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  zipball_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  assets: Schema.optionalKey(Schema.Array(GitHubReleaseAssetSchema)),
});
type GitHubRelease = typeof GitHubReleaseSchema.Type;

export const MarketplacePackageEntry = Schema.Struct({
  id: PackageId,
  version: SemVerString,
  tarball: Schema.String,
  sha256: Schema.String,
  apiVersion: Schema.optionalKey(SemVerRangeString),
  permissions: Schema.optionalKey(PackagePermissions),
  description: Schema.optionalKey(Schema.String),
});
export type MarketplacePackageEntry = typeof MarketplacePackageEntry.Type;

export const MarketplaceIndex = Schema.Struct({
  packages: Schema.Array(MarketplacePackageEntry),
});
export type MarketplaceIndex = typeof MarketplaceIndex.Type;

const decodeNpmMeta = HttpClientResponse.schemaBodyJson(NpmPackageMetadataSchema);
const decodeGitHubRelease = HttpClientResponse.schemaBodyJson(GitHubReleaseSchema);
const decodeMarketplaceIndex = HttpClientResponse.schemaBodyJson(MarketplaceIndex);
const decodeMarketplaceIndexText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MarketplaceIndex),
);
const decodeMarketplaceEntryText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MarketplacePackageEntry),
);

export type ParsedPackageSourceRef =
  | {
      readonly kind: "npm";
      readonly packageName: PackageId;
      readonly versionSpec: string | null;
    }
  | {
      readonly kind: "github";
      readonly owner: string;
      readonly repo: string;
      readonly ref: string | null;
    }
  | {
      readonly kind: "marketplace";
      readonly packageId: PackageId;
      readonly version: string | null;
    }
  | {
      readonly kind: "url";
      readonly url: string;
    };

export interface PrepareFromRefOptions {
  readonly previousPermissions?: PackagePermissions | undefined;
  readonly expectedSha256?: string | undefined;
  readonly hostApiVersion?: string | undefined;
  readonly marketplaceIndexUrl?: string | undefined;
  readonly npmRegistryUrl?: string | undefined;
  readonly expectedPackageId?: PackageId | undefined;
}

export interface PrepareFromBytesInput {
  readonly bytes: Uint8Array;
  readonly source?: PackageSource | undefined;
  readonly sourceRef?: string | null | undefined;
  readonly expectedSha256?: string | undefined;
  readonly previousPermissions?: PackagePermissions | undefined;
  readonly hostApiVersion?: string | undefined;
}

export interface PreparedPackage {
  readonly id: PackageId;
  readonly manifest: PackageManifest;
  readonly version: SemVerString;
  readonly sha256: string;
  readonly source: PackageSource;
  readonly sourceRef: string | null;
  readonly files: Readonly<Record<string, string>>;
  readonly validationReport: PackageValidationReport;
}

export interface CheckUpdateInput {
  readonly id: PackageId;
  readonly version: SemVerString;
  readonly source: PackageSource;
  readonly sourceRef: string | null;
  readonly grantedPermissions: PackagePermissions;
  readonly marketplaceIndexUrl?: string | undefined;
  readonly npmRegistryUrl?: string | undefined;
  readonly hostApiVersion?: string | undefined;
}

export type PackageInstallError = PackageFetchError | PackageInvalid | PackageNotFound;

function splitNameAndSpec(raw: string): { readonly name: string; readonly spec: string | null } {
  const trimmed = raw.trim();
  const splitAt = trimmed.startsWith("@")
    ? trimmed.indexOf("@", trimmed.indexOf("/") + 1)
    : trimmed.indexOf("@");
  if (splitAt > 0) {
    const name = trimmed.slice(0, splitAt).trim();
    const spec = trimmed.slice(splitAt + 1).trim();
    return { name, spec: spec.length > 0 ? spec : null };
  }
  return { name: trimmed, spec: null };
}

/** Parses `npm:`, `github:`, `marketplace:`, or direct `https://` package source references. */
export const parsePackageSourceRef = Effect.fnUntraced(function* (
  rawRef: string,
): Effect.fn.Return<ParsedPackageSourceRef, PackageInvalid> {
  const trimmed = rawRef.trim();
  if (!trimmed) {
    return yield* new PackageInvalid({
      code: "invalid_source_ref",
      stage: "manifest",
      message: "Package source reference must not be empty.",
    });
  }

  if (trimmed.startsWith("npm:")) {
    const { name, spec } = splitNameAndSpec(trimmed.slice(4));
    if (!isPackageId(name)) {
      return yield* new PackageInvalid({
        code: "invalid_source_ref",
        stage: "manifest",
        message: `Invalid npm package name "${name}".`,
      });
    }
    return { kind: "npm", packageName: name, versionSpec: spec };
  }

  if (trimmed.startsWith("github:")) {
    const body = trimmed.slice(7).trim();
    const atIdx = body.indexOf("@");
    const repoPath = (atIdx > 0 ? body.slice(0, atIdx) : body).trim();
    const ref = atIdx > 0 ? body.slice(atIdx + 1).trim() || null : null;
    const segments = repoPath.split("/");
    const owner = segments[0] ?? "";
    const repo = segments[1] ?? "";
    if (segments.length !== 2 || !GITHUB_SEG_RE.test(owner) || !GITHUB_SEG_RE.test(repo)) {
      return yield* new PackageInvalid({
        code: "invalid_source_ref",
        stage: "manifest",
        message: `Invalid GitHub package ref "${rawRef}". Expected github:owner/repo[@tag].`,
      });
    }
    return { kind: "github", owner, repo, ref };
  }

  if (trimmed.startsWith("marketplace:")) {
    const { name, spec } = splitNameAndSpec(trimmed.slice(12));
    if (!isPackageId(name)) {
      return yield* new PackageInvalid({
        code: "invalid_source_ref",
        stage: "manifest",
        message: `Invalid marketplace package id "${name}".`,
      });
    }
    return { kind: "marketplace", packageId: name, version: spec };
  }

  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return { kind: "url", url: trimmed };
  }

  return yield* new PackageInvalid({
    code: "invalid_source_ref",
    stage: "manifest",
    message: `Unsupported package source reference "${rawRef}". Expected npm:, github:, marketplace:, or https://.`,
  });
});

function parseTagToSemVer(tag: string): Option.Option<SemVer.SemVer> {
  const cleaned = tag.trim().replace(/^v/i, "");
  const parsed = SemVer.parse(cleaned);
  return Result.isSuccess(parsed) ? Option.some(parsed.success) : Option.none();
}

function selectNpmVersion(
  meta: NpmPackageMetadata,
  versionSpec: string | null,
): Option.Option<typeof NpmVersionEntrySchema.Type> {
  const distTags = meta["dist-tags"] ?? {};
  const versionKeys = Object.keys(meta.versions);

  if (versionSpec === null || versionSpec === "latest") {
    const latestTag = distTags.latest;
    if (latestTag && meta.versions[latestTag]) {
      return Option.some(meta.versions[latestTag]);
    }
    const parsed = versionKeys
      .map((key) => {
        const res = SemVer.parse(key);
        return Result.isSuccess(res) ? { key, semver: res.success } : null;
      })
      .filter((item): item is { readonly key: string; readonly semver: SemVer.SemVer } => item !== null)
      .sort((a, b) => SemVer.Order(b.semver, a.semver));
    const best = parsed[0];
    return best ? Option.fromNullishOr(meta.versions[best.key]) : Option.none();
  }

  const tagged = distTags[versionSpec];
  if (tagged && meta.versions[tagged]) {
    return Option.some(meta.versions[tagged]);
  }

  if (meta.versions[versionSpec]) {
    return Option.some(meta.versions[versionSpec]);
  }

  const parsedRange = SemVerRange.parse(versionSpec);
  if (Result.isFailure(parsedRange)) {
    return Option.none();
  }

  const candidates: SemVer.SemVer[] = [];
  const byFormatted = new Map<string, string>();
  for (const key of versionKeys) {
    const parsed = SemVer.parse(key);
    if (Result.isSuccess(parsed)) {
      candidates.push(parsed.success);
      byFormatted.set(SemVer.format(parsed.success), key);
    }
  }
  const best = SemVerRange.maxSatisfying(parsedRange.success, candidates);
  if (Option.isNone(best)) return Option.none();
  const matchedKey = byFormatted.get(SemVer.format(best.value));
  return matchedKey ? Option.fromNullishOr(meta.versions[matchedKey]) : Option.none();
}

function selectMarketplaceEntry(
  index: MarketplaceIndex,
  packageId: PackageId,
  version: string | null,
): Option.Option<MarketplacePackageEntry> {
  const matches = index.packages.filter((entry) => entry.id === packageId);
  if (matches.length === 0) return Option.none();

  if (version !== null) {
    const exact = matches.find((entry) => entry.version === version);
    if (exact) return Option.some(exact);
    const parsedRange = SemVerRange.parse(version);
    if (Result.isFailure(parsedRange)) return Option.none();
    const candidates = matches
      .map((entry) => {
        const sv = SemVer.parse(entry.version);
        return Result.isSuccess(sv) ? { entry, sv: sv.success } : null;
      })
      .filter((x): x is { readonly entry: MarketplacePackageEntry; readonly sv: SemVer.SemVer } => x !== null)
      .filter((x) => SemVerRange.matches(parsedRange.success, x.sv))
      .sort((a, b) => SemVer.Order(b.sv, a.sv));
    return candidates[0] ? Option.some(candidates[0].entry) : Option.none();
  }

  const sorted = matches
    .map((entry) => {
      const sv = SemVer.parse(entry.version);
      return Result.isSuccess(sv) ? { entry, sv: sv.success } : null;
    })
    .filter((x): x is { readonly entry: MarketplacePackageEntry; readonly sv: SemVer.SemVer } => x !== null)
    .sort((a, b) => SemVer.Order(b.sv, a.sv));
  return sorted[0] ? Option.some(sorted[0].entry) : Option.none();
}

function selectGitHubReleaseDownload(release: GitHubRelease): {
  readonly url: string;
  readonly sha256?: string | undefined;
} | null {
  for (const asset of release.assets ?? []) {
    if (ARCHIVE_ASSET_EXT_RE.test(asset.name)) {
      const rawDigest = asset.digest?.trim();
      const sha256 = rawDigest?.toLowerCase().startsWith("sha256:")
        ? rawDigest.slice(7).trim()
        : undefined;
      return { url: asset.browser_download_url, ...(sha256 ? { sha256 } : {}) };
    }
  }
  if (release.tarball_url) return { url: release.tarball_url };
  if (release.zipball_url) return { url: release.zipball_url };
  return null;
}

function toFetchError(url: string, err: HttpClientError.HttpClientError): PackageFetchError {
  return new PackageFetchError({
    url,
    ...(err.response !== undefined ? { status: err.response.status } : {}),
    message: err.message,
  });
}

function parseSriToken(token: string): {
  readonly algorithm: Digest.Algorithm;
  readonly expectedBase64: string;
} | null {
  const dash = token.indexOf("-");
  if (dash <= 0) return null;
  const algoName = token.slice(0, dash).toLowerCase();
  const expectedBase64 = token.slice(dash + 1).trim();
  if (!expectedBase64) return null;
  if (algoName === "sha512") return { algorithm: Digest.sha512, expectedBase64 };
  if (algoName === "sha384") return { algorithm: Digest.sha384, expectedBase64 };
  if (algoName === "sha256") return { algorithm: Digest.sha256, expectedBase64 };
  return null;
}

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
