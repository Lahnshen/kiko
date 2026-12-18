import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlPlaneEnv } from "../src/env";
import * as Effect from "effect/Effect";
import * as Backends from "../src/Backends";
import * as Gateway from "../src/Gateway";
import worker from "../src/index";
import { controlRuntime } from "../src/runtime";
import { API_TOKEN } from "./fake-outbound";
import { clerkToken, connect, control, deployEvents, driveUntil, fake, job, jobStub, migrate, parkJobs, storedKey, testEnv } from "./harness";

beforeAll(migrate);

const backendAs = (token: string) =>
  worker.fetch(new Request("https://app.kiko.works/api/control/backend", { headers: { authorization: `Bearer ${token}` } }), testEnv);

beforeEach(async () => {
  await fake({ reset: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await parkJobs();
});

describe("C5 connect job", () => {
  it("returns 202 with a job id at once and finishes the deploy as a job, after DNS resolves", async () => {
    await fake({ nxdomainAnswers: 2 });
    const { res, ms, body } = await connect("user_fresh", "code-fresh");
    expect(res.status).toBe(202);
    expect(body.jobId).toMatch(/^[0-9a-f]{32}$/);
    expect(ms).toBeLessThan(15_000);

    const { current, seen } = await driveUntil("user_fresh", body.jobId, ["done", "failed"]);
    expect(current.state).toBe("done");
    expect(seen).toContain("verifying_reachability/dns_pending");
    expect(current.backend).toMatchObject({ backendOrigin: "https://yuki.fake-sub.workers.dev", deployedVersion: "0.3.0" });
    expect(current.backend).not.toHaveProperty("accessKey");
    expect(await storedKey("user_fresh")).toMatch(/^[0-9a-f]{64}$/);

    const calls = await fake();
    expect(calls.exchanges["code-fresh"]).toBe(1);
    expect(calls.uploads).toEqual([
      expect.objectContaining({ worker: "yuki", fresh: true, bindings: expect.arrayContaining(["KIKO_ACCESS_KEY", "VAULT_MASTER_KEY"]) }),
    ]);
    expect(calls.deletes).toBe(0);

    const backend = (await (await control("user_fresh", "/api/control/backend")).json()) as { connected: boolean; backend: object };
    expect(backend.connected).toBe(true);
    expect(backend.backend).not.toHaveProperty("accessKey");
  });

  it("spends the OAuth code once: a repeated POST returns the same job", async () => {
    const first = await connect("user_repeat", "code-repeat");
    const second = await connect("user_repeat", "code-repeat");
    expect(second.res.status).toBe(202);
    expect(second.body.jobId).toBe(first.body.jobId);
    await driveUntil("user_repeat", first.body.jobId, ["done"]);
    expect((await fake()).exchanges["code-repeat"]).toBe(1);
  });

  it("waits in choose_account for a multi-account login and continues after the pick", async () => {
    await fake({ accounts: 2 });
    const { body } = await connect("user_multi", "code-multi");
    const { current } = await driveUntil("user_multi", body.jobId, ["choose_account"]);
    expect(current.accounts?.map((a) => a.id)).toEqual(["acct1aaaaaaaa", "acct2aaaaaaaa"]);
    const picked = await control("user_multi", `/api/control/jobs/${body.jobId}/account`, {
      method: "POST",
      body: JSON.stringify({ accountId: "acct2aaaaaaaa" }),
    });
    expect(picked.status).toBe(200);
    expect((await driveUntil("user_multi", body.jobId, ["done"])).current.state).toBe("done");
  });

  it("expires abandoned account choices and their stored grant", async () => {
    await fake({ accounts: 2 });
    const { body } = await connect("user_abandoned", "code-abandoned");
    await driveUntil("user_abandoned", body.jobId, ["choose_account"]);
    const stub = jobStub(body.jobId);
    await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get<{ updatedAt: number }>("job"))!;
      expect(await state.storage.getAlarm()).toBeGreaterThan(stored.updatedAt);
      await state.storage.put("job", { ...stored, updatedAt: stored.updatedAt - 25 * 60 * 60_000 });
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get("secrets")).toBeUndefined();
      expect(await state.storage.get("job")).toBeUndefined();
    });
  });

  it("never deletes an existing Worker: a Durable Object class clash fails with a user fault and resumes on retry", async () => {
    await fake({ workerExists: true, uploadError: "Cannot apply new-class migration to class 'OwnerDO' (code 10064)" });
    const { body } = await connect("user_clash", "code-clash");
    const failed = (await driveUntil("user_clash", body.jobId, ["failed"])).current;
    expect(failed.step).toBe("uploading");
    expect(failed.error).toMatchObject({ fault: "user" });
    expect(failed.error?.message).toContain("Rename or delete it");
    expect((await fake()).deletes).toBe(0);

    await fake({ uploadError: null });
    const retried = await control("user_clash", `/api/control/jobs/${body.jobId}/retry`, { method: "POST" });
    expect(retried.status).toBe(200);
    expect((await driveUntil("user_clash", body.jobId, ["done"])).current.state).toBe("done");
    const calls = await fake();
    expect(calls.exchanges["code-clash"]).toBe(1);
    expect(calls.uploads).toEqual([expect.objectContaining({ worker: "yuki", fresh: false })]);
    expect(calls.deletes).toBe(0);
  });

  it("shows a job only to the user who started it", async () => {
    const { body } = await connect("user_owner", "code-owner");
    expect((await control("user_other", `/api/control/jobs/${body.jobId}`)).status).toBe(404);
  });

  it("refuses requests without a valid Clerk token", async () => {
    const res = await worker.fetch(new Request("https://app.kiko.works/api/control/backend"), testEnv);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "missing_clerk_token" });
  });

  it("refuses a token Clerk did not sign", async () => {
    const { privateKey } = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const forged = JSON.stringify({ ...(await crypto.subtle.exportKey("jwk", privateKey)), kid: "test-kid" });
    const res = await backendAs(await clerkToken("user_forged", forged));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "invalid_clerk_token" });
  });

  it("accepts a key Clerk rotated in once the unknown-key cooldown has passed", async () => {
    const startsAt = Date.now() + 2 * 60 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(startsAt);
    expect((await backendAs(await clerkToken("user_rotation"))).status).toBe(200);
    await fake({ clerkRotated: true });
    now.mockReturnValue(startsAt + 1_000);
    expect((await backendAs(await clerkToken("user_rotation", testEnv.TEST_CLERK_ROTATED_PRIVATE_JWK))).status).toBe(401);
    now.mockReturnValue(startsAt + 31_000);
    expect((await backendAs(await clerkToken("user_rotation", testEnv.TEST_CLERK_ROTATED_PRIVATE_JWK))).status).toBe(200);
  });

  it("refuses at once while Clerk's keys were just unreachable, and asks Clerk again after the cooldown", async () => {
    const clerkDown = { ...testEnv, CLERK_JWKS_URL: "https://clerk-down.test/.well-known/jwks.json" };
    const startsAt = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(startsAt);
    const statusAt = async (at: number) => {
      now.mockReturnValue(at);
      return (await control("user_outage", "/api/control/backend", {}, clerkDown)).status;
    };
    expect([await statusAt(startsAt), await statusAt(startsAt + 1_000)]).toEqual([503, 503]);
    expect((await fake()).clerkOutageFetches).toBe(1);
    expect(await statusAt(startsAt + 31_000)).toBe(503);
    expect((await fake()).clerkOutageFetches).toBe(2);
  });

  it("accepts a RUM batch without auth, a pre-gateway build's included, and refuses malformed ones", async () => {
    const post = (body: unknown) =>
      worker.fetch(new Request("https://app.kiko.works/api/control/rum", { method: "POST", body: JSON.stringify(body) }), testEnv);
    const ok = await post({
      buildId: "b1",
      events: [
        { kind: "mark", name: "shell-painted", ms: 120 },
        { kind: "connection_failure", reason: "session_pending", count: 1 },
      ],
    });
    expect(ok.status).toBe(204);
    const preGateway = await post({ buildId: "b0", events: [{ kind: "connection_failure", reason: "dns_pending", count: 2 }, { kind: "connection_failure", reason: "cors_blocked", count: 1 }] });
    expect(preGateway.status).toBe(204);
    expect((await post({ buildId: "b1", events: [{ kind: "mark", name: "made-up", ms: 1 }] })).status).toBe(400);
  });

  it("records the blocked screens the web app can show: an outdated app and an address that is not a backend", async () => {
    const points: AnalyticsEngineDataPoint[] = [];
    const rum = { writeDataPoint: (point?: AnalyticsEngineDataPoint) => void (point && points.push(point)) } as AnalyticsEngineDataset;
    const body = {
      buildId: "b2",
      events: [
        { kind: "connection_failure", reason: "app_outdated", count: 1 },
        { kind: "connection_failure", reason: "not_a_backend", count: 3 },
      ],
    };
    const res = await worker.fetch(new Request("https://app.kiko.works/api/control/rum", { method: "POST", body: JSON.stringify(body) }), { ...testEnv, RUM: rum });
    expect(res.status).toBe(204);
    expect(points.map(({ indexes, blobs, doubles }) => ({ indexes, reason: blobs?.[1], count: doubles?.[1] }))).toEqual([
      { indexes: ["b2"], reason: "app_outdated", count: 1 },
      { indexes: ["b2"], reason: "not_a_backend", count: 3 },
    ]);
  });
});

