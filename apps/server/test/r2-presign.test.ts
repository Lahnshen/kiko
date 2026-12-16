import { describe, expect, it } from "vitest";
import {
  parseR2S3Credentials,
  presignR2Url,
  safeDownloadContentType,
  signAwsSigV4Query,
  type R2S3Credentials,
} from "../src/edge/r2-presign.js";

const NOW = new Date("2026-01-02T03:04:05.000Z");

const credentials: R2S3Credentials = {
  endpoint: "https://acct.r2.cloudflarestorage.com",
  bucketName: "my-bucket",
  region: "auto",
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
};

describe("AWS SigV4 query signing reference vectors", () => {
  it("matches the official AWS S3 presigned GET reference vector", async () => {
    const signed = await signAwsSigV4Query({
      method: "GET",
      host: "examplebucket.s3.amazonaws.com",
      canonicalPath: "/test.txt",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "s3",
      now: new Date("2013-05-24T00:00:00.000Z"),
      expiresSeconds: 86400,
    });

    expect(signed.canonicalRequest).toBe(
      [
        "GET",
        "/test.txt",
        "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host",
        "host:examplebucket.s3.amazonaws.com",
        "",
        "host",
        "UNSIGNED-PAYLOAD",
      ].join("\n"),
    );
    expect(signed.stringToSign).toBe(
      [
        "AWS4-HMAC-SHA256",
        "20130524T000000Z",
        "20130524/us-east-1/s3/aws4_request",
        "3bfa292879f6447bbcda7001decf97f4a54dc650c8942174ae0a9121cf58ad04",
      ].join("\n"),
    );
    expect(signed.signature).toBe(
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
    expect(
      `https://examplebucket.s3.amazonaws.com/test.txt?${signed.canonicalQuery}&X-Amz-Signature=${signed.signature}`,
    ).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("matches a path-style presigned GET reference with response overrides and special characters", async () => {
    const result = await presignR2Url({
      credentials,
      method: "GET",
      key: "files/a b+c/hello (1)~!*.txt",
      expiresSeconds: 120,
      responseContentDisposition: 'attachment; filename="hello.txt"',
      responseContentType: "application/octet-stream",
      now: NOW,
    });

    const url = new URL(result.url);
    expect(url.origin).toBe("https://acct.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/my-bucket/files/a%20b%2Bc/hello%20%281%29~%21%2A.txt");
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Credential")).toBe(
      "test-access-key/20260102/auto/s3/aws4_request",
    );
    expect(url.searchParams.get("X-Amz-Date")).toBe("20260102T030405Z");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("120");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("response-content-disposition")).toBe(
      'attachment; filename="hello.txt"',
    );
    expect(url.searchParams.get("response-content-type")).toBe("application/octet-stream");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(
      "824cb90fcce4f90b293be0ac8ac1bd994c5ece71c1b16e2c3c2104aee8bcf95e",
    );
    expect(result.requiredHeaders).toEqual({});
    expect(result.expiresAt).toBe(NOW.getTime() + 120_000);
  });

  it("matches a path-style presigned PUT reference and signs content headers", async () => {
    const result = await presignR2Url({
      credentials,
      method: "PUT",
      key: "files/a b+c/hello (1)~!*.txt",
      contentType: "image/png",
      contentLength: 123,
      expiresSeconds: 120,
      now: NOW,
    });

    const url = new URL(result.url);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(
      "fc883fdc6e131419b51f5dd028f94e03a390c8ce8b0c5faf4a3c2a25499dc0f8",
    );
    expect(result.requiredHeaders).toEqual({
      "content-type": "image/png",
      "content-length": "123",
    });
  });

  it("matches a path-style presigned HEAD reference", async () => {
    const result = await presignR2Url({
      credentials,
      method: "HEAD",
      key: "files/a b+c/hello (1)~!*.txt",
      expiresSeconds: 120,
      now: NOW,
    });
    const url = new URL(result.url);
    expect(url.pathname).toBe("/my-bucket/files/a%20b%2Bc/hello%20%281%29~%21%2A.txt");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(
      "414a9e4e7c34704962cbcfec55ab82b529d5142e43d28aca34eb0a5892609fe1",
    );
    expect(result.requiredHeaders).toEqual({});
  });

  it("signs deterministically for identical inputs and changes with the object key", async () => {
    const input = { credentials, method: "GET" as const, key: "a.txt", now: NOW };
    const first = await presignR2Url(input);
    const second = await presignR2Url(input);
    const other = await presignR2Url({ ...input, key: "b.txt" });
    expect(first.url).toBe(second.url);
    expect(other.url).not.toBe(first.url);
  });
});

describe("R2 object path and query encoding", () => {
  it("encodes spaces, Unicode, and reserved characters per RFC 3986 while preserving separators", async () => {
    const result = await presignR2Url({
      credentials,
      method: "GET",
      key: "uploads/2026/✓ résumé (final)?.pdf",
      now: NOW,
    });
    const url = new URL(result.url);
    expect(url.pathname).toBe(
      "/my-bucket/uploads/2026/%E2%9C%93%20r%C3%A9sum%C3%A9%20%28final%29%3F.pdf",
    );
    expect(url.pathname.split("/").length).toBe(5);
  });

  it("keeps an endpoint path prefix and signs the final canonical path", async () => {
    const result = await presignR2Url({
      credentials: { ...credentials, endpoint: "https://acct.r2.cloudflarestorage.com/prefix/" },
      method: "GET",
      key: "dir/file name.txt",
      now: NOW,
    });
    const url = new URL(result.url);
    expect(url.pathname).toBe("/prefix/my-bucket/dir/file%20name.txt");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sorts canonical response query parameters by name", async () => {
    const result = await presignR2Url({
      credentials,
      method: "GET",
      key: "report.txt",
      responseContentDisposition: 'attachment; filename="report.txt"',
      responseContentType: "text/plain",
      now: NOW,
    });
    const rawQuery = result.url.slice(result.url.indexOf("?") + 1);
    const beforeSignature = rawQuery.split("&X-Amz-Signature=")[0]!;
    const names = beforeSignature.split("&").map((pair) => pair.split("=")[0]!);
    expect(names).toEqual([...names].sort());
  });
});

describe("GET response overrides and XSS-safe content type clamping", () => {
  it.each([
    "text/html",
    "TEXT/HTML; charset=utf-8",
    "image/svg+xml",
    "IMAGE/SVG+XML; charset=utf-8",
    "application/xhtml+xml",
  ])("clamps active type %s to application/octet-stream", async (activeType) => {
    expect(safeDownloadContentType(activeType)).toBe("application/octet-stream");
    const result = await presignR2Url({
      credentials,
      method: "GET",
      key: "page",
      expiresSeconds: 60,
      responseContentType: activeType,
      now: NOW,
    });
    const url = new URL(result.url);
    expect(url.searchParams.get("response-content-type")).toBe("application/octet-stream");
    expect(url.toString()).not.toContain(encodeURIComponent(activeType.split(";")[0]!.trim()));
  });

  it("preserves passive MIME types and applies response-content-disposition", async () => {
    expect(safeDownloadContentType(" text/plain; charset=utf-8 ")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(safeDownloadContentType("image/png")).toBe("image/png");
    expect(safeDownloadContentType("")).toBe("application/octet-stream");

    const result = await presignR2Url({
      credentials,
      method: "GET",
      key: "notes.txt",
      responseContentDisposition: 'attachment; filename="notes.txt"',
      responseContentType: "text/plain; charset=utf-8",
      now: NOW,
    });
    const url = new URL(result.url);
    expect(url.searchParams.get("response-content-disposition")).toBe(
      'attachment; filename="notes.txt"',
    );
    expect(url.searchParams.get("response-content-type")).toBe("text/plain; charset=utf-8");
  });

  it("ignores response overrides on PUT and HEAD", async () => {
    const head = await presignR2Url({
      credentials,
      method: "HEAD",
      key: "x",
      responseContentType: "text/html",
      responseContentDisposition: "attachment",
      now: NOW,
    });
    expect(new URL(head.url).searchParams.get("response-content-type")).toBeNull();
    expect(new URL(head.url).searchParams.get("response-content-disposition")).toBeNull();
  });
});

describe("expiry clamping and PUT header requirements", () => {
  it("clamps PUT expiry to 1..120 seconds", async () => {
    const high = await presignR2Url({
      credentials,
      method: "PUT",
      key: "k",
      contentType: "application/pdf",
      contentLength: 10,
      expiresSeconds: 999,
      now: NOW,
    });
    expect(new URL(high.url).searchParams.get("X-Amz-Expires")).toBe("120");
    expect(high.expiresAt).toBe(NOW.getTime() + 120_000);

    const low = await presignR2Url({
      credentials,
      method: "PUT",
      key: "k",
      contentType: "application/pdf",
      contentLength: 10,
      expiresSeconds: 0,
      now: NOW,
    });
    expect(new URL(low.url).searchParams.get("X-Amz-Expires")).toBe("1");
    expect(low.expiresAt).toBe(NOW.getTime() + 1_000);
  });

  it("clamps GET and HEAD expiry to 1..300 seconds and defaults to 300", async () => {
    for (const method of ["GET", "HEAD"] as const) {
      const high = await presignR2Url({
        credentials,
        method,
        key: "k",
        expiresSeconds: 9_999,
        now: NOW,
      });
      expect(new URL(high.url).searchParams.get("X-Amz-Expires")).toBe("300");
      expect(high.expiresAt).toBe(NOW.getTime() + 300_000);

      const low = await presignR2Url({
        credentials,
        method,
        key: "k",
        expiresSeconds: -20,
        now: NOW,
      });
      expect(new URL(low.url).searchParams.get("X-Amz-Expires")).toBe("1");

      const fallback = await presignR2Url({ credentials, method, key: "k", now: NOW });
      expect(new URL(fallback.url).searchParams.get("X-Amz-Expires")).toBe("300");
    }
  });

  it("rejects PUT without content-type or valid content-length", async () => {
    await expect(
      presignR2Url({ credentials, method: "PUT", key: "k", contentLength: 1, now: NOW }),
    ).rejects.toThrow("put_requires_content_type");
    await expect(
      presignR2Url({ credentials, method: "PUT", key: "k", contentType: "image/png", now: NOW }),
    ).rejects.toThrow("put_requires_valid_content_length");
    await expect(
      presignR2Url({
        credentials,
        method: "PUT",
        key: "k",
        contentType: "image/png",
        contentLength: -1,
        now: NOW,
      }),
    ).rejects.toThrow("put_requires_valid_content_length");
  });

  it("normalizes signed content-type whitespace and rejects empty keys", async () => {
    const result = await presignR2Url({
      credentials,
      method: "PUT",
      key: "k",
      contentType: "  text/plain;   charset=utf-8  ",
      contentLength: 0,
      now: NOW,
    });
    expect(result.requiredHeaders).toEqual({
      "content-type": "text/plain; charset=utf-8",
      "content-length": "0",
    });
    await expect(presignR2Url({ credentials, method: "GET", key: "", now: NOW })).rejects.toThrow(
      "invalid_object_key",
    );
  });
});

describe("parseR2S3Credentials", () => {
  it("parses env.FILES_S3 JSON and defaults region to auto", () => {
    expect(
      parseR2S3Credentials(
        JSON.stringify({
          endpoint: "https://abc.r2.cloudflarestorage.com/",
          bucketName: "files",
          accessKeyId: "AKID",
          secretAccessKey: "SECRET",
          extra: "ignored",
        }),
      ),
    ).toEqual({
      endpoint: "https://abc.r2.cloudflarestorage.com",
      bucketName: "files",
      region: "auto",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
    });
  });

  it("keeps an explicit region", () => {
    expect(
      parseR2S3Credentials(
        JSON.stringify({
          endpoint: "https://abc.r2.cloudflarestorage.com",
          bucketName: "files",
          region: "auto",
          accessKeyId: "AKID",
          secretAccessKey: "SECRET",
        }),
      )?.region,
    ).toBe("auto");
  });

  it.each([
    undefined,
    "",
    "   ",
    "{",
    "[]",
    "null",
    JSON.stringify({ endpoint: "https://abc.r2.cloudflarestorage.com", bucketName: "files" }),
    JSON.stringify({
      endpoint: "http://abc.r2.cloudflarestorage.com",
      bucketName: "files",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
    }),
    JSON.stringify({
      endpoint: "https://abc.r2.cloudflarestorage.com",
      bucketName: " ",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
    }),
    JSON.stringify({
      endpoint: "https://abc.r2.cloudflarestorage.com",
      bucketName: "files",
      region: "",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
    }),
    JSON.stringify({
      endpoint: "https://user:pass@abc.r2.cloudflarestorage.com",
      bucketName: "files",
      accessKeyId: "AKID",
      secretAccessKey: "SECRET",
    }),
  ])("returns null for invalid input %s", (raw) => {
    expect(parseR2S3Credentials(raw)).toBeNull();
  });
});
