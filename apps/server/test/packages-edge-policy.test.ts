import { env } from "cloudflare:test";
import {
  AGENT_EXPOSED_RPCS,
  classifyAgentRpc,
  describeDestructiveRpc,
} from "@kiko/protocol";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import type { TockDO } from "../src/do/index.js";
import { handleFileDownload } from "../src/http/files.js";
import {
  handlePackageAssetRequest,
  handlePublicPackageWebhook,
  isSafeModeRequest,
  isSafePackageAssetPath,
  MAX_PACKAGE_WEBHOOK_BYTES,
  SAFE_MODE_HEADER,
  withSafeModeHeader,
  type PackageEdgeStub,
} from "../src/packages/edge.js";
import { signHmacSha256 } from "../src/security/webhook-auth.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { connect } from "./support/rpc.js";

const testEnv = env as unknown as WorkerEnv;

async function buildTgzBase64(files: Record<string, string>): Promise<string> {
  const entries = Object.entries(files).map(([path, content]) => Tar.file(`package/${path}`, content));
  const tarBytes = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  );
  const gzStream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream("gzip"));
  const gzBytes = new Uint8Array(await new Response(gzStream).arrayBuffer());
  return Base64.encode(gzBytes);
}

const EDGE_TEST_MANIFEST = {
  name: "@test/edge-pkg",
  version: "1.2.3",
  description: "Package for W8 edge, diagnostics, and webhook tests",
  tock: {
    apiVersion: "^1.0.0",
    kind: "package",
    trust: "sandboxed",
    entries: {
      ui: "./dist/ui.js",
      server: "./dist/server.js",
    },
    backend: {
      webhooks: ["onStripe", "onPing"],
    },
    permissions: {
      storage: "own",
      webhooks: true,
    },
  },
};

const EDGE_TEST_SERVER_JS = `
export async function ping(args) {
  return { pong: true, echo: args && args.echo ? args.echo : null };
}

export async function boom() {
  throw new Error("intentional_boom");
}

export async function onStripe(args) {
  return {
    method: args.method,
    verified: args.headers && args.headers["x-tock-webhook-verified"] || null,
    leakedToken: args.headers && args.headers["x-tock-webhook-token"] || null,
    body: args.body,
  };
}

export async function onPing(args) {
  return { ok: true, method: args.method, body: args.body };
}
`;

async function installEdgeTestPackage(owner: string) {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));
  const tgzB64 = await buildTgzBase64({
    "package.json": JSON.stringify(EDGE_TEST_MANIFEST),
    "dist/server.js": EDGE_TEST_SERVER_JS,
    "dist/ui.js": "export const ui = () => 'hello';",
    "dist/mod.mjs": "export const mjs = 1;",
    "dist/style.css": "body { color: #111; }",
    "dist/meta.json": JSON.stringify({ hello: "world" }),
    "dist/icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    "dist/pixel.png": "PNGDATA",
    "dist/photo.jpg": "JPGDATA",
    "dist/thumb.webp": "WEBPDATA",
    "dist/font.woff2": "WOFF2DATA",
    "dist/readme.txt": "plain text asset",
  });
  const res = (await stub.request("package.upload", {
    filename: "edge-pkg-1.2.3.tgz",
    contentBase64: tgzB64,
    approvePermissions: true,
  })) as { readonly validation: { readonly ok: boolean } };
  expect(res.validation.ok).toBe(true);
  return stub;
}