const EXPIRED_SIGN_IN = "Cloudflare authorization expired. Connect Cloudflare again.";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const retry = (user: string, jobId: string) => control(user, `/api/control/jobs/${jobId}/retry`, { method: "POST" });
const pick = (user: string, jobId: string, accountId: string) =>
  control(user, `/api/control/jobs/${jobId}/account`, { method: "POST", body: JSON.stringify({ accountId }) });

describe("C5 connect job failures", () => {
  it("fails a login with no Cloudflare account as the user's to fix, and records it", async () => {
    await fake({ accounts: 0 });
    const { body } = await connect("user_no_account", "code-no-account");
    const { current } = await driveUntil("user_no_account", body.jobId, ["failed"]);
    expect(current).toMatchObject({ step: "exchanging", error: { fault: "user", message: "No Cloudflare account was found for this sign-in." } });
    expect(await deployEvents("user_no_account")).toEqual([expect.objectContaining({ action: "connect", ok: 0, fault: "user" })]);
  });

  it("fails as transient while Cloudflare sign-in is down, and never spends the code twice on retry", async () => {
    await fake({ down: ["oauth"] });
    const { body } = await connect("user_oauth_job", "code-oauth-job");
    expect((await driveUntil("user_oauth_job", body.jobId, ["failed"])).current).toMatchObject({ step: "exchanging", error: { fault: "transient" } });

    await fake({ down: [] });
    expect((await retry("user_oauth_job", body.jobId)).status).toBe(200);
    expect((await driveUntil("user_oauth_job", body.jobId, ["failed"])).current.error).toEqual({
      fault: "user",
      message: "This Cloudflare sign-in was already used. Connect Cloudflare again.",
    });
    expect((await fake()).exchanges["code-oauth-job"]).toBeUndefined();
  });

  it("refreshes a token that is about to expire, and asks to reconnect when the refresh is refused", async () => {
    await fake({ tokenExpiresIn: 30 });
    const refreshed = await connect("user_short_token", "code-short-token");
    expect((await driveUntil("user_short_token", refreshed.body.jobId, ["done", "failed"])).current.state).toBe("done");
    expect((await fake()).refreshes).toContain("cf-refresh-1");

    await fake({ refreshError: "invalid_grant" });
    const refused = await connect("user_refused", "code-refused");
    expect((await driveUntil("user_refused", refused.body.jobId, ["failed"])).current).toMatchObject({
      step: "exchanging",
      error: { fault: "user", message: EXPIRED_SIGN_IN },
    });
  });

  it("asks to reconnect when the token expires mid-job and Cloudflare gave no refresh token", async () => {
    await fake({ accounts: 2, tokenExpiresIn: 65, issueRefreshToken: false });
    const a = (await connect("user_expiring_a", "code-expiring-a")).body.jobId;
    const b = (await connect("user_expiring_b", "code-expiring-b")).body.jobId;
    await driveUntil("user_expiring_a", a, ["choose_account"]);
    await driveUntil("user_expiring_b", b, ["choose_account"]);

    await fake({ down: ["workers-dev"] });
    await pick("user_expiring_a", a, "acct1aaaaaaaa");
    expect((await driveUntil("user_expiring_a", a, ["failed"])).current).toMatchObject({ step: "enabling_route", error: { fault: "transient" } });

    await sleep(6_000);
    await fake({ down: [] });
    await pick("user_expiring_b", b, "acct1aaaaaaaa");
    expect((await driveUntil("user_expiring_b", b, ["failed"])).current).toMatchObject({
      step: "uploading",
      error: { fault: "user", message: EXPIRED_SIGN_IN },
    });
    await retry("user_expiring_a", a);
    expect((await driveUntil("user_expiring_a", a, ["failed"])).current).toMatchObject({
      step: "enabling_route",
      error: { fault: "user", message: EXPIRED_SIGN_IN },
    });
  });

  it("fails as transient when workers.dev cannot be enabled, and finishes on retry", async () => {
    await fake({ down: ["workers-dev"] });
    const { body } = await connect("user_route", "code-route");
    expect((await driveUntil("user_route", body.jobId, ["failed"])).current).toMatchObject({ step: "enabling_route", error: { fault: "transient" } });
    await fake({ down: [] });
    await retry("user_route", body.jobId);
    expect((await driveUntil("user_route", body.jobId, ["done"])).current.state).toBe("done");
    expect((await fake()).workersDev).toEqual({ yuki: true });
  });

  it("waits in health_pending until the backend answers, then records the connect", async () => {
    await fake({ unhealthyAnswers: 2 });
    const { body } = await connect("user_unhealthy", "code-unhealthy");
    const { current, seen } = await driveUntil("user_unhealthy", body.jobId, ["done", "failed"]);
    expect(current.state).toBe("done");
    expect(seen).toContain("verifying_reachability/health_pending");
    expect(await deployEvents("user_unhealthy")).toEqual([expect.objectContaining({ action: "connect", ok: 1, fault: null })]);
  });

  it("backs reachability checks off 2 s, 4 s, 8 s, 16 s, then every 30 s", async () => {
    await fake({ nxdomainAnswers: 6 });
    const { body } = await connect("user_backoff", "code-backoff");
    const stub = jobStub(body.jobId);
    await driveUntil("user_backoff", body.jobId, ["verifying_reachability"]);
    const gaps: number[] = [];
    for (let current = await job("user_backoff", body.jobId); current.state === "verifying_reachability"; current = await job("user_backoff", body.jobId)) {
      const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      gaps.push((alarm ?? 0) - current.updatedAt);
      await runDurableObjectAlarm(stub);
    }
    expect(gaps.length).toBeGreaterThanOrEqual(4);
    expect(gaps).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000].slice(-gaps.length));
  });

  it("gives up as transient once a backend has not resolved for 10 minutes", async () => {
    await fake({ nxdomainAnswers: 100 });
    const { body } = await connect("user_never_resolves", "code-never-resolves");
    const stub = jobStub(body.jobId);
    await driveUntil("user_never_resolves", body.jobId, ["verifying_reachability"]);
    await runInDurableObject(stub, async (_instance, state) => {
      const stored = (await state.storage.get<{ reachabilityStartedAt: number }>("job"))!;
      await state.storage.put("job", { ...stored, reachabilityStartedAt: stored.reachabilityStartedAt - 11 * 60_000 });
    });
    const { current } = await driveUntil("user_never_resolves", body.jobId, ["failed"]);
    expect(current).toMatchObject({ step: "verifying_reachability", error: { fault: "transient" } });
    expect(current.error?.message).toContain("isn’t resolving yet");
  });
});

