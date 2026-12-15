import {
  isPackageId,
  PackageId,
  PackagePermissions,
  SemVerRangeString,
  SemVerString,
  TockManifestSection,
  type PackageManifest,
  type PackageSource,
  type PackageValidationReport,
} from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SemVer from "effect/SemVer";
import * as SemVerRange from "effect/SemVerRange";
import * as Stream from "effect/Stream";
import { publicUrl } from "../lib/http.js";
import { PackageFetchError, PackageInvalid, PackageNotFound } from "./errors.js";

export const DEFAULT_NPM_REGISTRY_URL = "https://registry.npmjs.org";
export const DEFAULT_MARKETPLACE_INDEX_URL = "https://registry.tock.works/index.json";

export const METADATA_CACHE_TTL = Duration.minutes(5);
export const METADATA_CACHE_CAPACITY = 64;
export const REQUEST_TIMEOUT = Duration.seconds(15);
export const MAX_METADATA_BYTES = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 5;
const GITHUB_SEG_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const ARCHIVE_ASSET_EXT_RE = /\.(?:tgz|tar\.gz|zip|tar)$/i;
export const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
export const HEX_SHA1_RE = /^[0-9a-f]{40}$/i;

export function parsePublicHttpsUrl(raw: string): URL | null {
  const parsed = publicUrl(raw.trim());
  return parsed && parsed.protocol === "https:" ? parsed : null;
}

export function resolvePublicHttpsRedirect(location: string, base: URL): URL | null {
  try {
    return parsePublicHttpsUrl(new URL(location, base).href);
  } catch {
    return null;
  }
}

export const requirePublicHttpsUrl = Effect.fnUntraced(function* (
  raw: string,
  label = "Package URL",
): Effect.fn.Return<URL, PackageInvalid> {
  const parsed = parsePublicHttpsUrl(raw);
  if (!parsed) {
    return yield* new PackageInvalid({
      code: "disallowed_url",
      stage: "manifest",
      message: `${label} "${raw}" must be a public https:// URL.`,
    });
  }
  return parsed;
});

export const isSemVerGreater = Order.isGreaterThan(SemVer.Order);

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
export type NpmPackageMetadata = typeof NpmPackageMetadataSchema.Type;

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
export type GitHubRelease = typeof GitHubReleaseSchema.Type;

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

export const decodeNpmMetaText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(NpmPackageMetadataSchema),
);
export const decodeGitHubReleaseText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GitHubReleaseSchema),
);
export const decodeMarketplaceIndexText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MarketplaceIndex),
);
export const decodeMarketplaceEntryText = Schema.decodeUnknownEffect(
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
    const safeUrl = yield* requirePublicHttpsUrl(trimmed, "Package source URL");
    return { kind: "url", url: safeUrl.href };
  }

  return yield* new PackageInvalid({
    code: "invalid_source_ref",
    stage: "manifest",
    message: `Unsupported package source reference "${rawRef}". Expected npm:, github:, marketplace:, or https://.`,
  });
});

export function parseTagToSemVer(tag: string): Option.Option<SemVer.SemVer> {
  const cleaned = tag.trim().replace(/^v/i, "");
  const parsed = SemVer.parse(cleaned);
  return Result.isSuccess(parsed) ? Option.some(parsed.success) : Option.none();
}

export function selectNpmVersion(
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

export function selectMarketplaceEntry(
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

export function selectGitHubReleaseDownload(release: GitHubRelease): {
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

export function toFetchError(url: string, err: HttpClientError.HttpClientError): PackageFetchError {
  return new PackageFetchError({
    url,
    ...(err.response !== undefined ? { status: err.response.status } : {}),
    message: err.message,
  });
}

export const readBoundedResponse = Effect.fnUntraced(function* (
  url: string,
  res: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
  tooLargeCode: string,
  stage: "manifest" | "archive",
): Effect.fn.Return<Uint8Array<ArrayBuffer>, PackageFetchError | PackageInvalid> {
  const contentLengthRaw = res.headers["content-length"];
  if (contentLengthRaw !== undefined) {
    const declaredLength = Number(contentLengthRaw);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return yield* new PackageInvalid({
        code: tooLargeCode,
        stage,
        message: `Remote response "${url}" size ${declaredLength} exceeds limit (${maxBytes} bytes).`,
      });
    }
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  yield* res.stream.pipe(
    Stream.mapError((err) => toFetchError(url, err)),
    Stream.runForEach((chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        return Effect.fail(
          new PackageInvalid({
            code: tooLargeCode,
            stage,
            message: `Remote response "${url}" exceeds limit (${maxBytes} bytes).`,
          }),
        );
      }
      chunks.push(chunk);
      return Effect.void;
    }),
  );

  return Bytes.concat(chunks);
});

export function parseSriToken(token: string): {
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

