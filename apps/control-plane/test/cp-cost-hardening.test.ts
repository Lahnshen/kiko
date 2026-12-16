import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_CP_CONCURRENT_FETCHES } from "../src/ConnectJob";
import { jobStub, migrate } from "./harness";

beforeAll(migrate);

const USER = "user_nc19";
const ACCOUNT = "acct1aaaaaaaa";
const newJobId = () => crypto.randomUUID().replace(/-/g, "");

const urlOf = (input: unknown): URL => {
  if (typeof input === "string") return new URL(input);
  if (input instanceof URL) return new URL(input.href);
  if (input instanceof Request) return new URL(input.url);
  return new URL(String(input));
};

const baseJob = (id: string, overrides: Record<string, unknown> = {}) => {
  const now = Date.now();
  return {
    id,
    clerkUserId: USER,
    email: null,
    timezone: "UTC",
    redirectUri: "https://app.kiko.works/connect/callback",
    state: "verifying_reachability",
    step: "dns_pending",
    startedAt: now - 1_000,
    updatedAt: now - 1_000,
    attempts: 0,
    backendOrigin: "https://yuki.fake-sub.workers.dev",
    accountId: ACCOUNT,
    subdomain: "fake-sub",
    r2: false,
    reachabilityStartedAt: now - 1_000,
    ...overrides,
  };
};

const validSecrets = () => ({
  accessToken: "cf-access-1",
  refreshToken: "cf-refresh-1",
  tokenExpiresAt: Date.now() + 3_600_000,
  accessKey: "a".repeat(64),
  vaultMasterKey: "b".repeat(64),
});

type PutArgs = unknown[];

const capturePuts = (state: { storage: DurableObjectStorage }) => {
  const calls: PutArgs[] = [];
  const original = state.storage.put.bind(state.storage) as (...args: unknown[]) => Promise<void>;
  const spied = ((...args: unknown[]) => {
    calls.push(args);
    return original(...args);
  }) as DurableObjectStorage["put"];
  const storage = state.storage as { put: DurableObjectStorage["put"] };
  storage.put = spied;
  return {
    calls,
    restore: () => {
      storage.put = original as DurableObjectStorage["put"];
    },
  };
};

const seed = async (stub: ReturnType<typeof jobStub>, job: Record<string, unknown>, secrets: Record<string, unknown>) =>
  runInDurableObject(stub, async (_instance, state) => {
    await state.storage.deleteAll();
    await state.storage.deleteAlarm();
    await state.storage.put({ job, secrets });
  });

const dnsNxdomain = async (input: unknown, init?: RequestInit) => {
  const url = urlOf(input);
  if (url.host === "cloudflare-dns.com") return Response.json({ Status: 3 });
  throw new Error(`unexpected fetch ${init?.method ?? "GET"} ${url.href}`);
};

