// Ported from t3code:apps/web/src/lib/imageCompression.ts (bodies verbatim; only imports and the i18n strings differ).
import {
  downscalableImageMimeType,
  fitImageAttachmentSize,
  IMAGE_ATTACHMENT_MAX_EDGE,
} from "../../imageAttachmentSize";
import {
  createCanvas,
  type EncodeCanvas,
  encodeCanvasOnThisThread,
  fitImageToMaxEdge,
  iccProfileIsDisplayP3,
  type ImageSize,
  MAX_IMAGE_METADATA_BYTES,
  readImageColorSpace,
  renderThumbnail,
  renderThumbnailFromBitmap,
} from "./imageCanvas";
import type { ImageWorkerResponse, ImageWorkerResults, ImageWorkerTask } from "./imageCompression.worker";

const MAX_DIMENSION = IMAGE_ATTACHMENT_MAX_EDGE;
/** Bound source decoding: enormous ImageBitmaps can OOM the tab before resizing. */
export const MAX_COMPRESSIBLE_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_HEIC_DECODE_PIXELS = 64_000_000;
const QUALITY_STEPS = [0.92, 0.85, 0.78, 0.68] as const;
const FALLBACK_SCALE_STEPS = [0.75, 0.55] as const;
const HEIC_IMAGE_MIME_TYPE = /^image\/hei(?:c|f)$/i
const HEIC_IMAGE_EXTENSION = /\.(?:heic|heif)$/i

export type ImageCompressionFailureReason = "too-large" | "unreadable";

export type CompressImageFileResult =
  | { ok: true; file: File; recompressed: boolean; imageSize?: ImageSize }
  | { ok: false; reason: ImageCompressionFailureReason };

/** t3code:apps/web/src/lib/imageCompression.ts:55-64 (isHeicImageFile). */
export function isHeicImageFile(file: Pick<File, "name" | "type">): boolean {
  if (HEIC_IMAGE_MIME_TYPE.test(file.type)) {
    return true
  }
  return (
    (file.type === "" || file.type.toLowerCase() === "application/octet-stream") &&
    HEIC_IMAGE_EXTENSION.test(file.name)
  )
}

interface HeicMetadataBox {
  payloadOffset: number;
  endOffset: number;
}

/** t3code:apps/web/src/lib/imageCompression.ts:71-99 (findHeicMetadataBox). */
function findHeicMetadataBox(
  view: DataView,
  startOffset: number,
  endOffset: number,
  type: number,
): HeicMetadataBox | null {
  let offset = startOffset;
  while (offset + 8 <= endOffset) {
    let size = view.getUint32(offset);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > endOffset) return null;
      const extendedSize = view.getBigUint64(offset + 8);
      if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(extendedSize);
      headerSize = 16;
    } else if (size === 0) {
      size = endOffset - offset;
    }
    if (size < headerSize || size > endOffset - offset) return null;

    const nextOffset = offset + size;
    if (view.getUint32(offset + 4) === type) {
      return { payloadOffset: offset + headerSize, endOffset: nextOffset };
    }
    offset = nextOffset;
  }
  return null;
}

/** t3code:apps/web/src/lib/imageCompression.ts:101-110 (heicColorIsDisplayP3). */
function heicColorIsDisplayP3(view: DataView, box: HeicMetadataBox): boolean {
  if (box.payloadOffset + 6 > box.endOffset) return false;
  const colorType = view.getUint32(box.payloadOffset);
  if (colorType === 0x6e636c78) return view.getUint16(box.payloadOffset + 4) === 12;
  if (colorType === 0x70726f66 || colorType === 0x72494343) {
    return iccProfileIsDisplayP3(view, box.payloadOffset + 4, box.endOffset);
  }
  return false;
}

type HeicMetadataResult =
  | { ok: true; displayP3: boolean }
  | { ok: false; reason: ImageCompressionFailureReason };

