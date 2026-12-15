import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const normalizeMime = (mimeType: string): string => {
  const essence = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (essence === "image/jpg") return "image/jpeg";
  if (essence === "image/x-png") return "image/png";
  return essence;
};

const startsWith = (bytes: Uint8Array, offset: number, expected: readonly number[]): boolean => {
  if (bytes.length < offset + expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (bytes[offset + index] !== expected[index]) return false;
  }
  return true;
};

const startsWithAscii = (bytes: Uint8Array, offset: number, text: string): boolean => {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
};

const readPng = (bytes: Uint8Array, view: DataView): ImageDimensions | null => {
  if (bytes.length < 24 || !startsWith(bytes, 0, PNG_SIGNATURE) || !startsWithAscii(bytes, 12, "IHDR")) return null;
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
};

const readGif = (bytes: Uint8Array, view: DataView): ImageDimensions | null => {
  if (bytes.length < 10 || (!startsWithAscii(bytes, 0, "GIF87a") && !startsWithAscii(bytes, 0, "GIF89a"))) return null;
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return width > 0 && height > 0 ? { width, height } : null;
};

const readJpeg = (bytes: Uint8Array): ImageDimensions | null => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset]!;
    offset += 1;
    // TEM, restart markers, SOI, and EOI stand alone without a length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) return null;
      continue;
    }
    // Start of Scan: image entropy data follows, so no frame header can appear after it.
    if (marker === 0xda) return null;
    if (offset + 2 > bytes.length) return null;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2) return null;
    // SOF0..SOF15 except DHT (C4), JPG (C8), and DAC (CC), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 7 > bytes.length) return null;
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
};

const readWebp = (bytes: Uint8Array, view: DataView): ImageDimensions | null => {
  if (bytes.length < 16 || !startsWithAscii(bytes, 0, "RIFF") || !startsWithAscii(bytes, 8, "WEBP")) return null;
  if (startsWithAscii(bytes, 12, "VP8 ")) {
    if (bytes.length < 30) return null;
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (startsWithAscii(bytes, 12, "VP8L")) {
    if (bytes.length < 25) return null;
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (startsWithAscii(bytes, 12, "VP8X")) {
    if (bytes.length < 30) return null;
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    return { width, height };
  }
  return null;
};

const readBmp = (bytes: Uint8Array, view: DataView): ImageDimensions | null => {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const width = view.getInt32(18, true);
  const height = Math.abs(view.getInt32(22, true));
  return width > 0 && height > 0 ? { width, height } : null;
};

/**
 * Reads the width and height an image declares in its binary header without decoding a pixel. Returns null when the
 * bytes are too short, do not match the declared format, or carry a non-positive size.
 */
export function readImageDimensions(bytes: Uint8Array, mimeType: string): ImageDimensions | null {
  const mime = normalizeMime(mimeType);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (mime) {
    case "image/png":
      return readPng(bytes, view);
    case "image/gif":
      return readGif(bytes, view);
    case "image/jpeg":
      return readJpeg(bytes);
    case "image/webp":
      return readWebp(bytes, view);
    case "image/bmp":
      return readBmp(bytes, view);
    default:
      return null;
  }
}

const base64Length = (byteLength: number): number => Math.ceil(byteLength / 3) * 4;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const toBase64 = (bytes: Uint8Array): string => {
  const parts: string[] = [];
  const chunkSize = 3 * 4096;
  const length = bytes.length;
  for (let start = 0; start < length; start += chunkSize) {
    const end = Math.min(start + chunkSize, length);
    let chunk = "";
    for (let index = start; index < end; index += 3) {
      const b0 = bytes[index]!;
      const hasB1 = index + 1 < length;
      const hasB2 = index + 2 < length;
      const b1 = hasB1 ? bytes[index + 1]! : 0;
      const b2 = hasB2 ? bytes[index + 2]! : 0;
      chunk += BASE64_ALPHABET[b0 >> 2]!;
      chunk += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)]!;
      chunk += hasB1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)]! : "=";
      chunk += hasB2 ? BASE64_ALPHABET[b2 & 0x3f]! : "=";
    }
    parts.push(chunk);
  }
  return parts.join("");
};

/**
 * A zero-WASM `ImageProcessor`: it reads dimensions from the binary header and passes an already-supported, within-limit
 * image through as base64. Images that need rotation, resizing, transcoding, or decoding validation cannot be prepared
 * here and return undefined, which `fitImage` turns into a clean omission note instead of committing an oversized image.
 */
export const liteImageProcessor: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    const mime = normalizeMime(mimeType);
    if (!INLINE_IMAGE_TYPES.has(mime)) return undefined;
    const dimensions = readImageDimensions(bytes, mime);
    if (!dimensions) return undefined;
    if (dimensions.width > limits.maxWidth || dimensions.height > limits.maxHeight) return undefined;
    if (base64Length(bytes.byteLength) > limits.maxBytes) return undefined;
    return { data: toBase64(bytes), mimeType: mime };
  },
};
