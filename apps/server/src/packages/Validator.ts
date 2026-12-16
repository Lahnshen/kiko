import {
  diffPermissions,
  isApiVersionCompatible,
  PACKAGE_LIMITS,
  PackageManifest,
  parsePackageIncludeSpec,
  TOCK_PACKAGE_API_VERSION,
  type PackagePermissions,
  type PackageValidationIssue,
  type PackageValidationReport,
} from "@kiko/protocol/packages";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Glob from "effect/Glob";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ExportSpecifier, ImportSpecifier } from "es-module-lexer/minimal/js";
import { encodeJson } from "../platform/Json.js";
import { PackageInvalid } from "./errors.js";
import {
  auditCssSkin,
  collectDeclaredBackendExports,
  IMPORT_TYPE_META,
  normalizeRelativeBundlePath,
  resolveBundleRelativeImport,
  stripEsmForDryRun,
} from "./validator-static.js";

const DRY_RUN_MAX_FUEL = 200_000;
const DRY_RUN_MEMORY_LIMIT = 8 << 20;

const ALLOWED_SERVER_BARE_IMPORTS = new Set(["@tock/kernel"]);
const ALLOWED_UI_EXTRA_IMPORTS = new Set([
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "preact",
  "preact/hooks",
  "preact/compat",
  "preact/jsx-runtime",
  "@preact/signals",
  "htm",
  "@tock/sdk",
  "@tock/package-sdk",
  "@tock/package-sdk/client",
  "@tock/ui",
  "@tock/charts",
  "@tock/icons",
  "motion/mini",
]);

const utf8Encoder = new TextEncoder();
const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest));

type EsmLexerModule = typeof import("es-module-lexer/minimal/js");

let esmLexerModulePromise: Promise<EsmLexerModule> | undefined;
let esmLexerReadyPromise: Promise<EsmLexerModule> | undefined;
let djsWasmPromise: Promise<typeof import("../runtime/djs-wasm.js")> | undefined;

const loadEsmLexer = (): Promise<EsmLexerModule> =>
  (esmLexerModulePromise ??= import("es-module-lexer/minimal/js"));

const ensureEsmLexer = (): Promise<EsmLexerModule> =>
  (esmLexerReadyPromise ??= loadEsmLexer().then(async (mod) => {
    await mod.init();
    return mod;
  }));

const ensureLexerReady: Effect.Effect<void> = Effect.promise(async () => {
  await ensureEsmLexer();
});

const loadDjsWasm = () => (djsWasmPromise ??= import("../runtime/djs-wasm.js"));

export interface ValidatePackageInput {
  readonly files: Readonly<Record<string, string>>;
  readonly previousPermissions?: PackagePermissions | undefined;
  readonly hostApiVersion?: string | undefined;
}

export interface ValidatedPackageBundle {
  readonly manifest: PackageManifest;
  readonly report: PackageValidationReport;
}

/**
 * 4-Stage Atomic Package Validator:
 * - Stage 1: Manifest schema, SemVer `tock.apiVersion`, include specs, limits & entry presence
 * - Stage 2: Static ESM import/export audit via pure-JS `es-module-lexer/minimal/js` & CSS sanitization
 * - Stage 3: Backend `server.js` syntax & top-level dry-run in an isolated `frozenBuiltins` `djs` sandbox
 * - Stage 4: Capability & permission diff against previously granted permissions
 */
export class PackageValidator extends Context.Service<
  PackageValidator,
  {
    readonly validate: (input: ValidatePackageInput) => Effect.Effect<PackageValidationReport>;
    readonly validateAndDecode: (
      input: ValidatePackageInput,
    ) => Effect.Effect<ValidatedPackageBundle, PackageInvalid>;
  }
>()("@kiko/server/packages/Validator/PackageValidator") {}