/** t3code:apps/web/src/lib/imageCompression.ts:116-156 (readHeicMetadata). */
async function readHeicMetadata(file: File): Promise<HeicMetadataResult> {
  const unreadable = { ok: false, reason: "unreadable" } as const;
  const metadata = await file.slice(0, MAX_IMAGE_METADATA_BYTES).arrayBuffer();
  const view = new DataView(metadata);
  const meta = findHeicMetadataBox(view, 0, view.byteLength, 0x6d657461);
  if (!meta || meta.payloadOffset + 4 > meta.endOffset) return unreadable;
  const properties = findHeicMetadataBox(view, meta.payloadOffset + 4, meta.endOffset, 0x69707270);
  if (!properties) return unreadable;
  const containers = findHeicMetadataBox(
    view,
    properties.payloadOffset,
    properties.endOffset,
    0x6970636f,
  );
  if (!containers) return unreadable;

  let offset = containers.payloadOffset;
  let foundImageDimensions = false;
  while (offset < containers.endOffset) {
    const image = findHeicMetadataBox(view, offset, containers.endOffset, 0x69737065);
    if (!image) break;
    if (image.payloadOffset + 12 > image.endOffset) return unreadable;
    const width = view.getUint32(image.payloadOffset + 4);
    const height = view.getUint32(image.payloadOffset + 8);
    if (width === 0 || height === 0) return unreadable;
    if (width > MAX_HEIC_DECODE_PIXELS / height) return { ok: false, reason: "too-large" };
    foundImageDimensions = true;
    offset = image.endOffset;
  }
  if (!foundImageDimensions) return unreadable;

  let displayP3 = false;
  offset = containers.payloadOffset;
  while (!displayP3 && offset < containers.endOffset) {
    const color = findHeicMetadataBox(view, offset, containers.endOffset, 0x636f6c72);
    if (!color) break;
    displayP3 = heicColorIsDisplayP3(view, color);
    offset = color.endOffset;
  }
  return { ok: true, displayP3 };
}

/** t3code:apps/web/src/lib/imageCompression.ts:158-173 (readFileAsDataUrl). */
export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Could not read image data."));
    });
    reader.addEventListener("error", () => {
      reject(reader.error ?? new Error("Failed to read image."));
    });
    reader.readAsDataURL(file);
  });
}

/** t3code:apps/web/src/lib/imageCompression.ts:175-179 (dataUrlLength). */
function dataUrlLength(blob: Blob): number {
  return (
    `data:${blob.type || "application/octet-stream"};base64,`.length + 4 * Math.ceil(blob.size / 3)
  );
}

/** t3code:apps/web/src/lib/imageCompression.ts:191-196 (fileNameForMimeType). */
function fileNameForMimeType(name: string, mimeType: string): string {
  const extension = mimeType === "image/webp" ? ".webp" : ".jpg";
  const dotIndex = name.lastIndexOf(".");
  const base = dotIndex > 0 ? name.slice(0, dotIndex) : name;
  return `${base}${extension}`;
}

/** t3code:apps/web/src/lib/imageCompression.ts:198-203 (canRecompress). */
function canRecompress(): boolean {
  return (
    typeof createImageBitmap === "function" &&
    (typeof OffscreenCanvas === "function" || typeof document !== "undefined")
  );
}

/** Image work for a dedicated worker; `run` answers null when the caller should do the work on this thread. */
export interface ImageWorker {
  readonly ready: () => boolean;
  readonly run: <Task extends ImageWorkerTask>(
    task: Task,
    transfer?: Transferable[],
  ) => Promise<{ value: ImageWorkerResults[Task["kind"]] } | null>;
}

const IMAGE_WORKER_TIMEOUT_MS = 15_000;

