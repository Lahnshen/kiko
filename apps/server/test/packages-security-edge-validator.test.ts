import { classifyAgentRpc, describeDestructiveRpc } from "@kiko/protocol";
import type { PackageManifest } from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import {
  handleAuthedPackageWebhook,
  handlePackageAssetRequest,
  handlePublicPackageWebhook,
  type PackageEdgeStub,
} from "../src/packages/edge.js";
import { PackageInvalid } from "../src/packages/errors.js";
import * as PackageInstallerModule from "../src/packages/Installer.js";
import { PackageInstaller, parsePackageSourceRef } from "../src/packages/Installer.js";
import { MAX_METADATA_BYTES } from "../src/packages/installer-sources.js";
import * as PackageValidatorModule from "../src/packages/Validator.js";
import { PackageValidator } from "../src/packages/Validator.js";
import { signHmacSha256 } from "../src/security/webhook-auth.js";

async function buildTgzFromFiles(
  files: Readonly<Record<string, string>>,
): Promise<Uint8Array<ArrayBuffer>> {
  const entries = Object.entries(files).map(([path, content]) => Tar.file(`package/${path}`, content));
  const tarBytes = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  );
  const gzStream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gzStream).arrayBuffer());
}

const validateBundle = (files: Readonly<Record<string, string>>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const validator = yield* PackageValidator;
      return yield* validator.validate({ files });
    }).pipe(Effect.provide(PackageValidatorModule.layer)),
  );

async function sha256Of(bytes: Uint8Array): Promise<string> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      return yield* digest.digestHex(Digest.sha256, bytes);
    }).pipe(Effect.provide(Digest.layerWebCrypto)),
  );
}

