import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { mintSession, SESSION_TTL_S, verifySession } from "../src/security/session.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const KEY = "self-hosted-session-key";
const ORIGIN = "https://kiko.example.com";
const keyEnv = {
  ...(env as unknown as Env),
  DEV_ALLOW_ANON: "0",
  KIKO_ACCESS_KEY: KEY,
  EMAIL_OWNER: "self-hosted-session@test",
  ACCESS_TEAM_DOMAIN: "",
  ACCESS_AUD: "",
} as Env;

const call = (path: string, init?: RequestInit, target: Env = keyEnv) => worker.fetch(new Request(`${ORIGIN}${path}`, init), target);

const signIn = (accessKey: string, origin: string | null = ORIGIN) =>
  call("/api/v1/auth/session", {
    method: "POST",
    headers: { "content-type": "application/json", ...(origin === null ? {} : { origin }) },
    body: JSON.stringify({ accessKey }),
  });

/** The `name=value` of the session cookie a sign-in set. */
const sessionOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;

describe("self-hosted browser sessions", () => {
  it("trades the access key for an HttpOnly same-site cookie that authorizes the API", async () => {
    const res = await signIn(KEY);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toMatch(
      new RegExp(`^kiko_session=v1\\.[^;]+; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_S}; Secure$`),
    );
    const authed = await call("/api/v1/auth", { headers: { cookie: sessionOf(res) } });
    expect(authed.status).toBe(200);
  });

  it("marks the cookie Secure only over HTTPS", async () => {
    const res = await worker.fetch(
      new Request("http://localhost:8787/api/v1/auth/session", {
        method: "POST",
        headers: { origin: "http://localhost:8787", "content-type": "application/json" },
        body: JSON.stringify({ accessKey: KEY }),
      }),
      keyEnv,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).not.toMatch(/Secure/);
  });

  it("refuses a wrong key, and a sign-in another site's page sends", async () => {
    expect((await signIn("not-the-key")).status).toBe(401);
    expect((await signIn(KEY, "https://evil.example")).status).toBe(403);
    expect((await signIn(KEY, null)).status).toBe(403);
    const malformed = await call("/api/v1/auth/session", { method: "POST", headers: { origin: ORIGIN }, body: "{" });
    expect(malformed.status).toBe(400);
  });

  it("offers no sign-in on a backend without an access key", async () => {
    const open = await call(
      "/api/v1/auth/session",
      { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ accessKey: KEY }) },
      { ...keyEnv, KIKO_ACCESS_KEY: "" } as Env,
    );
    expect(open.status).toBe(404);
  });

  it("never honours the cookie on a request another origin makes", async () => {
    const session = sessionOf(await signIn(KEY));
    const res = await call("/api/v1/auth", { headers: { cookie: session, origin: "https://evil.example" } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reason: "invalid_session" });
  });

  it("refuses a tampered cookie, and every cookie once the key rotates", async () => {
    const session = sessionOf(await signIn(KEY));
    const tampered = `${session.slice(0, -2)}${session.endsWith("AA") ? "BB" : "AA"}`;
    expect((await call("/api/v1/auth", { headers: { cookie: tampered } })).status).toBe(401);
    const rotated = { ...keyEnv, KIKO_ACCESS_KEY: "rotated-key-0123456789" } as Env;
    expect((await call("/api/v1/auth", { headers: { cookie: session } }, rotated)).status).toBe(401);
  });

  it("expires sessions after their lifetime", async () => {
    const now = Date.now();
    const token = await mintSession(KEY, now);
    expect(await verifySession(token, KEY, now + (SESSION_TTL_S - 60) * 1000)).toBe(true);
    expect(await verifySession(token, KEY, now + (SESSION_TTL_S + 1) * 1000)).toBe(false);
    expect(await verifySession(token, "another-key", now)).toBe(false);
  });

  it("signs out by clearing the cookie", async () => {
    const res = await call("/api/v1/auth/session", { method: "DELETE", headers: { origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^kiko_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0/);
  });

  it("keeps the bearer key working alongside sessions", async () => {
    expect((await call("/api/v1/auth", { headers: { authorization: `Bearer ${KEY}` } })).status).toBe(200);
    expect((await call("/api/v1/auth")).status).toBe(401);
  });
});