/** An image worker started from `spawn` on first use; after it fails, every task runs on this thread. */
export function createImageWorker(spawn: () => Worker): ImageWorker {
  let worker: Worker | null = null;
  let unavailable = false;
  let nextId = 0;
  const pending = new Map<number, (response: ImageWorkerResponse | null) => void>();

  const settle = (id: number, response: ImageWorkerResponse | null) => {
    const resolve = pending.get(id);
    pending.delete(id);
    resolve?.(response);
  };

  const failAll = () => {
    unavailable = true;
    worker?.terminate();
    worker = null;
    for (const id of Array.from(pending.keys())) settle(id, null);
  };

  const start = (): Worker | null => {
    if (worker || unavailable || typeof Worker !== "function") return worker;
    try {
      worker = spawn();
    } catch {
      unavailable = true;
      return null;
    }
    worker.addEventListener("message", (event: MessageEvent<ImageWorkerResponse>) =>
      settle(event.data.id, event.data),
    );
    worker.addEventListener("messageerror", failAll);
    worker.addEventListener("error", failAll);
    return worker;
  };

  return {
    ready: () => start() !== null,
    run: async (task, transfer = []) => {
      const started = start();
      if (!started) return null;
      const id = nextId++;
      const response = await new Promise<ImageWorkerResponse | null>((resolve) => {
        const timer = setTimeout(() => {
          if (pending.has(id)) failAll();
        }, IMAGE_WORKER_TIMEOUT_MS);
        pending.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
        try {
          started.postMessage({ id, task }, transfer);
        } catch {
          failAll();
        }
      });
      return response && "value" in response
        ? { value: response.value as ImageWorkerResults[typeof task["kind"]] }
        : null;
    },
  };
}

/**
 * Chromium runs main-thread canvas encodes as idle tasks (~1 s each on a page with no idle time),
 * and main-thread Blob reads wait behind every busy frame. A worker does neither.
 */
const pageImageWorker = createImageWorker(
  () => new Worker(new URL("./imageCompression.worker.ts", import.meta.url), { type: "module" }),
);

export async function encodeCanvas(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  colorSpace: PredefinedColorSpace,
  quality: number,
  mimeType: string,
  worker = pageImageWorker,
): Promise<Blob | null> {
  if (typeof OffscreenCanvas === "function" && canvas instanceof OffscreenCanvas && worker.ready()) {
    const bitmap = await createImageBitmap(canvas);
    // The worker may have failed during the snapshot; then this falls back below.
    const encoded = await worker.run(
      { kind: "encode", bitmap, colorSpace, mimeType, quality },
      [bitmap],
    );
    if (encoded) return encoded.value;
    bitmap.close();
  }
  return encodeCanvasOnThisThread(canvas, colorSpace, quality, mimeType);
}

const encodeWith =
  (worker: ImageWorker): EncodeCanvas =>
  (canvas, colorSpace, quality, mimeType) =>
    encodeCanvas(canvas, colorSpace, quality, mimeType, worker);

const composerThumbnails = new WeakMap<File, Promise<string | null>>();
const settledComposerThumbnails = new WeakMap<File, string | null>();

/** t3code:apps/web/src/lib/imageCompression.ts:279-286 (cacheComposerImageThumbnail). */
function cacheComposerImageThumbnail(
  file: File,
  thumbnail: Promise<string | null>,
): Promise<string | null> {
  composerThumbnails.set(file, thumbnail);
  void thumbnail.then((src) => settledComposerThumbnails.set(file, src));
  return thumbnail;
}

/** `undefined` until the thumbnail settles, so a tile can paint a known thumbnail immediately. */
export function readComposerImageThumbnail(file: File): string | null | undefined {
  return settledComposerThumbnails.get(file);
}

export function createComposerImageThumbnail(file: File, worker = pageImageWorker): Promise<string | null> {
  return (
    composerThumbnails.get(file) ??
    cacheComposerImageThumbnail(file, renderComposerImageThumbnail(file, worker))
  );
}