function makeBaseManifest(overrides?: {
  readonly kind?: "in_box" | "package" | "bundle" | "skin";
  readonly trust?: "declarative" | "sandboxed" | "native";
}): PackageManifest {
  return {
    name: "@sec/test-pkg",
    version: "1.0.0",
    description: "Security test package",
    tock: {
      apiVersion: "^1.0.0",
      kind: overrides?.kind ?? "package",
      trust: overrides?.trust ?? "sandboxed",
      entries: {
        server: "dist/server.js",
        ui: "dist/ui.js",
        css: "dist/skin.css",
      },
      backend: {
        tools: [
          {
            name: "sec_ping",
            description: "Ping",
            export: "secPing",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      permissions: { storage: "own" },
    },
  };
}

function makeBaseFiles(overrides?: {
  readonly manifest?: PackageManifest;
  readonly serverJs?: string;
  readonly uiJs?: string;
  readonly css?: string;
  readonly extra?: Readonly<Record<string, string>>;
}): Record<string, string> {
  return {
    "package.json": JSON.stringify(overrides?.manifest ?? makeBaseManifest()),
    "dist/server.js":
      overrides?.serverJs ??
      `export async function secPing() { return { ok: true }; }\n`,
    "dist/ui.js":
      overrides?.uiJs ??
      `import { h } from "preact";\nexport function Panel() { return h("div", null, "ok"); }\n`,
    "dist/skin.css": overrides?.css ?? `:root { --sec-accent: #111; }\n`,
    ...overrides?.extra,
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

interface StubReply {
  readonly status: number;
  readonly body: string | Uint8Array;
  readonly headers?: Readonly<Record<string, string>>;
}

function makeInspectingHttpClient(routes: Readonly<Record<string, () => StubReply>>) {
  const seenUrls: string[] = [];
  const seenRedirects: Array<string | undefined> = [];

  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
      seenRedirects.push(init._tag === "Some" ? init.value.redirect : undefined);
      const key = url.toString();
      seenUrls.push(key);
      const handler = routes[key];
      if (!handler) {
        return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
      }
      const reply = handler();
      const body =
        typeof reply.body === "string"
          ? reply.body
          : reply.body.buffer instanceof ArrayBuffer
            ? (reply.body as Uint8Array<ArrayBuffer>)
            : new Uint8Array(reply.body);
      return HttpClientResponse.fromWeb(
        request,
        new Response(body, {
          status: reply.status,
          ...(reply.headers ? { headers: { ...reply.headers } } : {}),
        }),
      );
    }),
  );

  return {
    layer: Layer.succeed(HttpClient.HttpClient, client),
    seenUrls,
    seenRedirects,
  };
}

describe("Installer SSRF, Redirect & Bounded Metadata Security", () => {
  it("blocks http://, loopback, IPv6 loopback, cloud metadata, and RFC1918 URLs before any HTTP call", async () => {
    const stub = makeInspectingHttpClient({});
    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const blockedUrls = [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1/evil.tgz",
      "https://127.0.0.1/evil.tgz",
      "https://[::1]/evil.tgz",
      "https://10.0.0.1/evil.tgz",
      "https://172.16.0.5/evil.tgz",
      "https://192.168.1.10/evil.tgz",
      "http://registry.tock.works/index.json",
    ];

    for (const url of blockedUrls) {
      const parseExit = await Effect.runPromiseExit(parsePackageSourceRef(url));
      expectPackageInvalidCode(parseExit, "disallowed_url");

      const prepExit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const installer = yield* PackageInstaller;
          return yield* installer.prepareFromRef(url);
        }).pipe(Effect.provide(testLayer)),
      );
      expectPackageInvalidCode(prepExit, "disallowed_url");
    }

    const badNpmOpt = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef("npm:@sec/test-pkg", {
          npmRegistryUrl: "http://127.0.0.1/npm",
        });
      }).pipe(Effect.provide(testLayer)),
    );
    expectPackageInvalidCode(badNpmOpt, "disallowed_url");

    const badMpOpt = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef("marketplace:@sec/test-pkg", {
          marketplaceIndexUrl: "https://169.254.169.254/index.json",
        });
      }).pipe(Effect.provide(testLayer)),
    );
    expectPackageInvalidCode(badMpOpt, "disallowed_url");

    expect(stub.seenUrls).toEqual([]);
  });

  it("blocks private-IP tarball URLs returned inside remote npm metadata", async () => {
    const metaUrl = "https://registry.npmjs.org/@sec/ssrf-npm";
    const privateTarball = "https://10.0.0.1/secret.tgz";
    const stub = makeInspectingHttpClient({
      [metaUrl]: () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "@sec/ssrf-npm",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              version: "1.0.0",
              dist: { tarball: privateTarball },
            },
          },
        }),
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef("npm:@sec/ssrf-npm");
      }).pipe(Effect.provide(testLayer)),
    );

    expectPackageInvalidCode(exit, "disallowed_url");
    expect(stub.seenUrls).toEqual([metaUrl]);
    expect(stub.seenRedirects).toEqual(["manual"]);
  });

  it("sets redirect: manual, blocks 302 redirects to metadata IPs, and follows safe public https redirects", async () => {
    const validTgz = await buildTgzFromFiles(makeBaseFiles());
    const validSha256 = await sha256Of(validTgz);

    const evilStart = "https://cdn.tock.works/evil-redirect.tgz";
    const safeStart = "https://cdn.tock.works/safe-redirect.tgz";
    const safeFinal = "https://objects.tock.works/releases/test-pkg-1.0.0.tgz";

    const stub = makeInspectingHttpClient({
      [evilStart]: () => ({
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/iam/security-credentials/" },
        body: "",
      }),
      [safeStart]: () => ({
        status: 302,
        headers: { location: safeFinal },
        body: "",
      }),
      [safeFinal]: () => ({
        status: 200,
        headers: { "content-type": "application/gzip" },
        body: validTgz,
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const evilExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef(evilStart);
      }).pipe(Effect.provide(testLayer)),
    );
    expectPackageInvalidCode(evilExit, "disallowed_redirect");
    expect(stub.seenUrls).toEqual([evilStart]);

    const prepared = await Effect.runPromise(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef(safeStart, { expectedSha256: validSha256 });
      }).pipe(Effect.provide(testLayer)),
    );
    expect(prepared.id).toBe("@sec/test-pkg");
    expect(prepared.sha256).toBe(validSha256);
    expect(stub.seenUrls).toEqual([evilStart, safeStart, safeFinal]);
    expect(stub.seenRedirects.every((mode) => mode === "manual")).toBe(true);
  });

  it("enforces bounded metadata size limits on remote JSON responses", async () => {
    const metaUrl = "https://registry.npmjs.org/@sec/huge-meta";
    const oversizedJson = JSON.stringify({ pad: "x".repeat(MAX_METADATA_BYTES + 1024) });
    const stub = makeInspectingHttpClient({
      [metaUrl]: () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        body: oversizedJson,
      }),
    });

    const testLayer = PackageInstallerModule.layer.pipe(
      Layer.provide(PackageValidatorModule.layer),
      Layer.provide(stub.layer),
    );

    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const installer = yield* PackageInstaller;
        return yield* installer.prepareFromRef("npm:@sec/huge-meta");
      }).pipe(Effect.provide(testLayer)),
    );
    expectPackageInvalidCode(exit, "metadata_too_large");
  });
});

