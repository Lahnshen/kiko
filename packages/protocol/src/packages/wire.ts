import * as Schema from "effect/Schema"

const PACKAGE_ID_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,63}$/

export const PackageId = Schema.String.check(Schema.isPattern(PACKAGE_ID_RE))
export type PackageId = typeof PackageId.Type

export const isPackageId = (value: string): value is PackageId => PACKAGE_ID_RE.test(value)

export const PackageScope = Schema.String.check(
  Schema.isPattern(/^(?:global|channel:[a-zA-Z0-9._:-]{1,128})$/),
)
export type PackageScope = typeof PackageScope.Type

export const PackagePatchValue = Schema.Struct({
  disabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  slotWinner: Schema.optionalKey(PackageId),
  order: Schema.optionalKey(Schema.Int),
})
export type PackagePatchValue = typeof PackagePatchValue.Type
