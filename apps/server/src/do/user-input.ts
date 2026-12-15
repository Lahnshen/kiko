import { fitImage } from "@earendil-works/pi-durable/images/fit";
import * as Effect from "effect/Effect";
import { Files } from "../files/Files.js";
import { isVisionImageMime } from "../runtime/tools/files.js";

const USER_IMAGE_LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: Math.floor(4.5 * 1024 * 1024) } as const;
const MAX_RAW_USER_IMAGE_BYTES = 20 * 1024 * 1024;
type PhotonProcessor = ReturnType<typeof import("@earendil-works/pi-durable/images/cloudflare")["createCloudflarePhotonImages"]>;
let photonImagesPromise: Promise<PhotonProcessor> | undefined;
const loadPhotonImages = async (): Promise<PhotonProcessor> => {
  if (!photonImagesPromise) {
    photonImagesPromise = import("@earendil-works/pi-durable/images/cloudflare").then(({ createCloudflarePhotonImages }) =>
      createCloudflarePhotonImages(),
    );
  }
  try {
    return await photonImagesPromise;
  } catch (cause) {
    photonImagesPromise = undefined;
    throw cause;
  }
};

export type UserInput = string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;

/** A message as pi reads it: up to four image files it mentions are attached, fitted to the model's image limits. */
export const buildUserInput = Effect.fn("SessionOps.buildUserInput")(function* (text: string) {
  const fileIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string | undefined) => {
    if (!id || seen.has(id) || fileIds.length >= 4) return;
    seen.add(id);
    fileIds.push(id);
  };
  for (const m of text.matchAll(/\((?:kiko|tock)-file:([\w-]+)\)/g)) addId(m[1]);
  for (const m of text.matchAll(/@file:"?([\w-]+)\//g)) addId(m[1]);
  if (fileIds.length === 0) return text as UserInput;

  const files = yield* Files;
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  const notes: string[] = [];
  for (const id of fileIds) {
    const loaded = yield* files.get(id).pipe(Effect.catchCause(() => Effect.succeed(null)));
    if (!loaded) continue;
    if (!isVisionImageMime(loaded.meta.mime) || loaded.bytes.byteLength > MAX_RAW_USER_IMAGE_BYTES) continue;
    const fitted = yield* Effect.promise(async () => fitImage(loaded.bytes, loaded.meta.mime, USER_IMAGE_LIMITS, await loadPhotonImages()));
    if (fitted.kind === "fitted") {
      images.push(fitted.image);
      notes.push(...fitted.notes);
    } else {
      notes.push(fitted.note);
    }
  }
  if (images.length === 0) return text as UserInput;
  const contentText = notes.length > 0 ? `${text}\n\n[Image notes: ${notes.join("; ")}]` : text;
  return [{ type: "text", text: contentText }, ...images] as UserInput;
});
