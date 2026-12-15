import type {
  PackageActorRecord,
  PackageId,
  PackagePermissions,
  PackageRecord,
  PackageScope,
  PackageToolDecl,
  PackageTrust,
  PackageValidationReport,
  ResolvedPackageEntry,
  SemVerString,
} from "@kiko/protocol/packages";
import type {
  PackageCircuitState,
  PackageRuntimeDescriptor,
} from "./Runtime.js";

export const DEFAULT_OWNER = "owner";

export interface InstallPackageFromRefInput {
  readonly ref: string;
  readonly approvePermissions?: boolean;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
  readonly marketplaceIndexUrl?: string;
  readonly npmRegistryUrl?: string;
  readonly expectedSha256?: string;
}

export interface InstallPackageFromBytesInput {
  readonly bytes: Uint8Array;
  readonly sourceRef?: string | null;
  readonly approvePermissions?: boolean;
  readonly enabled?: boolean;
  readonly autoUpdate?: boolean;
  readonly expectedSha256?: string;
}

export interface InstallPackageResult {
  readonly record: PackageRecord;
  readonly validation: PackageValidationReport;
  readonly installedBundleChildren: readonly PackageId[];
}

export interface UpdatePackageInput {
  readonly id: PackageId;
  readonly approveEscalation?: boolean;
  readonly marketplaceIndexUrl?: string;
  readonly npmRegistryUrl?: string;
}

export interface PackageToolListing {
  readonly packageId: PackageId;
  readonly tool: PackageToolDecl;
}

export interface PackageDiagnostics {
  readonly packageId: PackageId;
  readonly activeVersion: SemVerString;
  readonly previousVersion: SemVerString | null;
  readonly enabled: boolean;
  readonly trust: PackageTrust;
  readonly failureCount: number;
  readonly lastError: string | null;
  readonly circuit: PackageCircuitState;
  readonly actors: readonly PackageActorRecord[];
  readonly grantedPermissions: PackagePermissions;
}

export const scopeForChannel = (channelId?: string | null): PackageScope =>
  channelId && channelId.trim().length > 0 ? `channel:${channelId.trim()}` : "global";

export const normalizeEntryPath = (raw: string | undefined): string =>
  (raw ?? "dist/server.js").trim().replace(/^\.\//, "").replace(/^\/+/, "");

export const toDescriptor = (entry: ResolvedPackageEntry): PackageRuntimeDescriptor => ({
  id: entry.id,
  version: entry.version,
  manifest: entry.manifest,
  grantedPermissions: entry.grantedPermissions,
  config: entry.config,
});

let bundleFlowsPromise: Promise<typeof import("./manager-bundles.js")> | undefined;
export const loadBundleFlows = () => (bundleFlowsPromise ??= import("./manager-bundles.js"));

type InstallerModule = typeof import("./Installer.js");
let installerModulePromise: Promise<InstallerModule> | undefined;
const loadInstallerModule = () => (installerModulePromise ??= import("./Installer.js"));

let installerTagPromise: Promise<InstallerModule["PackageInstaller"]> | undefined;
export const loadInstallerTag = () =>
  (installerTagPromise ??= loadInstallerModule().then((mod) => mod.PackageInstaller));