describe("W8 Agent Autonomy Policy (all 18 package.* RPCs)", () => {
  it("classifies all 18 package.* RPCs accurately as read, write, or destructive", () => {
    const exposedPackageRpcs = AGENT_EXPOSED_RPCS.filter((tag) => tag.startsWith("package.")).sort();
    expect(exposedPackageRpcs).toEqual([
      "package.actors",
      "package.call",
      "package.checkUpdates",
      "package.deletePatch",
      "package.diagnostics",
      "package.get",
      "package.install",
      "package.list",
      "package.patch",
      "package.resetCircuit",
      "package.resolve",
      "package.rollback",
      "package.stateGet",
      "package.statePatch",
      "package.toggle",
      "package.uninstall",
      "package.update",
      "package.upload",
    ]);
    expect(exposedPackageRpcs).toHaveLength(18);

    const readRpcs = [
      "package.list",
      "package.get",
      "package.resolve",
      "package.stateGet",
      "package.actors",
      "package.checkUpdates",
      "package.diagnostics",
    ] as const;
    for (const tag of readRpcs) {
      expect(classifyAgentRpc(tag), `${tag} should be read`).toBe("read");
    }

    const writeRpcs = [
      "package.toggle",
      "package.patch",
      "package.deletePatch",
      "package.statePatch",
      "package.call",
      "package.rollback",
      "package.resetCircuit",
    ] as const;
    for (const tag of writeRpcs) {
      expect(classifyAgentRpc(tag), `${tag} should be write`).toBe("write");
    }

    // package.update is unconditionally destructive to prevent silent supply-chain replacement
    expect(classifyAgentRpc("package.update")).toBe("destructive");
    expect(classifyAgentRpc("package.update", { id: "@test/edge-pkg", approveEscalation: false })).toBe("destructive");
    expect(classifyAgentRpc("package.update", { id: "@test/edge-pkg", approveEscalation: true })).toBe("destructive");

    // Installing, uploading, and uninstalling external packages require owner approval
    expect(classifyAgentRpc("package.uninstall", { id: "@test/edge-pkg" })).toBe("destructive");
    expect(classifyAgentRpc("package.install")).toBe("destructive");
    expect(classifyAgentRpc("package.install", { ref: "npm:@test/edge-pkg", approvePermissions: true })).toBe(
      "destructive",
    );
    expect(classifyAgentRpc("package.upload")).toBe("destructive");
    expect(classifyAgentRpc("package.upload", { filename: "edge.tgz", approvePermissions: true })).toBe("destructive");
  });

  it("produces clear 1-line ApprovalDock descriptions for destructive package RPCs", () => {
    const installDesc = describeDestructiveRpc("package.install", {
      ref: "npm:@alex/tock-pomodoro",
      approvePermissions: true,
    });
    expect(installDesc.question).toContain("npm:@alex/tock-pomodoro");
    expect(installDesc.summary).toContain("npm:@alex/tock-pomodoro");
    expect(installDesc.summary).toContain("approving permissions");

    const uploadDesc = describeDestructiveRpc("package.upload", {
      filename: "pomodoro-1.0.0.tgz",
      contentBase64: "AAAA",
      approvePermissions: true,
    });
    expect(uploadDesc.question).toContain("pomodoro-1.0.0.tgz");
    expect(uploadDesc.summary).toContain("pomodoro-1.0.0.tgz");
    expect(uploadDesc.summary).not.toContain("AAAA");

    const updateDesc = describeDestructiveRpc("package.update", {
      id: "@alex/tock-pomodoro",
      approveEscalation: true,
    });
    expect(updateDesc.question).toContain("@alex/tock-pomodoro");
    expect(updateDesc.summary).toContain("escalated permissions");

    const uninstallDesc = describeDestructiveRpc("package.uninstall", {
      id: "@alex/tock-pomodoro",
    });
    expect(uninstallDesc.question).toContain("@alex/tock-pomodoro");
    expect(uninstallDesc.summary).toContain("@alex/tock-pomodoro");
  });
});

