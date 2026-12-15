import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { describe, expect, it } from "vitest";
import { liteImageProcessor, readImageDimensions } from "../src/do/image-fit-lite.js";

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const be16 = (value: number) => [value >> 8, value & 0xff];
const be32 = (value: number) => [...be16(value >>> 16), ...be16(value & 0xffff)];
const le16 = (value: number) => [value & 0xff, value >> 8];
const le24 = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff];
const le32 = (value: number) => [...le16(value & 0xffff), ...le16(value >>> 16)];

const png = (width: number, height: number): Uint8Array =>
  Uint8Array.from([
    0x89,
    ...ascii("PNG\r\n\x1a\n"),
    ...be32(13),
    ...ascii("IHDR"),
    ...be32(width),
    ...be32(height),
    8,
    6,
    0,
    0,
    0,
  ]);

const gif = (width: number, height: number): Uint8Array =>
  Uint8Array.from([...ascii("GIF89a"), ...le16(width), ...le16(height), 0, 0, 0]);

const jpeg = (width: number, height: number, sof = 0xc0): Uint8Array =>
  Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xe0,
    ...be16(4),
    0,
    0,
    0xff,
    sof,
    ...be16(17),
    8,
    ...be16(height),
    ...be16(width),
    3,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ]);

const webp = (chunk: string, payload: number[]): Uint8Array =>
  Uint8Array.from([
    ...ascii("RIFF"),
    ...le32(4 + 8 + payload.length),
    ...ascii("WEBP"),
    ...ascii(chunk),
    ...le32(payload.length),
    ...payload,
  ]);

const bytesOfBase64 = (data: string): Uint8Array =>
  Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

const bmp = (width: number, height: number, topDown = false): Uint8Array => {
  const bytes = new Uint8Array(54);
  bytes.set(ascii("BM"), 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(2, 54, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, topDown ? -height : height, true);
  return bytes;
};

describe("readImageDimensions", () => {
  it("reads PNG, GIF, JPEG, WebP, and BMP headers", () => {
    expect(readImageDimensions(png(640, 480), "image/png")).toEqual({ width: 640, height: 480 });
    expect(readImageDimensions(gif(320, 200), "image/gif")).toEqual({ width: 320, height: 200 });
    expect(readImageDimensions(jpeg(1920, 1080), "image/jpeg")).toEqual({ width: 1920, height: 1080 });
    expect(readImageDimensions(jpeg(800, 600, 0xc2), "image/jpeg")).toEqual({ width: 800, height: 600 });
    expect(readImageDimensions(bmp(128, 64), "image/bmp")).toEqual({ width: 128, height: 64 });
    expect(readImageDimensions(bmp(128, 64, true), "image/bmp")).toEqual({ width: 128, height: 64 });
  });

  it("reads lossy, lossless, and extended WebP chunk sizes", () => {
    const lossy = webp("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(1024), ...le16(768)]);
    const lossless = webp("VP8L", [0x2f, ...le32((800 - 1) | ((600 - 1) << 14))]);
    const extended = webp("VP8X", [0, 0, 0, 0, ...le24(4096 - 1), ...le24(3072 - 1)]);

    expect(readImageDimensions(lossy, "image/webp")).toEqual({ width: 1024, height: 768 });
    expect(readImageDimensions(lossless, "image/webp")).toEqual({ width: 800, height: 600 });
    expect(readImageDimensions(extended, "image/webp")).toEqual({ width: 4096, height: 3072 });
  });

  it("returns null for truncated, mismatched, or non-image bytes", () => {
    expect(readImageDimensions(new Uint8Array(0), "image/png")).toBeNull();
    expect(readImageDimensions(png(10, 10).subarray(0, 12), "image/png")).toBeNull();
    expect(readImageDimensions(gif(10, 10), "image/png")).toBeNull();
    expect(readImageDimensions(Uint8Array.from(ascii("not an image")), "image/jpeg")).toBeNull();
    expect(readImageDimensions(png(10, 10), "image/svg+xml")).toBeNull();
  });
});

describe("liteImageProcessor", () => {
  const limits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 1024 * 1024 };

  it("passes an under-limit supported image through as base64", async () => {
    const bytes = png(64, 48);
    const prepared = await liteImageProcessor.prepare(bytes, "image/png", limits);
    expect(prepared).toEqual({ mimeType: "image/png", data: expect.any(String) });
    expect(bytesOfBase64(prepared!.data)).toEqual(bytes);
  });

  it("fits through pi-durable's fitImage without requesting a resize", async () => {
    const bytes = png(1, 1);
    const fitted = await fitImage(bytes, "image/png", limits, liteImageProcessor);
    expect(fitted.kind).toBe("fitted");
    if (fitted.kind === "fitted") {
      expect(fitted.notes).toEqual([]);
      expect(fitted.image.mimeType).toBe("image/png");
      expect(bytesOfBase64(fitted.image.data)).toEqual(bytes);
    }
  });

  it("omits an image over maxWidth/maxHeight or maxBytes cleanly with a note", async () => {
    expect(await liteImageProcessor.prepare(png(4000, 100), "image/png", limits)).toBeUndefined();
    expect(await liteImageProcessor.prepare(png(100, 4000), "image/png", limits)).toBeUndefined();

    const big = png(100, 100);
    const tinyByteLimit = { ...limits, maxBytes: 32 };
    expect(await liteImageProcessor.prepare(big, "image/png", tinyByteLimit)).toBeUndefined();

    const fitted = await fitImage(big, "image/png", tinyByteLimit, liteImageProcessor);
    expect(fitted.kind).toBe("omitted");
    if (fitted.kind === "omitted") expect(fitted.note).toContain("image/png");
  });

  it("returns undefined for formats it cannot convert or bytes it cannot read", async () => {
    expect(await liteImageProcessor.prepare(bmp(10, 10), "image/bmp", limits)).toBeUndefined();
    expect(await liteImageProcessor.prepare(Uint8Array.from([1, 2, 3]), "image/png", limits)).toBeUndefined();
  });
});