const cfEnvelope = (result: unknown, status = 200) =>
  Response.json({ success: status < 300, result, errors: [] }, { status });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NC-19 control-plane cost hardening", () => {
  it("uses Workers' six-connection budget for parallel Cloudflare fetches", () => {
    expect(MAX_CP_CONCURRENT_FETCHES).toBe(6);
  });

  it("executes zero storage writes when a progress tick leaves the persisted job identical", async () => {
    const id = newJobId();
    const fixed = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(fixed);
    // Saturated attempts plus a frozen clock make the reachability tick byte-for-byte identical.
    const seeded = baseJob(id, {
      startedAt: fixed,
      updatedAt: fixed,
      reachabilityStartedAt: fixed,
      attempts: Number.MAX_VALUE,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(dnsNxdomain as typeof fetch);
    const stub = jobStub(id);
    await seed(stub, seeded, {});
    let puts: PutArgs[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      const captured = capturePuts(state);
      puts = captured.calls;
      try {
        await instance.alarm();
      } finally {
        captured.restore();
        await state.storage.deleteAlarm();
      }
    });
    expect(puts).toEqual([]);
    const stored = await runInDurableObject(stub, (_instance, state) => state.storage.get<Record<string, unknown>>("job"));
    expect(stored).toMatchObject({ state: "verifying_reachability", step: "dns_pending", attempts: Number.MAX_VALUE });
  });

  it("executes zero storage writes on repeated starts, reads and invalid actions", async () => {
    const id = newJobId();
    const stub = jobStub(id);
    const startInput = {
      jobId: id,
      clerkUserId: USER,
      email: null,
      code: "code-nc19-noop",
      codeVerifier: "verifier",
      redirectUri: "https://app.kiko.works/connect/callback",
      timezone: "UTC",
    };
    let puts: PutArgs[] = [];
    let firstPuts: PutArgs[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      await state.storage.deleteAlarm();
      let captured = capturePuts(state);
      try {
        await instance.start(startInput);
        firstPuts = [...captured.calls];
        captured.restore();
        await state.storage.deleteAlarm();
        captured = capturePuts(state);
        puts = captured.calls;
        await instance.start(startInput);
        await instance.read(USER);
        await instance.chooseAccount(USER, ACCOUNT);
        await instance.retry(USER);
      } finally {
        captured.restore();
        await state.storage.deleteAlarm();
      }
    });
    expect(firstPuts).toHaveLength(1);
    expect(firstPuts[0]).toHaveLength(1);
    expect(firstPuts[0]![0]).toMatchObject({ job: { id, state: "exchanging" }, secrets: { code: "code-nc19-noop" } });
    expect(puts).toEqual([]);
  });

  it("marks reachability progress allowUnconfirmed while keeping state transitions strongly confirmed", async () => {
    const id = newJobId();
    const stub = jobStub(id);
    await seed(stub, baseJob(id, { state: "enabling_route", step: "enabling_route" }), validSecrets());
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = urlOf(input);
      calls.push(`${init?.method ?? "GET"} ${url.href}`);
      if (url.host === "api.cloudflare.com" && url.pathname.endsWith("/scripts/yuki/subdomain")) {
        return cfEnvelope({ enabled: true });
      }
      if (url.host === "cloudflare-dns.com") return Response.json({ Status: 3 });
      throw new Error(`unexpected fetch ${init?.method ?? "GET"} ${url.href}`);
    }) as typeof fetch);
    let puts: PutArgs[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      const captured = capturePuts(state);
      puts = captured.calls;
      try {
        await instance.alarm();
      } finally {
        captured.restore();
        await state.storage.deleteAlarm();
      }
    });
    expect(calls).toEqual([
      `GET https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/yuki/subdomain`,
      `GET https://cloudflare-dns.com/dns-query?name=yuki.fake-sub.workers.dev&type=A`,
    ]);
    expect(puts).toHaveLength(2);
    const [transition, progress] = puts;
    expect(transition).toHaveLength(1);
    expect(transition![0]).toMatchObject({
      job: { state: "verifying_reachability", step: "dns_pending", attempts: 0 },
    });
    expect(progress![0]).toBe("job");
    expect(progress![1]).toMatchObject({
      state: "verifying_reachability",
      step: "dns_pending",
      attempts: 1,
    });
    expect(progress![2]).toEqual({ allowUnconfirmed: true });
  });

  it("falls back to a plain put when storage.put rejects per-write options", async () => {
    const id = newJobId();
    const stub = jobStub(id);
    await seed(stub, baseJob(id), {});
    vi.spyOn(globalThis, "fetch").mockImplementation(dnsNxdomain as typeof fetch);
    let rejectedOptions = 0;
    let plainWrites = 0;
    await runInDurableObject(stub, async (instance, state) => {
      const original = state.storage.put.bind(state.storage) as (...args: unknown[]) => Promise<void>;
      (state.storage as { put: DurableObjectStorage["put"] }).put = ((...args: unknown[]) => {
        if (args.length > 2) {
          rejectedOptions += 1;
          return Promise.reject(new TypeError("storage.put mock accepts at most two arguments"));
        }
        plainWrites += 1;
        return original(...args);
      }) as DurableObjectStorage["put"];
      try {
        await instance.alarm();
      } finally {
        (state.storage as { put: DurableObjectStorage["put"] }).put = original as DurableObjectStorage["put"];
        await state.storage.deleteAlarm();
      }
    });
    expect(rejectedOptions).toBe(1);
    expect(plainWrites).toBe(1);
    const stored = await runInDurableObject(stub, (_instance, state) => state.storage.get<Record<string, unknown>>("job"));
    expect(stored).toMatchObject({ step: "dns_pending", attempts: 1 });
  });

  it("does not rewrite unchanged secrets when a failed upload step resumes", async () => {
    const id = newJobId();
    const stub = jobStub(id);
    const secrets = validSecrets();
    const accounts = [{ id: ACCOUNT, name: "Account 1", subdomain: "fake-sub", r2Enabled: true, existingWorker: false }];
    await seed(stub, baseJob(id, { state: "uploading", step: "uploading", accounts }), secrets);
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = urlOf(input);
      const path = url.pathname.replace("/client/v4", "");
      if (url.host === "cloudflare-dns.com") return Response.json({ Status: 3 });
      if (url.host !== "api.cloudflare.com") throw new Error(`unexpected fetch ${url.href}`);
      if (path === `/accounts/${ACCOUNT}/workers/subdomain`) return cfEnvelope({ subdomain: "fake-sub" });
      if (path === `/accounts/${ACCOUNT}/r2/buckets`) return cfEnvelope({ buckets: [{ name: "kiko-files" }] });
      if (path === `/accounts/${ACCOUNT}/workers/scripts/yuki/script-settings`) {
        return Response.json({ success: false, result: null, errors: [{ code: 10007, message: "not found" }] }, { status: 404 });
      }
      if (path === `/accounts/${ACCOUNT}/workers/scripts/yuki` && init?.method === "PUT") return cfEnvelope({ id: "yuki" });
      if (path === `/accounts/${ACCOUNT}/workers/scripts/yuki/subdomain`) return cfEnvelope({ enabled: true });
      throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    }) as typeof fetch);
    let puts: PutArgs[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      const captured = capturePuts(state);
      puts = captured.calls;
      try {
        await instance.alarm();
      } finally {
        captured.restore();
        await state.storage.deleteAlarm();
      }
    });
    const rewroteSecrets = puts.some((args) => {
      const first = args[0];
      if (first === "secrets") return true;
      return typeof first === "object" && first !== null && "secrets" in first;
    });
    expect(rewroteSecrets).toBe(false);
    const stored = await runInDurableObject(stub, (_instance, state) => state.storage.get<Record<string, unknown>>("secrets"));
    expect(stored).toEqual(secrets);
  });

  it.each([400, 401, 403, 404])("fails fast on a non-retryable Cloudflare %d without burning retries", async (status) => {
    const id = newJobId();
    const stub = jobStub(id);
    await seed(stub, baseJob(id, { state: "enabling_route", step: "enabling_route" }), validSecrets());
    let fetches = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
      const url = urlOf(input);
      if (url.host === "api.cloudflare.com") {
        fetches += 1;
        return new Response(`status ${status}`, { status });
      }
      throw new Error(`unexpected fetch ${url.href}`);
    }) as typeof fetch);
    let puts: PutArgs[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      const captured = capturePuts(state);
      puts = captured.calls;
      try {
        await instance.alarm();
        await instance.alarm();
      } finally {
        captured.restore();
        await state.storage.deleteAlarm();
      }
    });
    expect(fetches).toBe(1);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toHaveLength(1);
    expect(puts[0]![0]).toMatchObject({
      job: { state: "failed", step: "enabling_route", error: { fault: "user" } },
    });
  });
});
