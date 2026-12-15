import { describe, expect, it, vi } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { allowedOrigin, defaultAppOrigin } from "../src/security/cors.js";
import { signHmacSha256, verifyWebhookAuth } from "../src/security/webhook-auth.js";

const originRequest = (origin: string) =>
  new Request("https://kiko.local/api/v1/status", { headers: { origin } });

describe("edge hardening", () => {
  it("caches imported webhook HMAC keys across verifications", async () => {
    const secret = `cache-hmac-secret-${Date.now()}`;
    const body = "payload-body";
    const rawBody = new TextEncoder().encode(body);
    const signature = `sha256=${await signHmacSha256(secret, rawBody, "hex")}`;
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    try {
      for (let i = 0; i < 3; i++) {
        const result = await verifyWebhookAuth({
          secret,
          rawBody,
          headers: { "x-hub-signature-256": signature },
        });
        expect(result).toEqual({ ok: true, method: "hmac" });
      }
      expect(importKey).toHaveBeenCalledTimes(1);
    } finally {
      importKey.mockRestore();
    }
  });

  it("parses ALLOWED_ORIGINS once per raw value and keeps distinct configs isolated", () => {
    const env = (allowed: string) => ({ ALLOWED_ORIGINS: allowed }) as Env;
    const raw = " https://a.example , https://b.example/ , * , ";
    expect(defaultAppOrigin(env(raw))).toBe("https://a.example");
    expect(allowedOrigin(originRequest("https://a.example"), env(raw))).toBe("https://a.example");
    expect(allowedOrigin(originRequest("https://b.example"), env(raw))).toBe("https://b.example");
    expect(allowedOrigin(originRequest("https://evil.example"), env(raw))).toBe("https://evil.example");

    const strict = "https://a.example, https://b.example/";
    expect(allowedOrigin(originRequest("https://a.example"), env(strict))).toBe("https://a.example");
    expect(allowedOrigin(originRequest("https://b.example"), env(strict))).toBeNull();
    expect(allowedOrigin(originRequest("https://evil.example"), env(strict))).toBeNull();
    expect(defaultAppOrigin(env(""))).toBe("https://app.kiko.works");
    expect(allowedOrigin(originRequest("https://app.kiko.works"), env(""))).toBe("https://app.kiko.works");
    expect(allowedOrigin(originRequest("http://localhost:5173"), env(strict))).toBe("http://localhost:5173");

    for (let i = 0; i < 12; i++) {
      const configured = `https://tenant-${i}.example`;
      expect(allowedOrigin(originRequest(configured), env(configured))).toBe(configured);
      expect(allowedOrigin(originRequest("https://other.example"), env(configured))).toBeNull();
    }
  });
});
