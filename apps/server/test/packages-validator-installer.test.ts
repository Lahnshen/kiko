import { PACKAGE_LIMITS, type PackageManifest, type PackagePermissions } from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { zipEntries } from "../src/files/zip.js";
import { PackageInvalid } from "../src/packages/errors.js";
import * as PackageInstallerModule from "../src/packages/Installer.js";
import { PackageInstaller, parsePackageSourceRef } from "../src/packages/Installer.js";
import {
  decodeArchiveTextFiles,
  isGzipArchive,
  isZipArchive,
  unpackPackageArchive,
  unpackTarArchive,
} from "../src/packages/TarArchive.js";
import * as PackageValidatorModule from "../src/packages/Validator.js";
import { PackageValidator } from "../src/packages/Validator.js";

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const view =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const stream = new CompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(view).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writePromise;
  return Bytes.concat(chunks);
}

async function buildTarBytes(entries: readonly Tar.Entry[]): Promise<Uint8Array<ArrayBuffer>> {
  return Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  );
}

async function buildTgzFromFiles(
  files: Readonly<Record<string, string | Uint8Array>>,
  prefix = "package/",
): Promise<Uint8Array<ArrayBuffer>> {
  const tarEntries = Object.entries(files).map(([path, content]) =>
    Tar.file(`${prefix}${path}`, content),
  );
  const tarBytes = await buildTarBytes(tarEntries);
  return gzipBytes(tarBytes);
}

async function computeDigests(bytes: Uint8Array): Promise<{
  readonly sha256: string;
  readonly sri512: string;
  readonly sha1: string;
}> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
      const sha512Raw = yield* digest.digest(Digest.sha512, bytes);
      const sha1 = yield* digest.digestHex(Digest.sha1, bytes);
      return {
        sha256,
        sri512: `sha512-${Base64.encode(sha512Raw)}`,
        sha1,
      };
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
}

function makePomodoroManifest(overrides?: {
  readonly version?: string;
  readonly apiVersion?: string;
  readonly permissions?: PackagePermissions;
  readonly includes?: readonly string[];
  readonly maxPromptChars?: number;
  readonly toolExport?: string;
}): PackageManifest {
  return {
    name: "@alex/tock-pomodoro",
    version: overrides?.version ?? "1.0.0",
    description: "Focus timer package with backend tool, hook, promptContext, UI slot, and skin",
    tock: {
      apiVersion: overrides?.apiVersion ?? "^1.0.0",
      kind: "package",
      trust: "sandboxed",
      entries: {
        server: "dist/server.js",
        ui: "dist/ui.js",
        css: "dist/skin.css",
      },
      slots: {
        additive: [
          {
            slot: "rightPanel.tab",
            id: "pomodoro-tab",
            export: "PomodoroPanel",
            title: "Pomodoro",
          },
        ],
      },
      backend: {
        tools: [
          {
            name: "pomodoro_start",
            description: "Starts a focus timer session.",
            export: overrides?.toolExport ?? "startPomodoro",
            readOnly: false,
            parameters: {
              type: "object",
              properties: { minutes: { type: "number" } },
            },
          },
        ],
        hooks: [
          {
            id: "after-turn-nudge",
            event: "afterTurn",
            export: "onAfterTurn",
            when: { pathGlob: "src/**/*.ts" },
          },
        ],
        promptContext: {
          export: "buildPromptContext",
          maxChars: overrides?.maxPromptChars ?? 600,
        },
      },
      permissions: overrides?.permissions ?? {
        storage: "own",
        alarms: true,
        notify: true,
      },
      ...(overrides?.includes ? { includes: [...overrides.includes] } : {}),
    },
  };
}