describe("W8 Diagnostics & Circuit Breaker RPCs (Real TockDO)", () => {
  it("reports diagnostics, tracks circuit-breaker trip on 3 consecutive faults, and resets cleanly", async () => {
    const owner = "w8-diag-circuit@test";
    await installEdgeTestPackage(owner);
    const kiko = await connect(owner);

    try {
      const initial = (await kiko.call("package.diagnostics", { id: "@test/edge-pkg" })) as {
        readonly packageId: string;
        readonly activeVersion: string;
        readonly previousVersion: string | null;
        readonly enabled: boolean;
        readonly trust: string;
        readonly failureCount: number;
        readonly lastError: string | null;
        readonly circuit: { readonly status: string; readonly packageId: string };
        readonly actors: readonly unknown[];
        readonly grantedPermissions: { readonly webhooks?: boolean };
      };
      expect(initial.packageId).toBe("@test/edge-pkg");
      expect(initial.activeVersion).toBe("1.2.3");
      expect(initial.previousVersion).toBeNull();
      expect(initial.enabled).toBe(true);
      expect(initial.trust).toBe("sandboxed");
      expect(initial.failureCount).toBe(0);
      expect(initial.lastError).toBeNull();
      expect(initial.circuit.status).toBe("closed");
      expect(initial.actors).toEqual([]);
      expect(initial.grantedPermissions.webhooks).toBe(true);

      // Unknown package fails cleanly with PackageNotFound
      const missingDiag = await kiko.fails("package.diagnostics", { id: "@missing/pkg" });
      expect(missingDiag.message).toMatch(/package_not_found/);
      const missingReset = await kiko.fails("package.resetCircuit", { id: "@missing/pkg" });
      expect(missingReset.message).toMatch(/package_not_found/);

      // Trip the circuit breaker with 3 consecutive sandbox faults
      for (let i = 0; i < 3; i += 1) {
        const err = await kiko.fails("package.call", { id: "@test/edge-pkg", action: "boom" });
        expect(err.message).toMatch(/intentional_boom/);
      }

      const tripped = (await kiko.call("package.diagnostics", { id: "@test/edge-pkg" })) as {
        readonly failureCount: number;
        readonly lastError: string | null;
        readonly circuit: { readonly status: string; readonly retryAfterMs?: number };
      };
      expect(tripped.failureCount).toBeGreaterThanOrEqual(3);
      expect(tripped.lastError).toContain("intentional_boom");
      expect(tripped.circuit.status).toBe("open");
      expect(tripped.circuit.retryAfterMs).toBeGreaterThan(0);

      // Reset circuit breaker + persisted failures
      const reset = (await kiko.call("package.resetCircuit", { id: "@test/edge-pkg" })) as {
        readonly ok: boolean;
        readonly packageId: string;
        readonly circuit: { readonly status: string };
      };
      expect(reset).toEqual({
        ok: true,
        packageId: "@test/edge-pkg",
        circuit: { status: "closed", packageId: "@test/edge-pkg" },
      });

      const recovered = (await kiko.call("package.diagnostics", { id: "@test/edge-pkg" })) as {
        readonly failureCount: number;
        readonly lastError: string | null;
        readonly circuit: { readonly status: string };
      };
      expect(recovered.failureCount).toBe(0);
      expect(recovered.lastError).toBeNull();
      expect(recovered.circuit.status).toBe("closed");

      // Package executes normally again after reset
      const ping = (await kiko.call("package.call", {
        id: "@test/edge-pkg",
        action: "ping",
        args: { echo: "recovered" },
      })) as { readonly value: { readonly pong: boolean; readonly echo: string } };
      expect(ping.value).toEqual({ pong: true, echo: "recovered" });
    } finally {
      kiko.close();
    }
  });
});

