import { isPinnedRuntimeImport } from "@kiko/protocol/artifacts";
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
import * as Pool from "effect/Pool";
import * as Schema from "effect/Schema";
import {
  init as initEsmLexer,
  parse as parseEsm,
  type ExportSpecifier,
  type ImportSpecifier,
} from "es-module-lexer/minimal/js";
import { createDjsSandbox, type Sandbox } from "../runtime/djs-wasm.js";
import { encodeJson } from "../platform/Json.js";
import { PackageInvalid } from "./errors.js";

const DRY_RUN_MAX_FUEL = 200_000;
const DRY_RUN_MEMORY_LIMIT = 8 << 20;
const SANDBOX_POOL_MAX = 2;

const ALLOWED_SERVER_BARE_IMPORTS = new Set(["@tock/kernel"]);
const ALLOWED_UI_EXTRA_IMPORTS = new Set(["@tock/sdk", "@tock/package-sdk"]);
const JS_EXTS = ["", ".js", ".mjs", "/index.js", "/index.mjs"] as const;

const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const CSS_IMPORT_RE = /@import\b/i;
const CSS_URL_RE = /\burl\s*\(/i;
const CSS_EXPRESSION_RE = /\bexpression\s*\(/i;
const CSS_DANGEROUS_RE = /(?:\bjavascript\s*:|-moz-binding\s*:|\bbehavior\s*:)/i;

const utf8Encoder = new TextEncoder();
const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest));

let lexerInitPromise: Promise<void> | undefined;

const ensureLexerReady: Effect.Effect<void> = Effect.promise(
  () => (lexerInitPromise ??= initEsmLexer()),
);

export interface ValidatePackageInput {
  readonly files: Readonly<Record<string, string>>;
  readonly previousPermissions?: PackagePermissions | undefined;
  readonly hostApiVersion?: string | undefined;
}

export interface ValidatedPackageBundle {
  readonly manifest: PackageManifest;
  readonly report: PackageValidationReport;
}

function normalizeRelativeBundlePath(raw: string): string | null {
  if (!raw || raw.includes("\u0000") || raw.startsWith("/") || raw.startsWith("\\")) {
    return null;
  }
  let cleaned = raw.trim().replace(/\\/g, "/");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  if (!cleaned || cleaned.endsWith("/")) return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.join("/");
}

function resolveBundleRelativeImport(
  fromPath: string,
  specifier: string,
  files: Readonly<Record<string, string>>,
): string | null {
  const dirParts = fromPath.split("/").slice(0, -1);
  const resolved = [...dirParts];
  for (const seg of specifier.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  const base = resolved.join("/");
  for (const suffix of JS_EXTS) {
    const candidate = normalizeRelativeBundlePath(`${base}${suffix}`);
    if (candidate && Object.prototype.hasOwnProperty.call(files, candidate)) {
      return candidate;
    }
  }
  return null;
}

function blankPreserveLines(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

function stripEsmForDryRun(
  source: string,
  imports: readonly ImportSpecifier[],
): string {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  for (const imp of imports) {
    // Static import or re-export (`d === -1`, excluding `import.meta` where `t === 3`)
    if (imp.d === -1 && imp.t !== 3) {
      let end = imp.se;
      while (end < source.length && (source[end] === " " || source[end] === "\t")) {
        end += 1;
      }
      if (source[end] === ";") end += 1;
      ranges.push({ start: imp.ss, end });
    }
  }

  let out = source;
  if (ranges.length > 0) {
    ranges.sort((a, b) => a.start - b.start);
    const parts: string[] = [];
    let cursor = 0;
    for (const range of ranges) {
      if (range.start < cursor) continue;
      parts.push(source.slice(cursor, range.start));
      parts.push(blankPreserveLines(source.slice(range.start, range.end)));
      cursor = range.end;
    }
    parts.push(source.slice(cursor));
    out = parts.join("");
  }

  return out
    .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, (m) => blankPreserveLines(m))
    .replace(
      /^(\s*)export\s+default\s+(?=(?:(?:async\s+)?function(?:\s*\*)?|class)\s+[A-Za-z_$])/gm,
      "$1",
    )
    .replace(/^(\s*)export\s+default\s+/gm, "$1const __tock_default_export__ = ")
    .replace(/^(\s*)export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, "$1")
    .replace(/\bimport\.meta\b/g, '({ url: "tock://package" })');
}

function auditCssSkin(path: string, cssSource: string, issues: PackageValidationIssue[]): void {
  const withoutComments = cssSource.replace(CSS_COMMENT_RE, "");
  if (CSS_IMPORT_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_import",
      path,
      message: `Declarative CSS "${path}" must not use @import.`,
    });
  }
  if (CSS_URL_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_url",
      path,
      message: `Declarative CSS "${path}" must not use url(...).`,
    });
  }
  if (CSS_EXPRESSION_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_expression",
      path,
      message: `Declarative CSS "${path}" must not use expression(...).`,
    });
  }
  if (CSS_DANGEROUS_RE.test(withoutComments)) {
    issues.push({
      stage: "static",
      code: "disallowed_css_directive",
      path,
      message: `Declarative CSS "${path}" contains a disallowed legacy directive.`,
    });
  }
}

