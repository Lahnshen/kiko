export const MAX_ARTIFACT_BUNDLE_ARCHIVE_BYTES = 4 * 1024 * 1024;

export function isInvalidArtifactBundleError(error: unknown): error is Error {
  return error instanceof Error && error.message.startsWith("invalid_artifact_bundle:");
}