describe("W8 Hardened Edge Asset Delivery (/api/packages/pkg/:id/:ver/*)", () => {
  it("maps MIME types accurately, returns weak ETag + 304 Not Modified, rejects traversal, and 404s unknown files", async () => {
    const owner = "w8-assets@test";
    await installEdgeTestPackage(owner);

    const mimeCases: readonly [string, string][] = [
      ["dist/ui.js", "application/javascript; charset=utf-8"],
      ["dist/mod.mjs", "application/javascript; charset=utf-8"],
      ["dist/style.css", "text/css; charset=utf-8"],
      ["dist/meta.json", "application/json; charset=utf-8"],
      ["dist/icon.svg", "image/svg+xml"],
      ["dist/pixel.png", "image/png"],
      ["dist/photo.jpg", "image/jpeg"],
      ["dist/thumb.webp", "image/webp"],
      ["dist/font.woff2", "font/woff2"],
      ["dist/readme.txt", "text/plain; charset=utf-8"],
    ];

    for (const [relPath, expectedMime] of mimeCases) {
      const res = await worker.fetch(
        new Request(`https://tock.local/api/packages/pkg/%40test%2Fedge-pkg/1.2.3/${relPath}`, {
          headers: { "x-kiko-owner": owner },
        }),
        testEnv,
      );
      expect(res.status, relPath).toBe(200);
      expect(res.headers.get("content-type"), relPath).toBe(expectedMime);
      expect(res.headers.get("cache-control"), relPath).toBe("private, max-age=31536000, immutable");
      expect(res.headers.get("x-content-type-options"), relPath).toBe("nosniff");
      expect(res.headers.get("etag"), relPath).toMatch(/^W\/"1\.2\.3-\d+-[0-9a-f]{16}"$/);
    }

    // ETag + If-None-Match -> 304 Not Modified
    const first = await worker.fetch(
      new Request("https://tock.local/api/packages/pkg/%40test%2Fedge-pkg/1.2.3/dist/ui.js", {
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();

    const notModified = await worker.fetch(
      new Request("https://tock.local/api/packages/pkg/%40test%2Fedge-pkg/1.2.3/dist/ui.js", {
        headers: { "x-kiko-owner": owner, "if-none-match": etag },
      }),
      testEnv,
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe(etag);
    expect(await notModified.text()).toBe("");

    // HEAD returns 200 with empty body
    const headRes = await worker.fetch(
      new Request("https://tock.local/api/packages/pkg/%40test%2Fedge-pkg/1.2.3/dist/ui.js", {
        method: "HEAD",
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    // Traversal, NUL bytes, leading slash, and backslashes -> 400
    expect(isSafePackageAssetPath("dist/ui.js")).toBe(true);
    expect(isSafePackageAssetPath("../secret.js")).toBe(false);
    expect(isSafePackageAssetPath("dist/../secret.js")).toBe(false);
    expect(isSafePackageAssetPath("/etc/passwd")).toBe(false);
    expect(isSafePackageAssetPath("dist/ui.js\0.png")).toBe(false);
    expect(isSafePackageAssetPath("dist\\ui.js")).toBe(false);

    const badPaths = [
      "%2e%2e%2fsecret.js",
      "dist/..%2fsecret.js",
      "%2fetc/passwd",
      "dist/ui.js%00.png",
      "dist%5cui.js",
    ];
    for (const badPath of badPaths) {
      const res = await worker.fetch(
        new Request(`https://tock.local/api/packages/pkg/%40test%2Fedge-pkg/1.2.3/${badPath}`, {
          headers: { "x-kiko-owner": owner },
        }),
        testEnv,
      );
      expect(res.status, badPath).toBe(400);
    }

    // Unknown file -> 404
    const missing = await worker.fetch(
      new Request("https://tock.local/api/packages/pkg/%40test%2Fedge-pkg/1.2.3/dist/missing.js", {
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    expect(missing.status).toBe(404);
  });
});

describe("W8 External & Authenticated Package Webhooks (/api/webhooks/pkg/:id/:hook)", () => {
  it("dispatches valid POST, rejects disabled package, rejects undeclared hook, and caps oversized body at 413", async () => {
    const owner = "w8-webhooks-authed@test";
    const stub = await installEdgeTestPackage(owner);

    // 1. Valid authenticated POST
    const okRes = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kiko-owner": owner },
        body: JSON.stringify({ event: "invoice.paid" }),
      }),
      testEnv,
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      readonly ok: boolean;
      readonly value: { readonly ok: boolean; readonly body: { readonly event: string } };
    };
    expect(okJson.ok).toBe(true);
    expect(okJson.value.body.event).toBe("invoice.paid");

    // 2. Undeclared hook -> 404
    const undeclaredRes = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/unknownHook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kiko-owner": owner },
        body: JSON.stringify({}),
      }),
      testEnv,
    );
    expect(undeclaredRes.status).toBe(404);

    // 3. Disabled package -> 403
    await stub.request("package.toggle", { id: "@test/edge-pkg", enabled: false });
    const disabledRes = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kiko-owner": owner },
        body: JSON.stringify({}),
      }),
      testEnv,
    );
    expect(disabledRes.status).toBe(403);
    await stub.request("package.toggle", { id: "@test/edge-pkg", enabled: true });

    // 4. Oversized body (> 256 KiB) -> 413
    const hugeBody = "x".repeat(MAX_PACKAGE_WEBHOOK_BYTES + 128);
    const tooLargeRes = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing", {
        method: "POST",
        headers: { "content-type": "text/plain", "x-kiko-owner": owner },
        body: hugeBody,
      }),
      testEnv,
    );
    expect(tooLargeRes.status).toBe(413);
  });

  it("verifies public external signed & token webhooks in constant time and fails closed without a secret", async () => {
    const owner = "w8-webhooks-public@test";
    await installEdgeTestPackage(owner);

    const secret = "whsec_tock_super_secret_token_123";
    const lockedEnv: WorkerEnv = {
      ...testEnv,
      DEV_ALLOW_ANON: "0",
      EMAIL_OWNER: owner,
      KIKO_ACCESS_KEY: "owner-only-access-key",
      WEBHOOK_SECRETS_JSON: JSON.stringify({
        "pkg:@test/edge-pkg:webhook_secret": secret,
      }),
    };

    // 1. Header token (x-tock-webhook-token) succeeds without owner auth & strips raw token
    const headerOk = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onStripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tock-webhook-token": secret,
        },
        body: JSON.stringify({ type: "charge.succeeded" }),
      }),
      lockedEnv,
    );
    expect(headerOk.status).toBe(200);
    const headerBody = (await headerOk.json()) as {
      readonly ok: boolean;
      readonly value: {
        readonly verified: string | null;
        readonly leakedToken: string | null;
        readonly body: { readonly type: string };
      };
    };
    expect(headerBody.ok).toBe(true);
    expect(headerBody.value.verified).toBe("edge");
    expect(headerBody.value.leakedToken).toBeNull();
    expect(headerBody.value.body.type).toBe("charge.succeeded");

    // 2. Query ?token= works on match and 401s on wrong token
    const queryOk = await worker.fetch(
      new Request(`https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing?token=${secret}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "telegram" }),
      }),
      lockedEnv,
    );
    expect(queryOk.status).toBe(200);

    const badToken = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing?token=wrong-secret", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      lockedEnv,
    );
    expect(badToken.status).toBe(401);

    // 3. GitHub-style HMAC signature (x-hub-signature-256)
    const rawPayload = JSON.stringify({ action: "opened" });
    const sig = await signHmacSha256(secret, rawPayload, "hex");
    const hmacOk = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onStripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${sig}`,
        },
        body: rawPayload,
      }),
      lockedEnv,
    );
    expect(hmacOk.status).toBe(200);

    const hmacBad = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onStripe", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": "sha256=deadbeef",
        },
        body: rawPayload,
      }),
      lockedEnv,
    );
    expect(hmacBad.status).toBe(401);

    // 4. Fails closed when no webhook secret is configured
    const unconfiguredEnv: WorkerEnv = {
      ...testEnv,
      DEV_ALLOW_ANON: "0",
      EMAIL_OWNER: owner,
      KIKO_ACCESS_KEY: "owner-only-access-key",
      WEBHOOK_SECRETS_JSON: undefined,
      WEBHOOK_EDGE_SECRET: undefined,
    };
    const closedRes = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tock-webhook-token": "anything",
        },
        body: JSON.stringify({}),
      }),
      unconfiguredEnv,
    );
    expect(closedRes.status).toBe(401);

    // 5. Custom resolveSecret callback (Vault lookup path) verifies in constant time
    const vaultSecret = "vault_secret_xyz";
    const vaultReq = new Request("https://tock.local/api/webhooks/pkg/%40test%2Fedge-pkg/onPing", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tock-webhook-token": vaultSecret,
      },
      body: JSON.stringify({ via: "vault" }),
    });
    const vaultRes = await Effect.runPromise(
      handlePublicPackageWebhook(
        vaultReq,
        new URL(vaultReq.url),
        unconfiguredEnv,
        (resolvedOwner) => testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(resolvedOwner)),
        { resolveSecret: async () => vaultSecret },
      ),
    );
    expect(vaultRes?.status).toBe(200);
  });
});