function collectDeclaredBackendExports(manifest: PackageManifest): Array<{
  readonly kind: "tool" | "hook" | "promptContext" | "agentLoop";
  readonly label: string;
  readonly exportName: string;
}> {
  const backend = manifest.tock.backend;
  if (!backend) return [];
  const required: Array<{
    readonly kind: "tool" | "hook" | "promptContext" | "agentLoop";
    readonly label: string;
    readonly exportName: string;
  }> = [];

  for (const tool of backend.tools ?? []) {
    required.push({
      kind: "tool",
      label: `tool "${tool.name}"`,
      exportName: tool.export ?? tool.name,
    });
  }
  for (const hook of backend.hooks ?? []) {
    required.push({
      kind: "hook",
      label: `hook "${hook.id}"`,
      exportName: hook.export,
    });
  }
  if (backend.promptContext) {
    required.push({
      kind: "promptContext",
      label: "promptContext",
      exportName: backend.promptContext.export,
    });
  }
  if (backend.agentLoop) {
    required.push({
      kind: "agentLoop",
      label: "agentLoop",
      exportName: backend.agentLoop.export,
    });
  }
  return required;
}

/**
 * 4-Stage Atomic Package Validator:
 * - Stage 1: Manifest schema, SemVer `tock.apiVersion`, include specs, limits & entry presence
 * - Stage 2: Static ESM import/export audit via pure-JS `es-module-lexer/minimal/js` & CSS sanitization
 * - Stage 3: Backend `server.js` syntax & top-level dry-run in a warm pooled `djs` sandbox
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

const make = Effect.gen(function* () {
  const acquireDryRunSandbox = Effect.acquireRelease(
    Effect.promise(() =>
      createDjsSandbox({
        memoryLimit: DRY_RUN_MEMORY_LIMIT,
        maxFuel: DRY_RUN_MAX_FUEL,
        jsonBoundary: true,
        typescript: false,
      }),
    ),
    (sb) =>
      Effect.sync(() => {
        sb.dispose();
      }),
  );

  const sandboxPool = yield* Pool.makeWithTTL({
    acquire: acquireDryRunSandbox,
    min: 0,
    max: SANDBOX_POOL_MAX,
    timeToLive: "2 minutes",
  });

  const runServerDryRun = Effect.fnUntraced(function* (
    packageId: string,
    serverPath: string,
    serverSource: string,
    serverImports: readonly ImportSpecifier[],
  ): Effect.fn.Return<PackageValidationIssue | null> {
    const normalized = stripEsmForDryRun(serverSource, serverImports);
    const hasStaticImports = serverImports.some((imp) => imp.d === -1 && imp.t !== 3);
    const encodedPkgId = yield* encodeJson(packageId);
    const runner = hasStaticImports
      ? `async function __tock_pkg_dry_run__(kernel) {\n${normalized}\n}\nreturn true;`
      : `async function __tock_pkg_dry_run__(kernel) {\n${normalized}\n}\nawait __tock_pkg_dry_run__(Object.freeze({ packageId: ${encodedPkgId}, config: Object.freeze({}), channelId: null }));\nreturn true;`;

    return yield* Pool.use(sandboxPool, (sb: Sandbox) =>
      Effect.tryPromise({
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
          const shouldInvalidate = /memory|wasm|disposed|unreachable/i.test(message);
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
          return shouldInvalidate
            ? Pool.invalidate(sandboxPool, sb).pipe(Effect.as<PackageValidationIssue | null>(issue))
            : Effect.succeed<PackageValidationIssue | null>(issue);
        }),
      ),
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

    // Stage 1: Manifest & SemVer Gate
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

    // Verify file count and size caps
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

    // Stage 2: Static ESM & CSS Audit (pure-JS es-module-lexer/minimal/js)
    let serverParsedImports: readonly ImportSpecifier[] = [];
    let serverLexOk = false;

    if (serverPath !== null || uiPath !== null) {
      yield* ensureLexerReady;
    }

    if (serverPath !== null) {
      const serverSource = files[serverPath]!;
      const lexed = yield* Effect.try({
        try: () => parseEsm(serverSource, serverPath),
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
            path: serverPath,
            message: `Failed to lex ESM in "${serverPath}": ${err.message}`,
          });
          return Effect.succeed(
            Option.none<readonly [readonly ImportSpecifier[], readonly ExportSpecifier[]]>(),
          );
        }),
      );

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
          if (imp.t === 3) continue; // import.meta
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
            if (!resolveBundleRelativeImport(serverPath, imp.n, files)) {
              issues.push({
                stage: "static",
                code: "unresolved_relative_import",
                path: serverPath,
                message: `Relative import "${imp.n}" in "${serverPath}" does not exist in package bundle.`,
              });
            }
          } else if (!ALLOWED_SERVER_BARE_IMPORTS.has(imp.n)) {
            issues.push({
              stage: "static",
              code: "disallowed_server_import",
              path: serverPath,
              message: `Disallowed bare import "${imp.n}" in "${serverPath}". Backend modules may only import "@tock/kernel" or relative files.`,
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
      const uiSource = files[uiPath]!;
      const lexed = yield* Effect.try({
        try: () => parseEsm(uiSource, uiPath),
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
            path: uiPath,
            message: `Failed to lex ESM in "${uiPath}": ${err.message}`,
          });
          return Effect.succeed(
            Option.none<readonly [readonly ImportSpecifier[], readonly ExportSpecifier[]]>(),
          );
        }),
      );

      if (Option.isSome(lexed)) {
        const [imports, exports] = lexed.value;
        const uiExports = new Set<string>();
        for (const exp of exports) {
          uiExports.add(exp.n);
          exportsSet.add(exp.n);
        }

        for (const imp of imports) {
          if (imp.t === 3) continue;
          if (imp.n === undefined) {
            issues.push({
              stage: "static",
              code: "disallowed_dynamic_import",
              path: uiPath,
              message: `Non-static dynamic import() is disallowed in "${uiPath}".`,
            });
            continue;
          }
          importsSet.add(imp.n);
          if (imp.n.startsWith("./") || imp.n.startsWith("../")) {
            if (!resolveBundleRelativeImport(uiPath, imp.n, files)) {
              issues.push({
                stage: "static",
                code: "unresolved_relative_import",
                path: uiPath,
                message: `Relative import "${imp.n}" in "${uiPath}" does not exist in package bundle.`,
              });
            }
          } else if (!ALLOWED_UI_EXTRA_IMPORTS.has(imp.n) && !isPinnedRuntimeImport(imp.n)) {
            issues.push({
              stage: "static",
              code: "disallowed_ui_import",
              path: uiPath,
              message: `Disallowed unpinned UI import "${imp.n}" in "${uiPath}".`,
            });
          }
        }

        const hasUiDefault = uiExports.has("default");
        for (const slot of manifest.tock.slots?.additive ?? []) {
          if (slot.export && !uiExports.has(slot.export) && !hasUiDefault) {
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
            !uiExports.has(slot.export) &&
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

    // Stage 3: Backend Sandbox Dry-Run (djs) & Hook Matcher Verification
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
          // Ensure pattern compiles cleanly with native effect/Glob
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

    // Stage 4: Capability & Permission Diff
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
});

export const layer = Layer.effect(PackageValidator, make);