const ACCOUNT = "acct1aaaaaaaa";
const MB = 1024 * 1024;

interface DeployAnswer {
  ok: boolean;
  fault?: string;
  error?: string;
  backend?: { backendOrigin: string; r2Enabled: boolean; maxFileBytes: number; healthy: boolean };
}

const deploy = async (user: string, body: Record<string, unknown>, deployment?: ControlPlaneEnv) => {
  const res = await control(user, "/api/control/cloudflare/deploy", { method: "POST", body: JSON.stringify(body) }, deployment);
  return { status: res.status, body: (await res.json()) as DeployAnswer };
};

const backend = async (user: string, deployment?: ControlPlaneEnv) => {
  const res = await control(user, "/api/control/backend", {}, deployment);
  return { status: res.status, body: (await res.json()) as { ok: boolean; connected?: boolean; error?: string; backend?: object } };
};

const firstDeploy = (user: string, extra: Record<string, unknown> = {}, deployment?: ControlPlaneEnv) =>
  deploy(user, { cfAccessToken: API_TOKEN, accountId: ACCOUNT, timezone: "Asia/Kolkata", ...extra }, deployment);

const probe = async (token: string) => {
  const res = await control("user_probe", "/api/control/cloudflare/probe-token", { method: "POST", body: JSON.stringify({ cfApiToken: token }) });
  return { status: res.status, body: (await res.json()) as { ok: boolean; fault?: string; accounts?: unknown[] } };
};