/** t3code:apps/web/src/lib/imageCompression.ts:317-329 (renderComposerImageThumbnail). */
async function renderComposerImageThumbnail(file: File, worker: ImageWorker): Promise<string | null> {
  if (isHeicImageFile(file)) return prepareHeicImage(file, worker).thumbnail;
  // Placeholders thumbnail the uncompressed source, which can be big enough to OOM the decode.
  if (!canRecompress() || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return null;
  try {
    const inWorker = await worker.run({ kind: "thumbnail", file });
    if (inWorker) return inWorker.value;
    const blob = await renderThumbnail(file, encodeWith(worker));
    return blob ? await readFileAsDataUrl(blob) : null;
  } catch {
    return null;
  }
}

/** t3code:apps/web/src/lib/imageCompression.ts:331-341 (renderComposerImageThumbnailFromBitmap). */
async function renderComposerImageThumbnailFromBitmap(
  bitmap: ImageBitmap,
  colorSpace: PredefinedColorSpace,
  worker: ImageWorker,
): Promise<string | null> {
  try {
    const blob = await renderThumbnailFromBitmap(bitmap, colorSpace, encodeWith(worker));
    return blob ? await readFileAsDataUrl(blob) : null;
  } catch {
    return null;
  }
}

/** t3code:apps/web/src/lib/imageCompression.ts:343-371 (encodeWithinBudget). */
async function encodeWithinBudget(
  bitmap: ImageBitmap,
  colorSpace: PredefinedColorSpace,
  maxDimension: number,
  budgetChars: number,
  worker: ImageWorker,
  preferredMimeType?: "image/jpeg",
): Promise<{ blob: Blob; mimeType: string; imageSize: ImageSize } | null> {
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const target = createCanvas(width, height, colorSpace);
  if (!target) return null;

  // Probe the codec before drawing; JPEG needs a white matte because it has no alpha.
  const mimeType =
    preferredMimeType ??
    ((await encodeCanvas(target.canvas, colorSpace, QUALITY_STEPS[0], "image/webp", worker))
      ? "image/webp"
      : "image/jpeg");

  if (mimeType === "image/jpeg") {
    target.context.fillStyle = "#ffffff";
    target.context.fillRect(0, 0, width, height);
  }
  target.context.drawImage(bitmap, 0, 0, width, height);

  for (const quality of QUALITY_STEPS) {
    const encoded = await encodeCanvas(target.canvas, colorSpace, quality, mimeType, worker);
    if (!encoded) break;
    if (dataUrlLength(encoded) <= budgetChars) {
      return { blob: encoded, mimeType, imageSize: { width, height } };
    }
  }
  return null;
}

type ReencodeResult =
  | { ok: true; blob: Blob; mimeType: string; imageSize: ImageSize }
  | { ok: false; reason: ImageCompressionFailureReason };

/** t3code:apps/web/src/lib/imageCompression.ts:383-434 (reencodeWithinBudget). */
async function reencodeWithinBudget(
  file: File,
  budgetChars: number,
  worker: ImageWorker,
  preferredMimeType?: "image/jpeg",
): Promise<ReencodeResult> {
  if (!canRecompress()) {
    return { ok: false, reason: "too-large" };
  }

  let bitmap: ImageBitmap;
  let colorSpace: PredefinedColorSpace;
  try {
    colorSpace = await readImageColorSpace(file);
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  try {
    // Shrink the previous target; using MAX_DIMENSION leaves smaller images unchanged.
    const baseDimension = Math.min(MAX_DIMENSION, Math.max(bitmap.width, bitmap.height));
    let encodeFailed = false;
    for (const dimensionScale of [1, ...FALLBACK_SCALE_STEPS]) {
      const targetDimension = Math.max(1, Math.round(baseDimension * dimensionScale));
      let encoded: Awaited<ReturnType<typeof encodeWithinBudget>>;
      try {
        encoded = await encodeWithinBudget(
          bitmap,
          colorSpace,
          targetDimension,
          budgetChars,
          worker,
          preferredMimeType,
        );
      } catch {
        encodeFailed = true;
        continue;
      }
      encodeFailed = false;
      if (encoded) {
        return {
          ok: true,
          blob: encoded.blob,
          mimeType: encoded.mimeType,
          imageSize: encoded.imageSize,
        };
      }
    }
    return { ok: false, reason: encodeFailed ? "unreadable" : "too-large" };
  } finally {
    bitmap.close();
  }
}

/** t3code:apps/web/src/lib/imageCompression.ts:471-491 (fitImageFileToMaxEdge). */
async function fitImageFileToMaxEdge(
  file: File,
  worker: ImageWorker,
): Promise<{ file: File; imageSize: ImageSize } | null> {
  const mimeType = downscalableImageMimeType(file.type);
  if (!mimeType || !canRecompress() || file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return null;
  try {
    const fitted =
      (await worker.run({ kind: "fit", file, mimeType, quality: QUALITY_STEPS[0] })) ??
      ({ value: await fitImageToMaxEdge(file, mimeType, QUALITY_STEPS[0], encodeWith(worker)) } as const);
    if (!fitted.value) return null;
    return {
      file: new File([fitted.value.blob], file.name, {
        type: mimeType,
        lastModified: file.lastModified,
      }),
      imageSize: fitted.value.imageSize,
    };
  } catch {
    return null;
  }
}

/** t3code:apps/web/src/lib/imageCompression.ts:493-527 (compressImageToByteLimit). */
export async function compressImageToByteLimit(
  file: File,
  maxBytes: number,
  options?: { preferredMimeType?: "image/jpeg"; sourceSizeBytes?: number },
  worker = pageImageWorker,
): Promise<CompressImageFileResult> {
  const fitted = await fitImageFileToMaxEdge(file, worker);
  if (fitted && fitted.file.size <= maxBytes) {
    return { ok: true, file: fitted.file, recompressed: true, imageSize: fitted.imageSize };
  }
  if (!fitted && file.size <= maxBytes) {
    return { ok: true, file, recompressed: false };
  }
  if ((options?.sourceSizeBytes ?? file.size) > MAX_COMPRESSIBLE_SOURCE_BYTES) {
    return { ok: false, reason: "too-large" };
  }
  const budgetChars = Math.floor(maxBytes / 3) * 4;
  const reencoded = await reencodeWithinBudget(
    fitted?.file ?? file,
    budgetChars,
    worker,
    options?.preferredMimeType,
  );
  if (!reencoded.ok) {
    return reencoded;
  }
  return {
    ok: true,
    file: new File(
      [reencoded.blob],
      fileNameForMimeType(file.name || "image", reencoded.mimeType),
      { type: reencoded.mimeType },
    ),
    recompressed: true,
    imageSize: reencoded.imageSize,
  };
}

const heicPreparations = new WeakMap<
  File,
  { image: Promise<CompressImageFileResult>; thumbnail: Promise<string | null> }
>();
// Preparing tiles share full-size decodes, so keep only one HEIC bitmap alive at a time.
let heicPreparationQueue = Promise.resolve();

/** t3code:apps/web/src/lib/imageCompression.ts:536-553 (prepareHeicImage). */
function prepareHeicImage(file: File, worker: ImageWorker) {
  const cached = heicPreparations.get(file);
  if (cached) return cached;
  let resolveThumbnail!: (src: string | null) => void;
  const thumbnail = new Promise<string | null>((resolve) => {
    resolveThumbnail = resolve;
  });
  const image = heicPreparationQueue
    .then(() => convertHeicImage(file, resolveThumbnail, worker))
    .finally(() => resolveThumbnail(null));
  heicPreparationQueue = image.then(
    () => undefined,
    () => undefined,
  );
  const preparation = { image, thumbnail };
  heicPreparations.set(file, preparation);
  return preparation;
}

/** t3code:apps/web/src/lib/imageCompression.ts:555-564 (readPixelsAsDisplayP3). */
async function readPixelsAsDisplayP3(
  bitmap: ImageBitmap,
  { width, height }: ImageSize,
): Promise<ImageBitmap | undefined> {
  const raw = createCanvas(width, height, "srgb");
  if (!raw) return undefined;
  raw.context.drawImage(bitmap, 0, 0, width, height);
  const pixels = raw.context.getImageData(0, 0, width, height);
  return createImageBitmap(new ImageData(pixels.data, width, height, { colorSpace: "display-p3" }));
}

/**
 * Decode HEIC off the main thread by reusing the shared `imageDecode.worker.ts` bundle (avoiding a duplicate ~790 KB gz
 * `heic-to` chunk on the main thread).
 */
async function decodeHeicInWorker(file: File): Promise<ImageBitmap | undefined> {
  if (typeof Worker !== "function" || typeof createImageBitmap !== "function") return undefined;
  const worker = new Worker(new URL("../../lib/imageDecode.worker.ts", import.meta.url), {
    type: "module",
  });
  try {
    const bytes = await file.arrayBuffer();
    const blob = await new Promise<Blob>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("HEIC decode timed out.")), 30_000);
      worker.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("HEIC decoder worker failed."));
      });
      worker.addEventListener("message", (event: MessageEvent<{ blob?: Blob; message?: string }>) => {
        clearTimeout(timer);
        if (event.data.blob) resolve(event.data.blob);
        else reject(new Error(event.data.message ?? "Could not decode HEIC image."));
      });
      worker.postMessage({ bytes, heif: true }, [bytes]);
    });
    return await createImageBitmap(blob);
  } finally {
    worker.terminate();
  }
}