function makePomodoroFiles(overrides?: {
  readonly manifest?: PackageManifest;
  readonly serverJs?: string;
  readonly uiJs?: string;
  readonly css?: string;
}): Record<string, string> {
  const manifest = overrides?.manifest ?? makePomodoroManifest();
  return {
    "package.json": JSON.stringify(manifest, null, 2),
    "dist/server.js":
      overrides?.serverJs ??
      `const DEFAULT_MINUTES = 25;
export async function startPomodoro(args, kernel) {
  const mins = typeof args?.minutes === "number" ? args.minutes : DEFAULT_MINUTES;
  return { started: true, minutes: mins, pkg: kernel.packageId };
}
export async function onAfterTurn(_ctx, _kernel) {
  return { ok: true };
}
export async function buildPromptContext(_ctx, _kernel) {
  return "Pomodoro timer ready.";
}
`,
    "dist/ui.js":
      overrides?.uiJs ??
      `import { h } from "preact";
import { useState } from "preact/hooks";
export function PomodoroPanel() {
  const [running] = useState(false);
  return h("div", null, running ? "Running" : "Idle");
}
`,
    "dist/skin.css":
      overrides?.css ??
      `:root {
  --tock-pomodoro-accent: #e11d48;
}
.pomodoro-badge {
  color: var(--tock-pomodoro-accent);
}
`,
  };
}

function makeStubHttpClient(
  routes: Readonly<
    Record<
      string,
      () =>
        | { readonly status: number; readonly body: string | Uint8Array; readonly contentType?: string }
        | Promise<{ readonly status: number; readonly body: string | Uint8Array; readonly contentType?: string }>
    >
  >,
): { readonly layer: Layer.Layer<HttpClient.HttpClient>; readonly counts: Map<string, number> } {
  const counts = new Map<string, number>();
  const client = HttpClient.make((request, url) =>
    Effect.tryPromise({
      try: async () => {
        const key = url.toString();
        counts.set(key, (counts.get(key) ?? 0) + 1);
        const handler = routes[key];
        if (!handler) {
          return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
        }
        const reply = await handler();
        const body =
          typeof reply.body === "string"
            ? reply.body
            : reply.body.buffer instanceof ArrayBuffer
              ? (reply.body as Uint8Array<ArrayBuffer>)
              : new Uint8Array(reply.body);
        const headers: Record<string, string> = {};
        if (reply.contentType) headers["content-type"] = reply.contentType;
        return HttpClientResponse.fromWeb(
          request,
          new Response(body, { status: reply.status, headers }),
        );
      },
      catch: () => {
        throw new Error("stub_http_failed");
      },
    }).pipe(Effect.orDie),
  );
  return {
    layer: Layer.succeed(HttpClient.HttpClient, client),
    counts,
  };
}

function expectPackageInvalidCode<A, E>(exit: Exit.Exit<A, E>, expectedCode: string): void {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const err = Cause.squash(exit.cause);
    expect(err).toBeInstanceOf(PackageInvalid);
    expect((err as PackageInvalid).code).toBe(expectedCode);
  }
}