describe("deploy with a pasted API token", () => {
  it("stores a reachable backend with a fresh access key, R2 and its workers.dev route on", async () => {
    const { status, body } = await firstDeploy("user_token");
    expect(status).toBe(200);
    expect(body.backend).toMatchObject({ backendOrigin: "https://yuki.fake-sub.workers.dev", r2Enabled: true, maxFileBytes: 30 * MB, healthy: true });
    expect(body.backend).not.toHaveProperty("accessKey");
    expect(await storedKey("user_token")).toMatch(/^[0-9a-f]{64}$/);

    const calls = await fake();
    expect(calls.uploads).toEqual([
      expect.objectContaining({ worker: "yuki", fresh: true, bindings: expect.arrayContaining(["KIKO_ACCESS_KEY", "VAULT_MASTER_KEY"]) }),
    ]);
    expect(calls.workersDev).toEqual({ yuki: true });
    expect(calls.buckets).toEqual(["kiko-files"]);

    expect((await backend("user_token")).body).toMatchObject({ connected: true, backend: { backendOrigin: "https://yuki.fake-sub.workers.dev" } });
    expect(await deployEvents("user_token")).toEqual([
      expect.objectContaining({ action: "deploy", ok: 1, fault: null, detail: expect.stringContaining("healthy=true") }),
    ]);
  });

  it("does not report an incompatible protocol or error status as healthy", async () => {
    await fake({ healthProtocol: 5 });
    expect((await firstDeploy("user_future")).body.backend?.healthy).toBe(false);
    await fake({ healthProtocol: 4, healthStatus: 503 });
    expect((await firstDeploy("user_http_error")).body.backend?.healthy).toBe(false);
  });

  it("stops before upload when a previous backend record cannot be decoded", async () => {
    await firstDeploy("user_bad_record");
    await testEnv.AUTH_DB.prepare("UPDATE user_backends SET access_key_enc = 'broken' WHERE clerk_user_id = 'user_bad_record'").run();
    const { body } = await connect("user_bad_record", "code-bad-record");
    const result = await driveUntil("user_bad_record", body.jobId, ["failed", "done"]);
    expect(result.current).toMatchObject({ state: "failed", step: "uploading", error: { fault: "platform" } });
    expect((await fake()).uploads).toHaveLength(1);
  });

  it("stops before uploading when Worker settings are unavailable", async () => {
    await fake({ down: ["settings"] });
    expect(await firstDeploy("user_settings")).toMatchObject({ status: 503, body: { fault: "transient" } });
    expect((await fake()).uploads).toHaveLength(0);
  });

  it("preserves an existing R2 binding across a failed probe on both deployment paths", async () => {
    await firstDeploy("user_keep_bucket");
    await fake({ down: ["r2"] });
    expect(await firstDeploy("user_keep_bucket")).toMatchObject({ status: 503, body: { fault: "transient" } });
    const { body } = await connect("user_keep_bucket", "code-keep-bucket");
    const result = await driveUntil("user_keep_bucket", body.jobId, ["failed", "done"]);
    expect(result.current).toMatchObject({ state: "failed", step: "uploading", error: { fault: "transient" } });
    expect((await fake()).uploads).toHaveLength(1);
    expect((await backend("user_keep_bucket")).body.backend).toMatchObject({ r2Enabled: true });
    await fake({ down: [] });
    expect((await firstDeploy("user_keep_bucket", { preferR2: false })).body.backend).toMatchObject({ r2Enabled: true });
  });

  it("gives each user their own access key", async () => {
    await firstDeploy("user_key_a");
    await firstDeploy("user_key_b");
    expect(await storedKey("user_key_a")).not.toBe(await storedKey("user_key_b"));
  });

  it("caps files at 4 MB when the account has no R2, and when R2 does not answer", async () => {
    await fake({ r2Refused: true });
    expect((await firstDeploy("user_no_r2")).body.backend).toMatchObject({ r2Enabled: false, maxFileBytes: 4 * MB });
    await fake({ r2Refused: false, down: ["r2"] });
    expect((await firstDeploy("user_r2_down")).body.backend).toMatchObject({ r2Enabled: false, maxFileBytes: 4 * MB });
    expect((await fake()).buckets).toEqual([]);
  });

  it("fails as transient, stores nothing and records why when Cloudflare is down mid-deploy", async () => {
    for (const [user, outage] of [["user_sub_down", "subdomain"], ["user_wd_down", "workers-dev"]] as const) {
      await fake({ down: [outage] });
      const { status, body } = await firstDeploy(user);
      expect(status).toBe(503);
      expect(body).toMatchObject({ ok: false, fault: "transient" });
      expect((await backend(user)).body.connected).toBe(false);
      expect(await deployEvents(user)).toEqual([expect.objectContaining({ action: "deploy", ok: 0, fault: "transient" })]);
    }
  });

  it("says whether this deploy carries a backend package it can deploy", async () => {
    const ask = (assets: Fetcher) => worker.fetch(new Request("https://app.kiko.works/api/control/backend-package"), { ...testEnv, ASSETS: assets });
    const packaged = await ask(testEnv.ASSETS);
    expect(packaged.status).toBe(200);
    expect(await packaged.json()).toEqual({ ok: true, version: "0.3.0", modules: 2, bytes: expect.any(Number) });
    const missing = await ask({ fetch: async () => new Response("not found", { status: 404 }) } as unknown as Fetcher);
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ ok: false, error: "_bundles/kiko-server.bundle is not packaged in this deploy" });
  });

  it("reads Yuki's backend package in one asset read, so Cloudflare's 50-subrequest cap is never near", async () => {
    const reads: string[] = [];
    const assets = {
      fetch: (url: string) => {
        reads.push(new URL(url).pathname);
        return testEnv.ASSETS.fetch(url);
      },
    } as unknown as Fetcher;
    const { status } = await firstDeploy("user_one_read", {}, { ...testEnv, ASSETS: assets });
    expect(status).toBe(200);
    expect(reads.filter((path) => path.startsWith("/_bundles/"))).toEqual(["/_bundles/kiko-server.bundle"]);
    expect((await fake()).uploads.at(-1)?.modules).toEqual([expect.stringMatching(/^index\.mjs [1-9]\d* B$/), expect.stringMatching(/^x\.wasm [1-9]\d* B$/)]);
  });

  it("reports a missing or broken backend package as a platform fault", async () => {
    const assets = [
      async () => new Response("not found", { status: 404 }),
      async (url: string) => (url.endsWith("kiko-server.bundle") ? new Response(new Uint8Array([9, 0, 0, 0, 123])) : testEnv.ASSETS.fetch(url)),
    ];
    for (const fetch of assets) {
      const { status, body } = await firstDeploy("user_no_bundle", {}, { ...testEnv, ASSETS: { fetch } as unknown as Fetcher });
      expect(status).toBe(503);
      expect(body).toEqual({ ok: false, fault: "platform", error: "Yuki’s backend package is missing from this deploy." });
    }
    expect((await fake()).uploads).toEqual([]);
  });
});