/** t3code:apps/web/src/lib/imageCompression.ts:566-621 (convertHeicImage). */
async function convertHeicImage(
  file: File,
  onThumbnail: (src: string | null) => void,
  worker: ImageWorker,
): Promise<CompressImageFileResult> {
  if (file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) {
    return { ok: false, reason: "too-large" };
  }

  let bitmap: ImageBitmap | undefined;
  try {
    const metadata = await readHeicMetadata(file);
    if (!metadata.ok) return metadata;
    bitmap =
      typeof createImageBitmap === "function"
        ? await createImageBitmap(file).catch(() => undefined)
        : undefined;
    const decodedNatively = bitmap !== undefined;
    if (!bitmap) {
      bitmap = await decodeHeicInWorker(file);
      if (!bitmap) return { ok: false, reason: "unreadable" };
    }
    const imageSize = fitImageAttachmentSize(bitmap) ?? {
      width: bitmap.width,
      height: bitmap.height,
    };
    // heic-to ignores the color profile and hands back the raw Display P3 values as sRGB.
    if (!decodedNatively && metadata.displayP3) {
      const source = bitmap;
      bitmap = await readPixelsAsDisplayP3(source, imageSize);
      source.close();
      if (!bitmap) return { ok: false, reason: "unreadable" };
    }
    const colorSpace = metadata.displayP3 ? "display-p3" : "srgb";
    const surface = createCanvas(imageSize.width, imageSize.height, colorSpace);
    if (!surface) return { ok: false, reason: "unreadable" };
    surface.context.drawImage(bitmap, 0, 0, imageSize.width, imageSize.height);
    const [converted] = await Promise.all([
      encodeCanvas(surface.canvas, colorSpace, QUALITY_STEPS[0], "image/jpeg", worker),
      renderComposerImageThumbnailFromBitmap(bitmap, colorSpace, worker).then(onThumbnail),
    ]);
    if (!converted) return { ok: false, reason: "unreadable" };
    return {
      ok: true,
      file: new File([converted], fileNameForMimeType(file.name || "image", "image/jpeg"), {
        type: "image/jpeg",
        lastModified: file.lastModified,
      }),
      recompressed: true,
      imageSize,
    };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    bitmap?.close();
  }
}

/** t3code:apps/web/src/lib/imageCompression.ts:623-636 (prepareImageForAttachment). */
export async function prepareImageForAttachment(
  file: File,
  maxBytes: number,
  worker = pageImageWorker,
): Promise<CompressImageFileResult> {
  if (!isHeicImageFile(file)) return compressImageToByteLimit(file, maxBytes, undefined, worker);
  const prepared = await prepareHeicImage(file, worker).image;
  if (!prepared.ok || prepared.file.size <= maxBytes) return prepared;
  const result = await compressImageToByteLimit(
    prepared.file,
    maxBytes,
    { preferredMimeType: "image/jpeg", sourceSizeBytes: file.size },
    worker,
  );

  return result.ok ? { ...result, recompressed: true } : result;
}