describe("TarArchive streaming unpacker & unified archive dispatch", () => {
  it("unpacks real .tgz built with effect/encoding/Tar + CompressionStream and strips npm package/ folder", async () => {
    const files = makePomodoroFiles();
    const tgz = await buildTgzFromFiles(files, "package/");
    expect(isGzipArchive(tgz)).toBe(true);
    expect(isZipArchive(tgz)).toBe(false);

    const t0 = performance.now();
    const entries = await Effect.runPromise(unpackPackageArchive(tgz));
    const unpackMs = performance.now() - t0;
    const textFiles = decodeArchiveTextFiles(entries);

    expect(Object.keys(textFiles).sort()).toEqual([
      "dist/server.js",
      "dist/skin.css",
      "dist/ui.js",
      "package.json",
    ]);
    expect(textFiles["package.json"]).toBe(files["package.json"]);
    expect(textFiles["dist/server.js"]).toBe(files["dist/server.js"]);
    expect(unpackMs).toBeLessThan(1000);
  });

  it("unpacks raw uncompressed .tar and .zip archives cleanly with common top-folder stripping", async () => {
    const files = makePomodoroFiles();
    const rawTar = await buildTarBytes(
      Object.entries(files).map(([path, content]) => Tar.file(`my-repo-abc123/${path}`, content)),
    );
    expect(isGzipArchive(rawTar)).toBe(false);
    expect(isZipArchive(rawTar)).toBe(false);

    const fromTar = decodeArchiveTextFiles(await Effect.runPromise(unpackPackageArchive(rawTar)));
    expect(fromTar["package.json"]).toBe(files["package.json"]);
    expect(fromTar["dist/ui.js"]).toBe(files["dist/ui.js"]);

    const zipMap: Record<string, string> = {};
    for (const [k, v] of Object.entries(files)) {
      zipMap[`tock-pomodoro-v1.0.0/${k}`] = v;
    }
    const zipBytes = await Effect.runPromise(zipEntries(zipMap));
    expect(isZipArchive(zipBytes)).toBe(true);

    const fromZip = decodeArchiveTextFiles(await Effect.runPromise(unpackPackageArchive(zipBytes)));
    expect(Object.keys(fromZip).sort()).toEqual([
      "dist/server.js",
      "dist/skin.css",
      "dist/ui.js",
      "package.json",
    ]);
    expect(fromZip["dist/server.js"]).toBe(files["dist/server.js"]);
  });

  it("rejects path traversal and absolute paths in both .tgz and .zip archives", async () => {
    const badTgz = await gzipBytes(
      await buildTarBytes([Tar.file("package/../../etc/passwd", "root:x:0:0")]),
    );
    const tarExit = await Effect.runPromiseExit(unpackPackageArchive(badTgz));
    expectPackageInvalidCode(tarExit, "archive_path_traversal");

    const absTgz = await gzipBytes(await buildTarBytes([Tar.file("/etc/shadow", "secret")]));
    const absExit = await Effect.runPromiseExit(unpackTarArchive(absTgz));
    expectPackageInvalidCode(absExit, "archive_path_traversal");

    const badZip = await Effect.runPromise(
      zipEntries({ "package/../escape.js": "export default 1;" }),
    );
    const zipExit = await Effect.runPromiseExit(unpackPackageArchive(badZip));
    expectPackageInvalidCode(zipExit, "archive_path_traversal");
  });

  it("rejects symlink and hardlink entries in tar archives", async () => {
    const symlinkTgz = await gzipBytes(
      await buildTarBytes([
        Tar.file("package/package.json", "{}"),
        Tar.symlink("package/dist/link.js", "/etc/passwd"),
      ]),
    );
    const symExit = await Effect.runPromiseExit(unpackPackageArchive(symlinkTgz));
    expectPackageInvalidCode(symExit, "archive_symlink_rejected");

    const hardlinkTgz = await gzipBytes(
      await buildTarBytes([
        Tar.file("package/package.json", "{}"),
        Tar.hardlink("package/hard.json", "package/package.json"),
      ]),
    );
    const hardExit = await Effect.runPromiseExit(unpackPackageArchive(hardlinkTgz));
    expectPackageInvalidCode(hardExit, "archive_symlink_rejected");
  });

  it("enforces tar-bomb unpacked byte cap, entry cap, and compression ratio guard incrementally", async () => {
    // Highly compressible payload (512 KiB of zeroes compresses to < 1 KiB gzip)
    const bombPayload = new Uint8Array(512 * 1024);
    const bombTgz = await gzipBytes(
      await buildTarBytes([Tar.file("package/bomb.txt", bombPayload)]),
    );
    expect(bombTgz.byteLength).toBeLessThan(4096);

    const unpackedExit = await Effect.runPromiseExit(
      unpackPackageArchive(bombTgz, { maxUnpackedBytes: 64 * 1024 }),
    );
    expectPackageInvalidCode(unpackedExit, "archive_unpacked_too_large");

    const ratioExit = await Effect.runPromiseExit(
      unpackPackageArchive(bombTgz, {
        maxUnpackedBytes: 2 * 1024 * 1024,
        maxEntryBytes: 2 * 1024 * 1024,
        maxCompressionRatio: 20,
        ratioCheckMinBytes: 64 * 1024,
      }),
    );
    expectPackageInvalidCode(ratioExit, "archive_compression_ratio_exceeded");

    const tooManyExit = await Effect.runPromiseExit(
      unpackPackageArchive(
        await buildTgzFromFiles({ "a.txt": "1", "b.txt": "2", "c.txt": "3" }),
        { maxEntries: 2 },
      ),
    );
    expectPackageInvalidCode(tooManyExit, "archive_too_many_entries");
  });
});