describe("deploy requests", () => {
  it("refuses a body that is not a deploy request", async () => {
    expect(await deploy("user_bad_body", { preferR2: "yes" })).toEqual({ status: 400, body: { ok: false, error: "invalid_body" } });
  });

  it("refuses a timezone that does not exist as the user's to fix, before spending the code or touching Cloudflare", async () => {
    const refusal = { ok: false, fault: "user", code: "invalid_timezone", error: expect.stringContaining('"Mars/Olympus_Mons"') };
    expect(await deploy("user_mars", { cfAccessToken: API_TOKEN, accountId: ACCOUNT, timezone: "Mars/Olympus_Mons" })).toEqual({ status: 400, body: refusal });
    const connected = await control("user_mars", "/api/control/cloudflare/connect", {
      method: "POST",
      body: JSON.stringify({ code: "code-mars", codeVerifier: "verifier", timezone: "Mars/Olympus_Mons" }),
    });
    expect({ status: connected.status, body: await connected.json() }).toEqual({ status: 400, body: refusal });

    const calls = await fake();
    expect(calls.exchanges["code-mars"]).toBeUndefined();
    expect(calls.uploads).toEqual([]);
  });
});

describe("upgrade through the stored Cloudflare grant", () => {
  it("refreshes the grant, keeps the backend's access key and stores the rotated refresh token", async () => {
    await firstDeploy("user_upgrade", { cfRefreshToken: "cf-refresh-1" });
    const firstKey = await storedKey("user_upgrade");
    const upgraded = await deploy("user_upgrade", {});
    expect(upgraded.status).toBe(200);
    expect(await storedKey("user_upgrade")).toBe(firstKey);
    expect((await deploy("user_upgrade", {})).status).toBe(200);

    const calls = await fake();
    expect(calls.refreshes).toEqual(["cf-refresh-1", "cf-refresh-2"]);
    expect(calls.uploads.map((upload) => upload.fresh)).toEqual([true, false, false]);
    expect((await deployEvents("user_upgrade")).map((event) => [event.action, event.ok])).toEqual([
      ["deploy", 1],
      ["upgrade", 1],
      ["upgrade", 1],
    ]);
  });

  it("asks the user to reconnect when Cloudflare revoked the grant", async () => {
    await firstDeploy("user_revoked", { cfRefreshToken: "cf-refresh-1" });
    await fake({ refreshError: "invalid_grant" });
    expect(await deploy("user_revoked", {})).toEqual({ status: 401, body: { ok: false, error: "cf_reconnect_required" } });
  });

  it("is a transient 503 while Cloudflare sign-in is down", async () => {
    await firstDeploy("user_oauth_down", { cfRefreshToken: "cf-refresh-1" });
    await fake({ down: ["oauth"] });
    const { status, body } = await deploy("user_oauth_down", {});
    expect(status).toBe(503);
    expect(body).toMatchObject({ ok: false, fault: "transient" });
    expect((await fake()).uploads).toHaveLength(1);
  });
});

describe("the stored backend record", () => {
  it("is readable only with the master key it was written under", async () => {
    await firstDeploy("user_rotated");
    const rotated = { ...testEnv, CONTROL_PLANE_MASTER_KEY: "another-master-key" };
    expect(await backend("user_rotated", rotated)).toEqual({ status: 500, body: { ok: false, error: "backend_record_unreadable" } });
    expect(await deploy("user_rotated", {}, rotated)).toEqual({ status: 500, body: { ok: false, error: "backend_record_unreadable" } });
  });

  it("is never written without a master key", async () => {
    const { status, body } = await firstDeploy("user_keyless", {}, { ...testEnv, CONTROL_PLANE_MASTER_KEY: " " });
    expect(status).toBe(503);
    expect(body).toEqual({ ok: false, fault: "platform", error: "Could not save your backend. Retry." });
    expect((await backend("user_keyless")).body.connected).toBe(false);
  });

  it("is gone after the user disconnects", async () => {
    await firstDeploy("user_leaving");
    const res = await control("user_leaving", "/api/control/backend", { method: "DELETE" });
    expect(await res.json()).toEqual({ ok: true });
    expect((await backend("user_leaving")).body).toEqual({ ok: true, connected: false, latestVersion: "0.3.0" });
  });
});