const makeValidator = () => {
  const acquireDryRunSandbox = Effect.acquireRelease(
    Effect.promise(async () => {
      const { createDjsSandbox } = await loadDjsWasm();
      return createDjsSandbox({
        memoryLimit: DRY_RUN_MEMORY_LIMIT,
        maxFuel: DRY_RUN_MAX_FUEL,
        jsonBoundary: true,
        typescript: false,
        frozenBuiltins: true,
      });
    }),
    (sb) => Effect.sync(() => sb.dispose()),
  );

  const runServerDryRun = Effect.fnUntraced(function* (
    packageId: string,
    serverPath: string,
    serverSource: string,
    serverImports: readonly ImportSpecifier[],
  ): Effect.fn.Return<PackageValidationIssue | null> {
    const normalized = stripEsmForDryRun(serverSource, serverImports);
    const encodedPkgId = yield* encodeJson(packageId);
    const runner = `async function __tock_pkg_dry_run__(kernel) {\n${normalized}\n}\nawait __tock_pkg_dry_run__(Object.freeze({ packageId: ${encodedPkgId}, config: Object.freeze({}), channelId: null }));\nreturn true;`;

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const sb = yield* acquireDryRunSandbox;
        return yield* Effect.tryPromise({
          try: () => sb.runAsync(runner, {}),
          catch: (cause) =>
            new PackageInvalid({
              code: "sandbox_dry_run_failed",
              stage: "sandbox",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        }).pipe(
          Effect.as<PackageValidationIssue | null>(null),
          Effect.catchTag("PackageInvalid", (err) => {
            const message = err.message;
            const issue: PackageValidationIssue = {
              stage: "sandbox",
              code: /fuel/i.test(message)
                ? "sandbox_fuel_exceeded"
                : /syntax/i.test(message)
                  ? "sandbox_syntax_error"
                  : "sandbox_dry_run_failed",
              path: serverPath,
              message: `Sandbox dry-run failed for "${serverPath}": ${message}`,
            };
            return Effect.succeed<PackageValidationIssue | null>(issue);
          }),
        );
      }),
    );
  });

  const lexEsmModule = Effect.fnUntraced(function* (
    source: string,
    modulePath: string,
    issues: PackageValidationIssue[],
  ): Effect.fn.Return<Option.Option<readonly [readonly ImportSpecifier[], readonly ExportSpecifier[]]>> {
    const lexer = yield* Effect.promise(ensureEsmLexer);
    return yield* Effect.try({
      try: () => lexer.parse(source, modulePath),
      catch: (cause) =>
        new PackageInvalid({
          code: "esm_parse_error",
          stage: "static",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    }).pipe(
      Effect.asSome,
      Effect.catchTag("PackageInvalid", (err) => {
        issues.push({
          stage: "static",
          code: "esm_parse_error",
          path: modulePath,
          message: `Failed to lex ESM in "${modulePath}": ${err.message}`,
        });
        return Effect.succeed(
          Option.none<readonly [readonly ImportSpecifier[], readonly ExportSpecifier[]]>(),
        );
      }),
    );
  });

  const runValidation = Effect.fn("PackageValidator.runValidation")(function* (
    input: ValidatePackageInput,
  ): Effect.fn.Return<{
    readonly manifest: PackageManifest | null;
    readonly report: PackageValidationReport;
  }> {
    const issues: PackageValidationIssue[] = [];
    const exportsSet = new Set<string>();
    const importsSet = new Set<string>();
    const files = input.files;
    const hostApiVersion = input.hostApiVersion ?? TOCK_PACKAGE_API_VERSION;

    const manifestRaw = Object.prototype.hasOwnProperty.call(files, "package.json")
      ? files["package.json"]
      : undefined;
    if (manifestRaw === undefined) {
      issues.push({
        stage: "manifest",
        code: "missing_manifest",
        path: "package.json",
        message: "Package archive must contain a root package.json.",
      });
      return {
        manifest: null,
        report: {
          ok: false,
          issues,
          exports: [],
          imports: [],
          permissionDiff: diffPermissions(input.previousPermissions, undefined),
        },
      };
    }

    const decodedManifest = yield* decodeManifestJson(manifestRaw).pipe(
      Effect.asSome,
      Effect.catch((err) => {
        issues.push({
          stage: "manifest",
          code: "invalid_manifest",
          path: "package.json",
          message: `Invalid package.json manifest: ${err.message}`,
        });
        return Effect.succeed(Option.none<PackageManifest>());
      }),
    );

    if (Option.isNone(decodedManifest)) {
      return {
        manifest: null,
        report: {
          ok: false,
          issues,
          exports: [],
          imports: [],
          permissionDiff: diffPermissions(input.previousPermissions, undefined),
        },
      };
    }

    const manifest = decodedManifest.value;

    if (manifest.tock.kind === "in_box") {
      issues.push({
        stage: "manifest",
        code: "disallowed_package_kind",
        path: "package.json",
        message: 'External packages must not declare tock.kind "in_box".',
      });
    }
    if (manifest.tock.trust === "native") {
      issues.push({
        stage: "manifest",
        code: "disallowed_package_trust",
        path: "package.json",
        message: 'External packages must not declare tock.trust "native".',
      });
    }

    if (!isApiVersionCompatible(manifest.tock.apiVersion, hostApiVersion)) {
      issues.push({
        stage: "manifest",
        code: "incompatible_api_version",
        path: "package.json",
        message: `Package tock.apiVersion "${manifest.tock.apiVersion}" is incompatible with host API version "${hostApiVersion}".`,
      });
    }

    for (const includeSpec of manifest.tock.includes ?? []) {
      if (Option.isNone(parsePackageIncludeSpec(includeSpec))) {
        issues.push({
          stage: "manifest",
          code: "invalid_include_spec",
          path: "package.json",
          message: `Invalid bundle include specifier "${includeSpec}".`,
        });
      }
    }

    const promptContext = manifest.tock.backend?.promptContext;
    if (promptContext?.maxChars !== undefined) {
      if (
        promptContext.maxChars <= 0 ||
        promptContext.maxChars > PACKAGE_LIMITS.maxPromptContextChars
      ) {
        issues.push({
          stage: "manifest",
          code: "prompt_context_limit_exceeded",
          path: "package.json",
          message: `promptContext.maxChars (${promptContext.maxChars}) must be between 1 and ${PACKAGE_LIMITS.maxPromptContextChars}.`,
        });
      }
    }

    const fileEntries = Object.entries(files);
    if (fileEntries.length > PACKAGE_LIMITS.maxArchiveEntries) {
      issues.push({
        stage: "manifest",
        code: "bundle_entry_count_exceeded",
        message: `Bundle contains ${fileEntries.length} files (max ${PACKAGE_LIMITS.maxArchiveEntries}).`,
      });
    }

    let totalBundleBytes = 0;
    for (const [path, content] of fileEntries) {
      const byteLength = utf8Encoder.encode(content).byteLength;
      if (byteLength > PACKAGE_LIMITS.maxEntryBytes) {
        issues.push({
          stage: "manifest",
          code: "entry_size_exceeded",
          path,
          message: `File "${path}" is ${byteLength} bytes (max ${PACKAGE_LIMITS.maxEntryBytes}).`,
        });
      }
      totalBundleBytes += byteLength;
    }
    if (totalBundleBytes > PACKAGE_LIMITS.maxArchiveUnpackedBytes) {
      issues.push({
        stage: "manifest",
        code: "bundle_size_exceeded",
        message: `Bundle total size is ${totalBundleBytes} bytes (max ${PACKAGE_LIMITS.maxArchiveUnpackedBytes}).`,
      });
    }

    const resolveDeclaredEntry = (
      label: "ui" | "server" | "css",
      rawPath: string | undefined,
    ): string | null => {
      if (rawPath === undefined) return null;
      const normalized = normalizeRelativeBundlePath(rawPath);
      if (!normalized) {
        issues.push({
          stage: "manifest",
          code: "invalid_entry_path",
          path: rawPath,
          message: `Declared ${label} entry path "${rawPath}" is unsafe or invalid.`,
        });
        return null;
      }
      if (!Object.prototype.hasOwnProperty.call(files, normalized)) {
        issues.push({
          stage: "manifest",
          code: "missing_entry",
          path: normalized,
          message: `Declared ${label} entry "${normalized}" does not exist in package archive.`,
        });
        return null;
      }
      return normalized;
    };

    const serverPath = resolveDeclaredEntry("server", manifest.tock.entries?.server);
    const uiPath = resolveDeclaredEntry("ui", manifest.tock.entries?.ui);
    const cssPath = resolveDeclaredEntry("css", manifest.tock.entries?.css);

    const declaredBackendExports = collectDeclaredBackendExports(manifest);
    const hasBackendDeclarations =
      declaredBackendExports.length > 0 ||
      (manifest.tock.backend?.alarms?.length ?? 0) > 0 ||
      (manifest.tock.backend?.webhooks?.length ?? 0) > 0;
    if (hasBackendDeclarations && manifest.tock.entries?.server === undefined) {
      issues.push({
        stage: "manifest",
        code: "missing_server_entry",
        path: "package.json",
        message: "Package declares backend capabilities without a tock.entries.server entrypoint.",
      });
    }

    let serverParsedImports: readonly ImportSpecifier[] = [];
    let serverLexOk = false;

    if (serverPath !== null || uiPath !== null) {
      yield* ensureLexerReady;
    }

    if (serverPath !== null) {
      const lexed = yield* lexEsmModule(files[serverPath]!, serverPath, issues);
      if (Option.isSome(lexed)) {
        serverLexOk = true;
        const [imports, exports] = lexed.value;
        serverParsedImports = imports;
        const serverExports = new Set<string>();
        for (const exp of exports) {
          serverExports.add(exp.n);
          exportsSet.add(exp.n);
        }

        for (const imp of imports) {
          if (imp.t === IMPORT_TYPE_META) continue;
          if (imp.n === undefined) {
            issues.push({
              stage: "static",
              code: "disallowed_dynamic_import",
              path: serverPath,
              message: `Non-static dynamic import() is disallowed in "${serverPath}".`,
            });
            continue;
          }
          importsSet.add(imp.n);
          if (imp.n.startsWith("./") || imp.n.startsWith("../")) {
            issues.push({
              stage: "static",
              code: "disallowed_server_relative_import",
              path: serverPath,
              message: `Relative import "${imp.n}" is disallowed in "${serverPath}". Backend entrypoints must be a single pre-bundled ESM file.`,
            });
          } else if (!ALLOWED_SERVER_BARE_IMPORTS.has(imp.n)) {
            issues.push({
              stage: "static",
              code: "disallowed_server_import",
              path: serverPath,
              message: `Disallowed bare import "${imp.n}" in "${serverPath}". Backend modules may only import "@tock/kernel".`,
            });
          }
        }

        const hasDefaultExport = serverExports.has("default");
        for (const decl of declaredBackendExports) {
          const found =
            decl.exportName === "default"
              ? hasDefaultExport
              : serverExports.has(decl.exportName) || hasDefaultExport;
          if (!found) {
            issues.push({
              stage: "static",
              code: "missing_declared_export",
              path: serverPath,
              message: `Declared ${decl.label} export "${decl.exportName}" was not found in "${serverPath}".`,
            });
          }
        }
      }
    }

    if (uiPath !== null) {
      const visitedUiModules = new Set<string>([uiPath]);
      const uiQueue: string[] = [uiPath];
      const uiEntryExports = new Set<string>();
      let uiEntryLexOk = false;

      while (uiQueue.length > 0) {
        const modPath = uiQueue.shift()!;
        const lexed = yield* lexEsmModule(files[modPath]!, modPath, issues);
        if (Option.isNone(lexed)) continue;

        const [imports, exports] = lexed.value;
        if (modPath === uiPath) {
          uiEntryLexOk = true;
          for (const exp of exports) {
            uiEntryExports.add(exp.n);
            exportsSet.add(exp.n);
          }
        }

        for (const imp of imports) {
          if (imp.t === IMPORT_TYPE_META) continue;
          if (imp.n === undefined) {
            issues.push({
              stage: "static",
              code: "disallowed_dynamic_import",
              path: modPath,
              message: `Non-static dynamic import() is disallowed in "${modPath}".`,
            });
            continue;
          }
          importsSet.add(imp.n);
          if (imp.n.startsWith("./") || imp.n.startsWith("../")) {
            const resolved = resolveBundleRelativeImport(modPath, imp.n, files);
            if (!resolved) {
              issues.push({
                stage: "static",
                code: "unresolved_relative_import",
                path: modPath,
                message: `Relative import "${imp.n}" in "${modPath}" does not exist in package bundle.`,
              });
            } else if (!visitedUiModules.has(resolved)) {
              visitedUiModules.add(resolved);
              uiQueue.push(resolved);
            }
          } else if (!ALLOWED_UI_EXTRA_IMPORTS.has(imp.n)) {
            issues.push({
              stage: "static",
              code: "disallowed_ui_import",
              path: modPath,
              message: `Disallowed unpinned UI import "${imp.n}" in "${modPath}".`,
            });
          }
        }
      }

      if (uiEntryLexOk) {
        const hasUiDefault = uiEntryExports.has("default");
        for (const slot of manifest.tock.slots?.additive ?? []) {
          if (slot.export && !uiEntryExports.has(slot.export) && !hasUiDefault) {
            issues.push({
              stage: "static",
              code: "missing_ui_export",
              path: uiPath,
              message: `Declared additive slot "${slot.slot}" export "${slot.export}" was not found in "${uiPath}".`,
            });
          }
        }
        for (const slot of manifest.tock.slots?.exclusive ?? []) {
          if (
            slot.slot !== "agent.loop" &&
            slot.export &&
            !uiEntryExports.has(slot.export) &&
            !hasUiDefault
          ) {
            issues.push({
              stage: "static",
              code: "missing_ui_export",
              path: uiPath,
              message: `Declared exclusive slot "${slot.slot}" export "${slot.export}" was not found in "${uiPath}".`,
            });
          }
        }
      }
    }

    if (cssPath !== null) {
      auditCssSkin(cssPath, files[cssPath]!, issues);
    }

    for (const hook of manifest.tock.backend?.hooks ?? []) {
      if (hook.when?.pathGlob !== undefined) {
        const pattern = hook.when.pathGlob.trim();
        if (!pattern || pattern.includes("\u0000")) {
          issues.push({
            stage: "sandbox",
            code: "invalid_hook_glob",
            path: "package.json",
            message: `Hook "${hook.id}" has an invalid when.pathGlob pattern.`,
          });
        } else {
          Glob.make(pattern);
        }
      }
    }

    if (serverPath !== null && serverLexOk) {
      const dryRunIssue = yield* runServerDryRun(
        manifest.name,
        serverPath,
        files[serverPath]!,
        serverParsedImports,
      );
      if (dryRunIssue !== null) {
        issues.push(dryRunIssue);
      }
    }

    const permissionDiff = diffPermissions(input.previousPermissions, manifest.tock.permissions);

    return {
      manifest,
      report: {
        ok: issues.length === 0,
        issues,
        exports: [...exportsSet].sort(),
        imports: [...importsSet].sort(),
        permissionDiff,
      },
    };
  });

  const validate = Effect.fn("PackageValidator.validate")(function* (
    input: ValidatePackageInput,
  ): Effect.fn.Return<PackageValidationReport> {
    const { report } = yield* runValidation(input);
    return report;
  });

  const validateAndDecode = Effect.fn("PackageValidator.validateAndDecode")(function* (
    input: ValidatePackageInput,
  ): Effect.fn.Return<ValidatedPackageBundle, PackageInvalid> {
    const { manifest, report } = yield* runValidation(input);
    if (!report.ok || manifest === null) {
      const first = report.issues[0];
      return yield* new PackageInvalid({
        code: first?.code ?? "validation_failed",
        stage: first?.stage ?? "manifest",
        message: first?.message ?? "Package validation failed.",
        ...(manifest !== null ? { packageId: manifest.name } : {}),
      });
    }
    return { manifest, report };
  });

  return PackageValidator.of({ validate, validateAndDecode });
};

export const layer = Layer.sync(PackageValidator, makeValidator);