describe("PackageValidator 4-Stage Atomic Pipeline", () => {
  it("validates a full-stack Pomodoro package and reuses the warm pooled djs sandbox", async () => {
    const files = makePomodoroFiles();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        const coldStart = performance.now();
        const first = yield* validator.validate({ files });
        const coldMs = performance.now() - coldStart;

        const warmStart = performance.now();
        const second = yield* validator.validate({
          files,
          previousPermissions: { storage: "own", alarms: true, notify: true },
        });
        const warmMs = performance.now() - warmStart;
        return { first, second, coldMs, warmMs };
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(result.first.ok).toBe(true);
    expect(result.first.issues).toEqual([]);
    expect(result.first.exports).toEqual([
      "PomodoroPanel",
      "buildPromptContext",
      "onAfterTurn",
      "startPomodoro",
    ]);
    expect(result.first.imports).toEqual(["preact", "preact/hooks"]);
    expect(result.first.permissionDiff).toEqual({
      added: ["alarms", "notify", "storage:own"],
      removed: [],
      escalated: true,
    });

    expect(result.second.ok).toBe(true);
    expect(result.second.permissionDiff).toEqual({
      added: [],
      removed: [],
      escalated: false,
    });
    expect(result.warmMs).toBeLessThan(1000);
  });

  it("catches missing declared tool exports via pure-JS es-module-lexer/minimal/js", async () => {
    const files = makePomodoroFiles({
      manifest: makePomodoroManifest({ toolExport: "nonExistentToolFn" }),
    });

    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({ files });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(report.ok).toBe(false);
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        stage: "static",
        code: "missing_declared_export",
        path: "dist/server.js",
      }),
    );
  });

  it("rejects disallowed bare imports in server.js while permitting @tock/kernel and relative imports", async () => {
    const badFiles = makePomodoroFiles({
      serverJs: `import fs from "node:fs";
export async function startPomodoro() { return fs; }
export async function onAfterTurn() { return {}; }
export async function buildPromptContext() { return ""; }
`,
    });

    const badReport = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({ files: badFiles });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );
    expect(badReport.ok).toBe(false);
    expect(badReport.issues).toContainEqual(
      expect.objectContaining({
        stage: "static",
        code: "disallowed_server_import",
        path: "dist/server.js",
      }),
    );

    const relativeServerFiles = {
      ...makePomodoroFiles({
        serverJs: `import "@tock/kernel";
import { formatMins } from "./helper.js";
export async function startPomodoro(args) { return formatMins(args?.minutes ?? 25); }
export async function onAfterTurn() { return {}; }
export async function buildPromptContext() { return ""; }
`,
      }),
      "dist/helper.js": `export const formatMins = (m) => m + "m";`,
    };

    const relativeServerReport = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({ files: relativeServerFiles });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );
    expect(relativeServerReport.ok).toBe(false);
    expect(relativeServerReport.issues).toContainEqual(
      expect.objectContaining({
        stage: "static",
        code: "disallowed_server_relative_import",
        path: "dist/server.js",
      }),
    );

    const goodFiles = makePomodoroFiles({
      serverJs: `import "@tock/kernel";
export async function startPomodoro(args) { return (args?.minutes ?? 25) + "m"; }
export async function onAfterTurn() { return {}; }
export async function buildPromptContext() { return ""; }
`,
    });

    const goodReport = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({ files: goodFiles });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );
    expect(goodReport.ok).toBe(true);
    expect(goodReport.imports).toContain("@tock/kernel");
  });

  it("catches JS syntax errors and top-level infinite loops in Stage 3 djs dry-run", async () => {
    // Valid ESM structure (passes es-module-lexer) with invalid JS statement inside function body
    const syntaxBadFiles = makePomodoroFiles({
      serverJs: `export function startPomodoro() {
  const = 123;
}
export function onAfterTurn() {}
export function buildPromptContext() { return ""; }
`,
    });

    const fuelBombFiles = makePomodoroFiles({
      serverJs: `while (true) {}
export function startPomodoro() {}
export function onAfterTurn() {}
export function buildPromptContext() { return ""; }
`,
    });

    const { syntaxReport, fuelReport } = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        const syntaxReport = yield* validator.validate({ files: syntaxBadFiles });
        const fuelReport = yield* validator.validate({ files: fuelBombFiles });
        return { syntaxReport, fuelReport };
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(syntaxReport.ok).toBe(false);
    expect(syntaxReport.issues).toContainEqual(
      expect.objectContaining({
        stage: "sandbox",
        code: "sandbox_syntax_error",
        path: "dist/server.js",
      }),
    );

    expect(fuelReport.ok).toBe(false);
    expect(fuelReport.issues).toContainEqual(
      expect.objectContaining({
        stage: "sandbox",
        code: "sandbox_fuel_exceeded",
        path: "dist/server.js",
      }),
    );
  });

  it("rejects incompatible tock.apiVersion, invalid includes, and oversized promptContext", async () => {
    const files = makePomodoroFiles({
      manifest: makePomodoroManifest({
        apiVersion: "^2.0.0",
        includes: ["NOT VALID SPEC!!"],
        maxPromptChars: PACKAGE_LIMITS.maxPromptContextChars + 500,
      }),
    });

    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({ files });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(report.ok).toBe(false);
    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain("incompatible_api_version");
    expect(codes).toContain("invalid_include_spec");
    expect(codes).toContain("prompt_context_limit_exceeded");
  });

  it("sanitizes declarative CSS skins by rejecting @import, url(), and expression()", async () => {
    const files = makePomodoroFiles({
      css: `/* sneak */ @im/**/port "https://evil.example/a.css";
.x { background: url("https://evil.example/bg.png"); width: expression(alert(1)); }`,
    });

    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({ files });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(report.ok).toBe(false);
    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain("disallowed_css_import");
    expect(codes).toContain("disallowed_css_url");
    expect(codes).toContain("disallowed_css_expression");
  });

  it("computes permission escalation diff accurately in Stage 4", async () => {
    const files = makePomodoroFiles({
      manifest: makePomodoroManifest({
        permissions: {
          storage: "own",
          alarms: true,
          fetch: ["api.pomodoro.app"],
          vault: ["POMODORO_KEY"],
        },
      }),
    });

    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        return yield* validator.validate({
          files,
          previousPermissions: { storage: "own", notify: true },
        });
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(report.ok).toBe(true);
    expect(report.permissionDiff).toEqual({
      added: ["alarms", "fetch:api.pomodoro.app", "vault:POMODORO_KEY"],
      removed: ["notify"],
      escalated: true,
    });
  });
});