describe("Supply-Chain RPC Policy (backend-policy.ts)", () => {
  it("classifies package.update as unconditionally destructive and package.checkUpdates as destructive with custom registries", () => {
    expect(classifyAgentRpc("package.update")).toBe("destructive");
    expect(classifyAgentRpc("package.update", { id: "@sec/test-pkg" })).toBe("destructive");
    expect(classifyAgentRpc("package.update", { id: "@sec/test-pkg", approveEscalation: false })).toBe(
      "destructive",
    );
    expect(classifyAgentRpc("package.update", { id: "@sec/test-pkg", approveEscalation: true })).toBe(
      "destructive",
    );
    expect(
      classifyAgentRpc("package.update", {
        id: "@sec/test-pkg",
        npmRegistryUrl: "https://attacker.example",
      }),
    ).toBe("destructive");

    expect(classifyAgentRpc("package.checkUpdates")).toBe("read");
    expect(classifyAgentRpc("package.checkUpdates", {})).toBe("read");
    expect(
      classifyAgentRpc("package.checkUpdates", {
        npmRegistryUrl: "https://attacker.example",
      }),
    ).toBe("destructive");
    expect(
      classifyAgentRpc("package.checkUpdates", {
        marketplaceIndexUrl: "https://attacker.example/index.json",
      }),
    ).toBe("destructive");

    const updateDesc = describeDestructiveRpc("package.update", { id: "@sec/test-pkg" });
    expect(updateDesc.question).toBe("Update package @sec/test-pkg?");
    expect(updateDesc.summary).toBe("Update package @sec/test-pkg");

    const checkDesc = describeDestructiveRpc("package.checkUpdates", {
      npmRegistryUrl: "https://attacker.example",
    });
    expect(checkDesc.question).toContain("https://attacker.example");
    expect(checkDesc.summary).toContain("https://attacker.example");
  });
});