describe("deploy telemetry", () => {
  it("never fails a deploy: an event that cannot be written is logged instead", async () => {
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
    await testEnv.AUTH_DB.exec("ALTER TABLE deploy_events RENAME TO deploy_events_offline");
    try {
      expect((await firstDeploy("user_no_telemetry")).status).toBe(200);
    } finally {
      await testEnv.AUTH_DB.exec("ALTER TABLE deploy_events_offline RENAME TO deploy_events");
    }
    expect(lines.some((line) => line.includes("deploy event not recorded"))).toBe(true);
  });
});

describe("probing a pasted API token", () => {
  it("lists the token's accounts with what each already has", async () => {
    expect(await probe(` ${API_TOKEN} `)).toEqual({
      status: 200,
      body: { ok: true, accounts: [{ id: ACCOUNT, name: "Account 1", subdomain: "fake-sub", r2Enabled: true, existingWorker: false }] },
    });
  });

  it("calls a token Cloudflare rejects the user's to fix, and an outage transient", async () => {
    expect(await probe("not-a-token")).toMatchObject({ status: 400, body: { ok: false, fault: "user" } });
    await fake({ down: ["accounts"] });
    expect(await probe(API_TOKEN)).toMatchObject({ status: 400, body: { ok: false, fault: "transient" } });
  });
});

describe("the /api gateway", () => {
  const stored = (clerkUserId: string, backendOrigin: string) =>
    controlRuntime.runPromise(
      Effect.flatMap(Backends.Backends, (backends) =>
        backends.put(testEnv.AUTH_DB, testEnv.CONTROL_PLANE_MASTER_KEY, {
          clerkUserId,
          backendOrigin,
          accessKey: `key-of-${clerkUserId}`,
          cfAccountId: "acc",
          cfSubdomain: "fake-sub",
          workerName: "yuki",
          cfRefreshToken: null,
          r2Enabled: false,
          maxFileBytes: 4 * 1024 * 1024,
          deployedVersion: "0.3.0",
          updatedAt: 1,
        }),
      ),
    );
  /** The gateway cookie a backend sync hands the browser, as `name=value`. */
  const sessionOf = async (user: string) => {
    const cookies = (await control(user, "/api/control/backend")).headers.getSetCookie();
    expect(cookies[0]).toMatch(/^__Host-kiko_gw=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800$/);
    expect(cookies[1]).toMatch(/^kiko_gw_exp=\d+; Path=\/; Secure; SameSite=Strict; Max-Age=604800$/);
    return cookies[0]!.split(";")[0]!;
  };
  const viaGateway = (path: string, init: RequestInit = {}, deployment: ControlPlaneEnv = testEnv) =>
    worker.fetch(new Request(`https://app.kiko.works${path}`, init), deployment);
  const own = "https://app.kiko.works";

  it("passes a request to the session user's backend with its access key, never the app's cookies, and sandboxes the answer", async () => {
    await stored("user_gw", "https://yuki.fake-sub.workers.dev");
    const res = await viaGateway("/api/v1/echo?page=2", {
      method: "POST",
      headers: { origin: own, cookie: `__client_uat=1; ${await sessionOf("user_gw")}; __session=jwt` },
      body: "hello",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      host: "yuki.fake-sub.workers.dev",
      method: "POST",
      path: "/api/v1/echo?page=2",
      authorization: "Bearer key-of-user_gw",
      cookie: null,
      protocols: null,
      body: "hello",
    });
    expect(res.headers.get("x-backend")).toBe("yes");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("server-timing")).toMatch(/^gateway-upstream;dur=\d+$/);
  });

  it("forwards to the backend the session was sealed with, whatever the request names", async () => {
    await stored("user_gw_a", "https://yuki.fake-sub.workers.dev");
    await stored("user_gw_b", "https://other.fake-sub.workers.dev");
    const res = await viaGateway("/api/files/f1", { headers: { cookie: await sessionOf("user_gw_b"), host: "yuki.fake-sub.workers.dev" } });
    expect(await res.json()).toMatchObject({ host: "other.fake-sub.workers.dev", path: "/api/files/f1", authorization: "Bearer key-of-user_gw_b" });
  });

  it("sends a WebSocket upgrade on with the access key in place of the app's cookies", () => {
    const headers = Gateway.upstreamHeaders(
      new Headers({ upgrade: "websocket", "sec-websocket-protocol": "kiko.v4", cookie: "__Host-kiko_gw=s" }),
      "key-1",
    );
    expect(Object.fromEntries(headers)).toEqual({ upgrade: "websocket", "sec-websocket-protocol": "kiko.v4", authorization: "Bearer key-1" });
  });

  it("answers its own refusals, typed and marked as the gateway's", async () => {
    await stored("user_gw_gone", "https://gone.fake-sub.workers.dev");
    // Plain HTTP is never forwarded, whatever a session says.
    await stored("user_gw_foreign", "http://evil.example.com");
    await stored("user_gw_ok", "https://yuki.fake-sub.workers.dev");
    const ok = await sessionOf("user_gw_ok");
    const [iv, sealed] = ok.slice("__Host-kiko_gw=".length).split(".");
    const tampered = `__Host-kiko_gw=${iv}.${sealed!.slice(0, -2)}${sealed!.endsWith("AA") ? "BB" : "AA"}`;
    const refusals = [
      await viaGateway("/api/v1/health"),
      await viaGateway("/api/v1/health", { headers: { cookie: tampered } }),
      await viaGateway("/api/v1/health", { headers: { cookie: `__Host-kiko_gw=${sealed}` } }),
      await viaGateway("/api/v1/health", { headers: { cookie: ok } }, { ...testEnv, CONTROL_PLANE_MASTER_KEY: "another-deployment" }),
      await viaGateway("/api/files", { method: "POST", headers: { cookie: ok, origin: "https://evil.example" }, body: "x" }),
      await viaGateway("/api/files", { method: "POST", headers: { cookie: ok }, body: "x" }),
      await viaGateway("/ws", { headers: { cookie: ok, upgrade: "websocket" } }),
      await viaGateway("/api/v1/health", { headers: { cookie: await sessionOf("user_gw_foreign") } }),
      await viaGateway("/api/v1/health", { headers: { cookie: await sessionOf("user_gw_gone") } }),
    ];
    expect(
      await Promise.all(refusals.map(async (res) => [res.status, res.headers.get("x-kiko-gateway"), ((await res.json()) as { error: string }).error])),
    ).toEqual([
      [401, "no_session", "no_session"],
      [401, "no_session", "no_session"],
      [401, "no_session", "no_session"],
      [401, "no_session", "no_session"],
      [403, "cross_origin", "cross_origin"],
      [403, "cross_origin", "cross_origin"],
      [403, "cross_origin", "cross_origin"],
      [404, "no_backend", "no_backend"],
      [502, "backend_unreachable", "backend_unreachable"],
    ]);
  });

  it("refuses a session after it expires", async () => {
    await stored("user_gw_exp", "https://yuki.fake-sub.workers.dev");
    const session = await sessionOf("user_gw_exp");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000);
    expect((await viaGateway("/api/files/f1", { headers: { cookie: session } })).status).toBe(401);
  });

  it("ends the session on sign-out and on disconnect", async () => {
    const signout = await worker.fetch(new Request("https://app.kiko.works/api/control/signout", { method: "POST" }), testEnv);
    const disconnect = await control("user_gw_bye", "/api/control/backend", { method: "DELETE" });
    for (const res of [signout, disconnect]) {
      expect(res.headers.getSetCookie()).toEqual([
        "__Host-kiko_gw=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0",
        "kiko_gw_exp=; Path=/; Secure; SameSite=Strict; Max-Age=0",
      ]);
    }
  });
});