describe("PackageInstaller unified sources, integrity verification, caching & updates", () => {
  it("parses npm:, github:, marketplace:, and https:// source references", async () => {
    const npmRef = await Effect.runPromise(parsePackageSourceRef("npm:@alex/tock-pomodoro@^1.0.0"));
    expect(npmRef).toEqual({
      kind: "npm",
      packageName: "@alex/tock-pomodoro",
      versionSpec: "^1.0.0",
    });

    const ghRef = await Effect.runPromise(parsePackageSourceRef("github:alex/tock-pomodoro@v1.2.0"));
    expect(ghRef).toEqual({
      kind: "github",
      owner: "alex",
      repo: "tock-pomodoro",
      ref: "v1.2.0",
    });

    const mpRef = await Effect.runPromise(parsePackageSourceRef("marketplace:@alex/tock-pomodoro"));
    expect(mpRef).toEqual({
      kind: "marketplace",
      packageId: "@alex/tock-pomodoro",
      version: null,
    });

    const badExit = await Effect.runPromiseExit(parsePackageSourceRef("ftp://invalid"));
    expect(Exit.isFailure(badExit)).toBe(true);
  });

  it("installs from npm: with SemVerRange resolution, SRI verification, and 5m metadata Cache", async () => {
    const v100Files = makePomodoroFiles({ manifest: makePomodoroManifest({ version: "1.0.0" }) });
    const v120Files = makePomodoroFiles({ manifest: makePomodoroManifest({ version: "1.2.0" }) });
    const v200Files = makePomodoroFiles({ manifest: makePomodoroManifest({ version: "2.0.0" }) });

    const v120Tgz = await buildTgzFromFiles(v120Files, "package/");
    const v120Digests = await computeDigests(v120Tgz);
    const v100Tgz = await buildTgzFromFiles(v100Files, "package/");
    const v100Digests = await computeDigests(v100Tgz);
    const v200Tgz = await buildTgzFromFiles(v200Files, "package/");
    const v200Digests = await computeDigests(v200Tgz);

    const npmMetaUrl = "https://registry.npmjs.org/@alex/tock-pomodoro";
    const v120Url = "https://registry.npmjs.org/@alex/tock-pomodoro/-/tock-pomodoro-1.2.0.tgz";

    const stub = makeStubHttpClient({
      [npmMetaUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          name: "@alex/tock-pomodoro",
          "dist-tags": { latest: "2.0.0" },
          versions: {
            "1.0.0": {
              version: "1.0.0",
              dist: { tarball: "https://registry.npmjs.org/1.0.0.tgz", integrity: v100Digests.sri512 },
            },
            "1.2.0": {
              version: "1.2.0",
              dist: { tarball: v120Url, integrity: v120Digests.sri512 },
            },
            "2.0.0": {
              version: "2.0.0",
              dist: { tarball: "https://registry.npmjs.org/2.0.0.tgz", integrity: v200Digests.sri512 },
            },
          },
        }),
      }),
      [v120Url]: () => ({
        status: 200,
        contentType: "application/octet-stream",
        body: v120Tgz,
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const { first, second } = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        const first = yield* installer.prepareFromRef("npm:@alex/tock-pomodoro@^1.0.0");
        const second = yield* installer.prepareFromRef("npm:@alex/tock-pomodoro@1.2.0");
        return { first, second };
      }).pipe(Effect.provide(testLayer)),
    );

    expect(first.id).toBe("@alex/tock-pomodoro");
    expect(first.version).toBe("1.2.0");
    expect(first.sha256).toBe(v120Digests.sha256);
    expect(first.source).toBe("npm");
    expect(first.validationReport.ok).toBe(true);
    expect(second.version).toBe("1.2.0");
    // Metadata fetched only once thanks to effect/Cache 5m TTL
    expect(stub.counts.get(npmMetaUrl)).toBe(1);
  });

  it("installs from github: release asset with digest verification and supports codeload fallback", async () => {
    const files = makePomodoroFiles({ manifest: makePomodoroManifest({ version: "1.2.0" }) });
    const tgz = await buildTgzFromFiles(files, "tock-pomodoro-1.2.0/");
    const { sha256 } = await computeDigests(tgz);

    const releaseUrl = "https://api.github.com/repos/alex/tock-pomodoro/releases/tags/v1.2.0";
    const assetUrl = "https://github.com/alex/tock-pomodoro/releases/download/v1.2.0/pomodoro.tgz";
    const codeloadUrl = "https://codeload.github.com/alex/tock-pomodoro/tar.gz/main";

    const stub = makeStubHttpClient({
      [releaseUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          tag_name: "v1.2.0",
          assets: [
            {
              name: "pomodoro-v1.2.0.tgz",
              browser_download_url: assetUrl,
              digest: `sha256:${sha256}`,
            },
          ],
        }),
      }),
      [assetUrl]: () => ({
        status: 200,
        contentType: "application/gzip",
        body: tgz,
      }),
      [codeloadUrl]: () => ({
        status: 200,
        contentType: "application/gzip",
        body: tgz,
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const { fromRelease, fromFallback } = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        const fromRelease = yield* installer.prepareFromRef("github:alex/tock-pomodoro@v1.2.0");
        const fromFallback = yield* installer.prepareFromRef("github:alex/tock-pomodoro@main");
        return { fromRelease, fromFallback };
      }).pipe(Effect.provide(testLayer)),
    );

    expect(fromRelease.source).toBe("github");
    expect(fromRelease.version).toBe("1.2.0");
    expect(fromRelease.sha256).toBe(sha256);
    expect(fromFallback.source).toBe("github");
    expect(fromFallback.sha256).toBe(sha256);
  });

  it("installs from marketplace: JSON index and rejects SHA-256 mismatch cleanly", async () => {
    const files = makePomodoroFiles({ manifest: makePomodoroManifest({ version: "1.1.0" }) });
    const tgz = await buildTgzFromFiles(files, "package/");
    const { sha256 } = await computeDigests(tgz);

    const indexUrl = "https://registry.tock.works/index.json";
    const goodTarballUrl = "https://cdn.tock.works/packages/pomodoro-1.1.0.tgz";
    const badIndexUrl = "https://registry.tock.works/tampered-index.json";

    const stub = makeStubHttpClient({
      [indexUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          packages: [
            {
              id: "@alex/tock-pomodoro",
              version: "1.1.0",
              tarball: goodTarballUrl,
              sha256,
              apiVersion: "^1.0.0",
              permissions: { storage: "own", alarms: true, notify: true },
            },
          ],
        }),
      }),
      [badIndexUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          packages: [
            {
              id: "@alex/tock-pomodoro",
              version: "1.1.0",
              tarball: goodTarballUrl,
              sha256: "0".repeat(64),
            },
          ],
        }),
      }),
      [goodTarballUrl]: () => ({
        status: 200,
        contentType: "application/gzip",
        body: tgz,
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const { prepared, mismatchExit } = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        const prepared = yield* installer.prepareFromRef("marketplace:@alex/tock-pomodoro");
        const mismatchExit = yield* Effect.exit(
          installer.prepareFromRef("marketplace:@alex/tock-pomodoro", {
            marketplaceIndexUrl: badIndexUrl,
          }),
        );
        return { prepared, mismatchExit };
      }).pipe(Effect.provide(testLayer)),
    );

    expect(prepared.source).toBe("marketplace");
    expect(prepared.version).toBe("1.1.0");
    expect(prepared.sha256).toBe(sha256);

    expectPackageInvalidCode(mismatchExit, "sha256_mismatch");
  });

  it("supports raw .zip upload via prepareFromBytes and checks updates with SemVer + permission escalation", async () => {
    const files = makePomodoroFiles({ manifest: makePomodoroManifest({ version: "1.0.0" }) });
    const zipBytes = await Effect.runPromise(zipEntries(files));
    const { sha256: zipSha256 } = await computeDigests(zipBytes);

    const indexUrl = "https://registry.tock.works/index.json";
    const npmMetaUrl = "https://registry.npmjs.org/@alex/tock-pomodoro";

    const stub = makeStubHttpClient({
      [indexUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          packages: [
            {
              id: "@alex/tock-pomodoro",
              version: "1.3.0",
              tarball: "https://cdn.tock.works/pomodoro-1.3.0.tgz",
              sha256: "a".repeat(64),
              apiVersion: "^1.0.0",
              permissions: {
                storage: "own",
                alarms: true,
                notify: true,
                fetch: ["api.focus.dev"],
              },
            },
          ],
        }),
      }),
      [npmMetaUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          name: "@alex/tock-pomodoro",
          "dist-tags": { latest: "2.0.0" },
          versions: {
            "2.0.0": {
              version: "2.0.0",
              dist: { tarball: "https://registry.npmjs.org/2.0.0.tgz" },
              tock: {
                apiVersion: "^2.0.0",
                permissions: { storage: "own", llm: true },
              },
            },
          },
        }),
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        const uploaded = yield* installer.prepareFromBytes({ bytes: zipBytes });

        const mpUpdate = yield* installer.checkUpdate({
          id: "@alex/tock-pomodoro",
          version: "1.0.0",
          source: "marketplace",
          sourceRef: "marketplace:@alex/tock-pomodoro",
          grantedPermissions: { storage: "own", alarms: true, notify: true },
        });

        const upToDate = yield* installer.checkUpdate({
          id: "@alex/tock-pomodoro",
          version: "1.3.0",
          source: "marketplace",
          sourceRef: "marketplace:@alex/tock-pomodoro",
          grantedPermissions: { storage: "own", alarms: true, notify: true },
        });

        const npmIncompatibleUpdate = yield* installer.checkUpdate({
          id: "@alex/tock-pomodoro",
          version: "1.2.0",
          source: "npm",
          sourceRef: "npm:@alex/tock-pomodoro",
          grantedPermissions: { storage: "own" },
        });

        return { uploaded, mpUpdate, upToDate, npmIncompatibleUpdate };
      }).pipe(Effect.provide(testLayer)),
    );

    expect(res.uploaded.source).toBe("upload");
    expect(res.uploaded.sha256).toBe(zipSha256);
    expect(res.uploaded.validationReport.ok).toBe(true);

    expect(Option.isSome(res.mpUpdate)).toBe(true);
    if (Option.isSome(res.mpUpdate)) {
      expect(res.mpUpdate.value).toEqual({
        id: "@alex/tock-pomodoro",
        currentVersion: "1.0.0",
        latestVersion: "1.3.0",
        sha256: "a".repeat(64),
        apiCompatible: true,
        permissionDiff: {
          added: ["fetch:api.focus.dev"],
          removed: [],
          escalated: true,
        },
      });
    }

    expect(Option.isNone(res.upToDate)).toBe(true);

    expect(Option.isSome(res.npmIncompatibleUpdate)).toBe(true);
    if (Option.isSome(res.npmIncompatibleUpdate)) {
      expect(res.npmIncompatibleUpdate.value.latestVersion).toBe("2.0.0");
      expect(res.npmIncompatibleUpdate.value.apiCompatible).toBe(false);
      expect(res.npmIncompatibleUpdate.value.permissionDiff.added).toEqual(["llm"]);
      expect(res.npmIncompatibleUpdate.value.permissionDiff.escalated).toBe(true);
    }
  });

  it("rejects npm SRI integrity mismatch and measures unpack + cold/warm validation latency", async () => {
    const files = makePomodoroFiles();
    const tgz = await buildTgzFromFiles(files, "package/");
    const zipBytes = await Effect.runPromise(zipEntries(files));

    const npmMetaUrl = "https://registry.npmjs.org/@alex/tock-tampered";
    const tarballUrl = "https://registry.npmjs.org/@alex/tock-tampered/-/1.0.0.tgz";
    const stub = makeStubHttpClient({
      [npmMetaUrl]: () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          name: "@alex/tock-tampered",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              version: "1.0.0",
              dist: {
                tarball: tarballUrl,
                integrity: `sha512-${Base64.encode(new Uint8Array(64))}`,
              },
            },
          },
        }),
      }),
      [tarballUrl]: () => ({
        status: 200,
        contentType: "application/octet-stream",
        body: tgz,
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const sriExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef("npm:@alex/tock-tampered");
      }).pipe(Effect.provide(testLayer)),
    );
    expectPackageInvalidCode(sriExit, "integrity_mismatch");

    const ITERATIONS = 10;
    const tgzStart = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await Effect.runPromise(unpackPackageArchive(tgz));
    }
    const tgzUnpackMs = (performance.now() - tgzStart) / ITERATIONS;

    const zipStart = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await Effect.runPromise(unpackPackageArchive(zipBytes));
    }
    const zipUnpackMs = (performance.now() - zipStart) / ITERATIONS;

    const { coldValidateMs, warmValidateMs } = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        const c0 = performance.now();
        const r1 = yield* validator.validate({ files });
        const coldValidateMs = performance.now() - c0;

        const w0 = performance.now();
        for (let i = 0; i < ITERATIONS; i++) {
          const r = yield* validator.validate({ files });
          expect(r.ok).toBe(true);
        }
        const warmValidateMs = (performance.now() - w0) / ITERATIONS;

        expect(r1.ok).toBe(true);
        return { coldValidateMs, warmValidateMs };
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    console.info(
      `[package-bench] tgzUnpack=${tgzUnpackMs.toFixed(2)}ms/op zipUnpack=${zipUnpackMs.toFixed(2)}ms/op coldValidate=${coldValidateMs.toFixed(2)}ms warmValidate=${warmValidateMs.toFixed(2)}ms/op`,
    );
    expect(tgzUnpackMs).toBeLessThan(1000);
    expect(zipUnpackMs).toBeLessThan(1000);
    expect(coldValidateMs).toBeLessThan(2000);
    expect(warmValidateMs).toBeLessThan(1000);
  });
});