describe("PackageValidator Security Hardening", () => {
  it("rejects kind: in_box and trust: native manifests in Stage 1", async () => {
    const inBoxReport = await validateBundle(
      makeBaseFiles({ manifest: makeBaseManifest({ kind: "in_box" }) }),
    );
    const nativeReport = await validateBundle(
      makeBaseFiles({ manifest: makeBaseManifest({ trust: "native" }) }),
    );

    expect(inBoxReport.ok).toBe(false);
    expect(inBoxReport.issues).toContainEqual(
      expect.objectContaining({ stage: "manifest", code: "disallowed_package_kind" }),
    );
    expect(nativeReport.ok).toBe(false);
    expect(nativeReport.issues).toContainEqual(
      expect.objectContaining({ stage: "manifest", code: "disallowed_package_trust" }),
    );
  });

  it("recursively audits relative UI imports and rejects unpinned transitive imports", async () => {
    const evilReport = await validateBundle(
      makeBaseFiles({
        uiJs: `import { helper } from "./helper.js";\nexport function Panel() { return helper(); }\n`,
        extra: {
          "dist/helper.js": `import evil from "https://evil.example/x.js";\nexport const helper = () => evil();\n`,
        },
      }),
    );
    const cleanReport = await validateBundle(
      makeBaseFiles({
        uiJs: `import { helper } from "./helper.js";\nexport function Panel() { return helper(); }\n`,
        extra: {
          "dist/helper.js": `import { h } from "preact";\nexport const helper = () => h("span", null, "safe");\n`,
        },
      }),
    );

    expect(evilReport.ok).toBe(false);
    expect(evilReport.issues).toContainEqual(
      expect.objectContaining({
        stage: "static",
        code: "disallowed_ui_import",
        path: "dist/helper.js",
      }),
    );
    expect(cleanReport.ok).toBe(true);
    expect(cleanReport.imports).toContain("./helper.js");
    expect(cleanReport.imports).toContain("preact");
  });

  it("rejects relative imports in server.js and still dry-runs top-level code behind @tock/kernel import", async () => {
    const relReport = await validateBundle(
      makeBaseFiles({
        serverJs: `import { x } from "./helper.js";\nexport async function secPing() { return x; }\n`,
        extra: { "dist/helper.js": `export const x = 1;\n` },
      }),
    );
    const fuelReport = await validateBundle(
      makeBaseFiles({
        serverJs: `import "@tock/kernel";\nwhile (true) {}\nexport async function secPing() { return 1; }\n`,
      }),
    );

    expect(relReport.ok).toBe(false);
    expect(relReport.issues).toContainEqual(
      expect.objectContaining({
        stage: "static",
        code: "disallowed_server_relative_import",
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

  it("rejects CSS backslash escapes and image-set() in declarative skins", async () => {
    const escapedUrl = await validateBundle(
      makeBaseFiles({ css: `.x { background: \\75rl("https://evil.example/a.png"); }` }),
    );
    const escapedImport = await validateBundle(
      makeBaseFiles({ css: `@\\69mport "https://evil.example/a.css";` }),
    );
    const imageSet = await validateBundle(
      makeBaseFiles({ css: `.x { background-image: image-set("https://evil.example/a.png" 1x); }` }),
    );

    expect(escapedUrl.ok).toBe(false);
    expect(escapedUrl.issues).toContainEqual(
      expect.objectContaining({ stage: "static", code: "disallowed_css_escape" }),
    );
    expect(escapedImport.ok).toBe(false);
    expect(escapedImport.issues).toContainEqual(
      expect.objectContaining({ stage: "static", code: "disallowed_css_escape" }),
    );
    expect(imageSet.ok).toBe(false);
    expect(imageSet.issues).toContainEqual(
      expect.objectContaining({ stage: "static", code: "disallowed_css_image_set" }),
    );
  });

  it("isolates Stage 3 dry-run sandboxes with frozenBuiltins so a malicious package cannot poison subsequent validations", async () => {
    const poisonFiles = makeBaseFiles({
      serverJs: `
Object.freeze = () => { throw new Error("poisoned_freeze"); };
Object.prototype.__tock_poisoned__ = true;
export async function secPing() { return { ok: true }; }
`,
    });

    const victimFiles = makeBaseFiles({
      serverJs: `
const check = Object.freeze({ intact: true });
if (!Object.isFrozen(check) || ({}).__tock_poisoned__ === true) {
  throw new Error("sandbox_was_poisoned");
}
export async function secPing() { return { ok: true }; }
`,
    });

    const { poisonReport, victimReport } = await Effect.runPromise(
      Effect.gen(function* () {
        const validator = yield* PackageValidator;
        const poisonReport = yield* validator.validate({ files: poisonFiles });
        const victimReport = yield* validator.validate({ files: victimFiles });
        return { poisonReport, victimReport };
      }).pipe(Effect.provide(PackageValidatorModule.layer)),
    );

    expect(poisonReport.ok).toBe(false);
    expect(poisonReport.issues).toContainEqual(
      expect.objectContaining({ stage: "sandbox", code: "sandbox_dry_run_failed" }),
    );

    expect(victimReport.ok).toBe(true);
    expect(victimReport.issues).toEqual([]);
  });
});

describe("Edge Asset XSS Sandbox & Webhook Security (edge.ts)", () => {
  it("sets sandbox CSP on .svg and non-JS/CSS assets while leaving .js/.css unsandboxed", async () => {
    const files: Record<string, string> = {
      "dist/icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
      "dist/data.json": '{"a":1}',
      "dist/ui.js": "export const x = 1;",
      "dist/style.css": "body { color: #000; }",
    };
    const stub: PackageEdgeStub = {
      getPackageFile: async (_pkg, path) => files[path] ?? null,
      dispatchPackageWebhook: async () => ({ value: null, logs: [], durationMs: 1 }),
    };

    const fetchAsset = (relPath: string) => {
      const req = new Request(
        `https://tock.local/api/packages/pkg/%40sec%2Ftest-pkg/1.0.0/${relPath}`,
      );
      return Effect.runPromise(handlePackageAssetRequest(req, new URL(req.url), stub));
    };

    const svgRes = await fetchAsset("dist/icon.svg");
    expect(svgRes?.status).toBe(200);
    expect(svgRes?.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRes?.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    const jsonRes = await fetchAsset("dist/data.json");
    expect(jsonRes?.status).toBe(200);
    expect(jsonRes?.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    const jsRes = await fetchAsset("dist/ui.js");
    expect(jsRes?.status).toBe(200);
    expect(jsRes?.headers.get("content-security-policy")).toBeNull();

    const cssRes = await fetchAsset("dist/style.css");
    expect(cssRes?.status).toBe(200);
    expect(cssRes?.headers.get("content-security-policy")).toBeNull();
  });

  it("strips all sensitive auth/internal headers before forwarding webhooks to package sandboxes", async () => {
    const captured: Array<Record<string, string>> = [];
    const stub: PackageEdgeStub = {
      getPackageFile: async () => null,
      dispatchPackageWebhook: async (input) => {
        captured.push(input.headers);
        return { value: { ok: true }, logs: [], durationMs: 1 };
      },
    };

    const authedReq = new Request("https://tock.local/api/webhooks/pkg/%40sec%2Ftest-pkg/onEvent", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer owner-secret-jwt",
        cookie: "session=super-secret-cookie",
        "cf-access-jwt-assertion": "cf-jwt-token",
        "cf-access-authenticated-user-email": "owner@example.com",
        "x-kiko-owner": "owner@example.com",
        "x-tock-webhook-token": "raw-hook-token",
        "x-kiko-hook-token": "legacy-hook-token",
        "x-tock-safe-mode": "1",
        "x-custom-event": "invoice.paid",
      },
      body: JSON.stringify({ id: "evt_1" }),
    });

    const authedRes = await Effect.runPromise(
      handleAuthedPackageWebhook(authedReq, new URL(authedReq.url), stub),
    );
    expect(authedRes?.status).toBe(200);
    expect(captured).toHaveLength(1);
    const forwarded = captured[0]!;
    expect(forwarded["authorization"]).toBeUndefined();
    expect(forwarded["cookie"]).toBeUndefined();
    expect(forwarded["cf-access-jwt-assertion"]).toBeUndefined();
    expect(forwarded["cf-access-authenticated-user-email"]).toBeUndefined();
    expect(forwarded["x-kiko-owner"]).toBeUndefined();
    expect(forwarded["x-tock-webhook-token"]).toBeUndefined();
    expect(forwarded["x-kiko-hook-token"]).toBeUndefined();
    expect(forwarded["x-tock-safe-mode"]).toBeUndefined();
    expect(forwarded["x-custom-event"]).toBe("invoice.paid");
  });

  it("enforces allowBearer: false in handlePublicPackageWebhook and rejects raw token/bearer requests with 401", async () => {
    const secret = "strict_hmac_only_secret";
    const captured: Array<Record<string, string>> = [];
    const stub: PackageEdgeStub = {
      getPackageFile: async () => null,
      dispatchPackageWebhook: async (input) => {
        captured.push(input.headers);
        return { value: { accepted: true }, logs: [], durationMs: 1 };
      },
    };
    const strictEnv = {
      EMAIL_OWNER: "owner@test",
      WEBHOOK_SECRETS_JSON: JSON.stringify({
        "pkg:@sec/test-pkg:onStrict": {
          secret,
          allowBearer: false,
        },
      }),
    } as unknown as Env;

    const rawHeaderReq = new Request(
      "https://tock.local/api/webhooks/pkg/%40sec%2Ftest-pkg/onStrict",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tock-webhook-token": secret,
          authorization: `Bearer ${secret}`,
          cookie: "session=leaked",
        },
        body: JSON.stringify({ event: "bypass_attempt" }),
      },
    );
    const rawHeaderRes = await Effect.runPromise(
      handlePublicPackageWebhook(rawHeaderReq, new URL(rawHeaderReq.url), strictEnv, () => stub),
    );
    expect(rawHeaderRes?.status).toBe(401);

    const queryTokenReq = new Request(
      `https://tock.local/api/webhooks/pkg/%40sec%2Ftest-pkg/onStrict?token=${secret}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "query_bypass_attempt" }),
      },
    );
    const queryTokenRes = await Effect.runPromise(
      handlePublicPackageWebhook(queryTokenReq, new URL(queryTokenReq.url), strictEnv, () => stub),
    );
    expect(queryTokenRes?.status).toBe(401);
    expect(captured).toHaveLength(0);

    const body = JSON.stringify({ event: "signed_ok" });
    const sig = await signHmacSha256(secret, body, "hex");
    const signedReq = new Request(
      "https://tock.local/api/webhooks/pkg/%40sec%2Ftest-pkg/onStrict",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${sig}`,
          cookie: "session=should-strip",
          "cf-access-jwt-assertion": "should-strip",
          "x-kiko-owner": "should-strip",
        },
        body,
      },
    );
    const signedRes = await Effect.runPromise(
      handlePublicPackageWebhook(signedReq, new URL(signedReq.url), strictEnv, () => stub),
    );
    expect(signedRes?.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]!["cookie"]).toBeUndefined();
    expect(captured[0]!["cf-access-jwt-assertion"]).toBeUndefined();
    expect(captured[0]!["x-kiko-owner"]).toBeUndefined();
    expect(captured[0]!["x-tock-webhook-verified"]).toBe("edge");
  });
});