describe("self-hosted backends", () => {
  const connectSelfHosted = (user: string, origin: string, accessKey = "self-hosted-key") =>
    control(user, "/api/control/backend/self-hosted", { method: "POST", body: JSON.stringify({ origin, accessKey }) });
  const refusal = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code];

  it("connects a server by its public address and key, and the gateway forwards to it with that key", async () => {
    // A pasted sign-in link carries a path and the key in its fragment: only the origin is kept.
    const res = await connectSelfHosted("user_self", "https://kiko.selfhost.test/#kiko-key=abc", "  self-hosted-key \n");
    expect(res.status).toBe(200);
    const { backend } = (await res.json()) as { backend: Record<string, unknown> };
    expect(backend).toEqual({
      backendOrigin: "https://kiko.selfhost.test",
      kind: "self_hosted",
      cfAccountId: null,
      cfSubdomain: null,
      workerName: null,
      r2Enabled: true,
      maxFileBytes: 31457280,
      deployedVersion: "0.4.0",
      latestVersion: testEnv.KIKO_SERVER_VERSION,
      updateAvailable: false,
      updatedAt: expect.any(Number),
    });
    const cookies = res.headers.getSetCookie();
    expect(cookies[0]).toMatch(/^__Host-kiko_gw=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
    expect(await storedKey("user_self")).toBe("self-hosted-key");
    expect(await deployEvents("user_self")).toEqual([
      { action: "connect", ok: 1, fault: null, detail: "self_hosted https://kiko.selfhost.test v0.4.0 r2=true" },
    ]);

    const synced = (await (await control("user_self", "/api/control/backend")).json()) as { backend: { kind: string } };
    expect(synced.backend.kind).toBe("self_hosted");

    const echoed = await worker.fetch(
      new Request("https://app.kiko.works/api/v1/echo?x=1", { headers: { cookie: cookies[0]!.split(";")[0]! } }),
      testEnv,
    );
    expect(await echoed.json()).toMatchObject({
      host: "kiko.selfhost.test",
      path: "/api/v1/echo?x=1",
      authorization: "Bearer self-hosted-key",
      cookie: null,
    });
  });

  it("refuses an address the cloud cannot reach, and stores nothing", async () => {
    const answers = await Promise.all(
      [
        "http://kiko.selfhost.test",
        "https://localhost:8787",
        "https://kiko.local",
        "https://192.168.1.20",
        "https://100.101.102.103",
        "https://[::1]:8787",
        "https://app.kiko.works",
        "https://user:pass@kiko.selfhost.test",
        "not a url",
      ].map(async (origin) => refusal(await connectSelfHosted("user_self_bad", origin))),
    );
    expect(answers).toEqual(Array.from({ length: 9 }, () => [400, "invalid_origin"]));
    expect(await storedKey("user_self_bad")).toBeNull();
  });

  it("tells the user what is wrong with a server it cannot use", async () => {
    expect(await refusal(await connectSelfHosted("user_self_down", "https://down.selfhost.test"))).toEqual([400, "unreachable"]);
    expect(await refusal(await connectSelfHosted("user_self_blog", "https://blog.selfhost.test"))).toEqual([400, "not_a_kiko_server"]);
    expect(await refusal(await connectSelfHosted("user_self_key", "https://kiko.selfhost.test", "wrong-key"))).toEqual([400, "invalid_access_key"]);

    await fake({ selfHostedProtocol: 3 });
    expect(await refusal(await connectSelfHosted("user_self_old", "https://kiko.selfhost.test"))).toEqual([400, "server_outdated"]);
    await fake({ selfHostedProtocol: 5 });
    expect(await refusal(await connectSelfHosted("user_self_new", "https://kiko.selfhost.test"))).toEqual([400, "app_outdated"]);

    // The gateway never follows a redirect, so the probe does not either.
    await fake({ selfHostedProtocol: 4, selfHostedRedirects: true });
    expect(await refusal(await connectSelfHosted("user_self_moved", "https://kiko.selfhost.test"))).toEqual([400, "redirected"]);
    expect((await fake()).redirectsFollowed).toBe(0);

    for (const user of ["user_self_down", "user_self_blog", "user_self_key", "user_self_old", "user_self_new", "user_self_moved"]) {
      expect(await storedKey(user)).toBeNull();
    }
    expect(await deployEvents("user_self_key")).toEqual([
      { action: "connect", ok: 0, fault: "user", detail: "self_hosted invalid_access_key" },
    ]);
  });

  it("replaces a Cloudflare backend, which only a deploy can update", async () => {
    await connectSelfHosted("user_self_switch", "https://kiko.selfhost.test");
    const record = await controlRuntime.runPromise(
      Effect.flatMap(Backends.Backends, (backends) => backends.get(testEnv.AUTH_DB, testEnv.CONTROL_PLANE_MASTER_KEY, "user_self_switch")),
    );
    expect(record).not.toBeNull();
    expect(Backends.toConnected({ ...record!, deployedVersion: "0.0.1" }, "9.9.9").updateAvailable).toBe(false);
    expect(Backends.toConnected({ ...record!, cfAccountId: "acc", deployedVersion: "0.0.1" }, "9.9.9")).toMatchObject({
      kind: "cloudflare",
      updateAvailable: true,
    });
  });
});

