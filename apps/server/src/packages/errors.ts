import * as Schema from "effect/Schema";

/** Validation or manifest error on a package bundle, version, or input payload. */
export class PackageInvalid extends Schema.TaggedError<PackageInvalid, { readonly brand: unique symbol }>()(
  "PackageInvalid",
  {
    code: Schema.String,
    message: Schema.String,
    packageId: Schema.optionalKey(Schema.String),
    stage: Schema.optionalKey(Schema.Literals(["manifest", "static", "sandbox", "permissions", "archive"])),
  },
) {}

/** Referenced package, revision, actor, or export does not exist. */
export class PackageNotFound extends Schema.TaggedError<PackageNotFound, { readonly brand: unique symbol }>()(
  "PackageNotFound",
  {
    packageId: Schema.String,
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ? `package_not_found:${this.packageId}:${this.detail}` : `package_not_found:${this.packageId}`;
  }
}

/** Dependency cycle, incompatible SemVer range, optimistic state version mismatch, or duplicate conflict. */
export class PackageConflict extends Schema.TaggedError<PackageConflict, { readonly brand: unique symbol }>()(
  "PackageConflict",
  {
    code: Schema.String,
    message: Schema.String,
    packageId: Schema.optionalKey(Schema.String),
  },
) {}

/** Outbound registry, npm, GitHub, or archive fetch failed. */
export class PackageFetchError extends Schema.TaggedError<PackageFetchError, { readonly brand: unique symbol }>()(
  "PackageFetchError",
  {
    url: Schema.String,
    status: Schema.optionalKey(Schema.Number),
    message: Schema.String,
  },
) {}

/** Sandbox execution error (syntax, throw, fuel exhaustion, memory limit). */
export class PackageSandboxError extends Schema.TaggedError<PackageSandboxError, { readonly brand: unique symbol }>()(
  "PackageSandboxError",
  {
    packageId: Schema.String,
    entrypoint: Schema.String,
    message: Schema.String,
    logs: Schema.optionalKey(Schema.Array(Schema.String)),
  },
) {}

/** Package tripped its CircuitBreaker after consecutive failures. */
export class PackageCircuitOpen extends Schema.TaggedError<PackageCircuitOpen, { readonly brand: unique symbol }>()(
  "PackageCircuitOpen",
  {
    packageId: Schema.String,
    retryAfterMs: Schema.Number,
    message: Schema.String,
  },
) {}

/** Capability or permission check denied an operation or update escalation. */
export class PackagePermissionDenied extends Schema.TaggedError<
  PackagePermissionDenied,
  { readonly brand: unique symbol }
>()("PackagePermissionDenied", {
  packageId: Schema.String,
  capability: Schema.String,
  message: Schema.String,
}) {}

/** Actor spawn/call/destroy error on TockActorDO. */
export class PackageActorError extends Schema.TaggedError<PackageActorError, { readonly brand: unique symbol }>()(
  "PackageActorError",
  {
    packageId: Schema.String,
    actorId: Schema.String,
    message: Schema.String,
  },
) {}

export type PackageError =
  | PackageInvalid
  | PackageNotFound
  | PackageConflict
  | PackageFetchError
  | PackageSandboxError
  | PackageCircuitOpen
  | PackagePermissionDenied
  | PackageActorError;