describe("W8 Safe Mode detection & header propagation", () => {
  it("detects ?safe=1 and x-tock-safe-mode: 1 while ignoring normal requests", async () => {
    const queryReq = new Request("https://tock.local/ws?safe=1");
    expect(isSafeModeRequest(queryReq, new URL(queryReq.url))).toBe(true);

    const propagated = withSafeModeHeader(queryReq, new URL(queryReq.url));
    expect(propagated.headers.get(SAFE_MODE_HEADER)).toBe("1");

    const headerReq = new Request("https://tock.local/api/status", {
      headers: { "x-tock-safe-mode": "1" },
    });
    expect(isSafeModeRequest(headerReq, new URL(headerReq.url))).toBe(true);

    const normalReq = new Request("https://tock.local/api/status");
    expect(isSafeModeRequest(normalReq, new URL(normalReq.url))).toBe(false);
    expect(withSafeModeHeader(normalReq, new URL(normalReq.url))).toBe(normalReq);

    const falseFlagReq = new Request("https://tock.local/api/status?safe=0", {
      headers: { "x-tock-safe-mode": "0" },
    });
    expect(isSafeModeRequest(falseFlagReq, new URL(falseFlagReq.url))).toBe(false);

    // End-to-end Worker response echoes x-tock-safe-mode: 1 when ?safe=1 is present
    const owner = "w8-safe-mode@test";
    const safeApiRes = await worker.fetch(
      new Request("https://tock.local/api/status?safe=1", {
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    expect(safeApiRes.status).toBe(200);
    expect(safeApiRes.headers.get(SAFE_MODE_HEADER)).toBe("1");

    const normalApiRes = await worker.fetch(
      new Request("https://tock.local/api/status", {
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    expect(normalApiRes.status).toBe(200);
    expect(normalApiRes.headers.get(SAFE_MODE_HEADER)).toBeNull();
  });
});

describe("W10 Edge asset and file metadata caching", () => {
  it("serves package assets from caches.default per owner with 0 DO wakes and 304 on cached ETag", async () => {
    const makeStub = (owner: string, fileContent: string) => {
      let calls = 0;
      const stub = {
        id: { name: owner },
        getPackageFile: async (_pkgId: string, path: string) => {
          calls += 1;
          return path === "dist/ui.js" ? fileContent : null;
        },
        dispatchPackageWebhook: async () => ({ value: null, logs: [], durationMs: 1 }),
      };
      return { stub: stub as unknown as PackageEdgeStub, calls: () => calls };
    };
    const assetUrl = "https://tock.local/api/packages/pkg/%40test%2Fcache-pkg/9.9.9/dist/ui.js";
    const ownerA = makeStub("w10-pkg-cache-owner-a@test", "console.log('a');");
    const ownerB = makeStub("w10-pkg-cache-owner-b@test", "console.log('b');");

    const fetchAsset = (stub: PackageEdgeStub, headers: Record<string, string> = {}, method = "GET") => {
      const req = new Request(assetUrl, { method, headers });
      return Effect.runPromise(handlePackageAssetRequest(req, new URL(req.url), stub));
    };

    const first = await fetchAsset(ownerA.stub);
    expect(first?.status).toBe(200);
    expect(first?.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(first?.headers.get("etag")).toMatch(/^W\/"9\.9\.9-\d+-[0-9a-f]{16}"$/);
    expect(await first?.text()).toBe("console.log('a');");
    expect(ownerA.calls()).toBe(1);

    const etag = first!.headers.get("etag")!;
    const second = await fetchAsset(ownerA.stub);
    expect(second?.status).toBe(200);
    expect(second?.headers.get("etag")).toBe(etag);
    expect(second?.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(second?.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(await second?.text()).toBe("console.log('a');");
    expect(ownerA.calls()).toBe(1);

    const notModified = await fetchAsset(ownerA.stub, { "if-none-match": etag });
    expect(notModified?.status).toBe(304);
    expect(notModified?.headers.get("etag")).toBe(etag);
    expect(await notModified?.text()).toBe("");
    expect(ownerA.calls()).toBe(1);

    const head = await fetchAsset(ownerA.stub, {}, "HEAD");
    expect(head?.status).toBe(200);
    expect(head?.headers.get("etag")).toBe(etag);
    expect(await head?.text()).toBe("");
    expect(ownerA.calls()).toBe(1);

    // Same package/version/path for another owner must not reuse owner A's cache entry.
    const other = await fetchAsset(ownerB.stub);
    expect(other?.status).toBe(200);
    expect(await other?.text()).toBe("console.log('b');");
    expect(ownerB.calls()).toBe(1);
  });

  it("caches immutable R2 file metadata per owner so repeat downloads avoid DO wakes, while inline files still hit the DO", async () => {
    const owner = "w10-file-meta-cache-owner@test";
    const fileId = "w10-file-meta-cache-id";
    const r2Key = `files/${fileId}/notes.txt`;
    const bytes = new TextEncoder().encode("cached r2 bytes");
    const r2GetCalls: string[] = [];
    const r2 = {
      get: async (key: string) => {
        r2GetCalls.push(key);
        if (key !== r2Key) return null;
        return { body: new Response(bytes).body };
      },
    } as unknown as R2Bucket;
    const meta = {
      id: fileId,
      name: "notes.txt",
      mime: "text/plain",
      size: bytes.byteLength,
      storageKind: "r2" as const,
      sessionId: null,
      createdAt: 1,
    };
    let metaCalls = 0;
    const stub = {
      id: { name: owner },
      getFileMetaOrInline: async (id: string) => {
        metaCalls += 1;
        return id === fileId ? { kind: "r2" as const, meta, r2Key } : null;
      },
      getFile: async () => {
        throw new Error("unexpected DO getFile call for cached R2 file");
      },
    } as unknown as DurableObjectStub<TockDO>;
    const fileEnv = { ...testEnv, FILES: r2 } as WorkerEnv;
    const download = () =>
      Effect.runPromise(
        handleFileDownload(new Request(`https://tock.local/api/files/${fileId}`), fileId, fileEnv, stub),
      );

    const first = await download();
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("cached r2 bytes");
    expect(metaCalls).toBe(1);
    expect(r2GetCalls).toEqual([r2Key]);

    const second = await download();
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("cached r2 bytes");
    expect(metaCalls).toBe(1);
    expect(r2GetCalls).toEqual([r2Key, r2Key]);

    // Inline files are not cached by the metadata cache.
    const inlineId = "w10-file-inline-id";
    let inlineCalls = 0;
    const inlineStub = {
      id: { name: owner },
      getFileMetaOrInline: async () => {
        inlineCalls += 1;
        return {
          kind: "inline" as const,
          meta: { ...meta, id: inlineId },
          bytes: new TextEncoder().encode("inline"),
        };
      },
    } as unknown as DurableObjectStub<TockDO>;
    const inlineUrl = `https://tock.local/api/files/${inlineId}`;
    const inlineFirst = await Effect.runPromise(
      handleFileDownload(new Request(inlineUrl), inlineId, fileEnv, inlineStub),
    );
    const inlineSecond = await Effect.runPromise(
      handleFileDownload(new Request(inlineUrl), inlineId, fileEnv, inlineStub),
    );
    expect(await inlineFirst.text()).toBe("inline");
    expect(await inlineSecond.text()).toBe("inline");
    expect(inlineCalls).toBe(2);
  });
});