describe("Durable Object v1 -> v2 TockActorDO upgrade migration", () => {
  it("migrates existing v1 TockDO-only workers to v2 with TockActorDO once and stays idempotent on subsequent upgrades", async () => {
    await fake({
      workerExists: true,
      existingBindings: [{ type: "durable_object_namespace", name: "TOCK_DO", class_name: "TockDO" }],
    });

    const first = await control("user_v1_upgrade", "/api/control/cloudflare/deploy", {
      method: "POST",
      body: JSON.stringify({ cfApiToken: API_TOKEN, cfAccessToken: API_TOKEN, accountId: "acct1aaaaaaaa", workerName: "yuki", preferR2: false }),
    });
    expect(first.status).toBe(200);

    const second = await control("user_v1_upgrade", "/api/control/cloudflare/deploy", {
      method: "POST",
      body: JSON.stringify({ cfAccessToken: API_TOKEN, accountId: "acct1aaaaaaaa", workerName: "yuki", preferR2: false }),
    });
    expect(second.status).toBe(200);

    const state = (await fake()) as {
      uploads: Array<{ worker: string; fresh: boolean; bindings: string[]; migrations?: unknown }>;
    };
    expect(state.uploads.length).toBe(2);
    expect(state.uploads[0]).toMatchObject({
      worker: "yuki",
      fresh: false,
      migrations: { old_tag: "v1", new_tag: "v2", new_sqlite_classes: ["TockActorDO"] },
    });
    expect(state.uploads[0]!.bindings).toContain("TOCK_ACTOR_DO");
    expect(state.uploads[1]!.migrations).toBeUndefined();
  });
});

describe("W68 connect job storage reads", () => {
  it("loads only job state for existing start, read, chooseAccount and retry", async () => {
    const jobId = crypto.randomUUID().replace(/-/g, "");
    const stub = jobStub(jobId);
    const reads: string[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      await state.storage.deleteAlarm();
      const originalGet = state.storage.get.bind(state.storage);
      (state.storage as { get: typeof state.storage.get }).get = ((key: string) => {
        reads.push(key);
        return originalGet(key);
      }) as typeof state.storage.get;
      try {
        await instance.start({
          jobId,
          clerkUserId: "user_w68_read",
          email: null,
          code: "code-w68-read",
          codeVerifier: "verifier",
          redirectUri: "https://app.kiko.works/connect/callback",
          timezone: "UTC",
        });
        await state.storage.deleteAlarm();
        expect(reads).toEqual(["job"]);
        reads.length = 0;

        await instance.read("user_w68_read");
        expect(reads).toEqual(["job"]);
        reads.length = 0;

        await instance.chooseAccount("user_w68_read", "acct1aaaaaaaa");
        expect(reads).toEqual(["job"]);
        reads.length = 0;

        await instance.retry("user_w68_read");
        expect(reads).toEqual(["job"]);
      } finally {
        (state.storage as { get: typeof state.storage.get }).get = originalGet;
      }
    });
  });

  it("loads job and secrets once across a multi-step alarm", async () => {
    await fake({ nxdomainAnswers: 2 });
    const jobId = crypto.randomUUID().replace(/-/g, "");
    const stub = jobStub(jobId);
    const reads: string[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      await instance.start({
        jobId,
        clerkUserId: "user_w68_advance",
        email: null,
        code: "code-w68-advance",
        codeVerifier: "verifier",
        redirectUri: "https://app.kiko.works/connect/callback",
        timezone: "UTC",
      });
      await state.storage.deleteAlarm();
      const originalGet = state.storage.get.bind(state.storage);
      (state.storage as { get: typeof state.storage.get }).get = ((key: string) => {
        reads.push(key);
        return originalGet(key);
      }) as typeof state.storage.get;
      try {
        await instance.alarm();
      } finally {
        (state.storage as { get: typeof state.storage.get }).get = originalGet;
      }
    });

    expect(reads).toEqual(["job", "secrets"]);
    expect((await job("user_w68_advance", jobId)).state).toBe("verifying_reachability");
  });
});
