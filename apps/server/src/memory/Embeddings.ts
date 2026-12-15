import type { Credential } from "@earendil-works/pi-ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { Env } from "../env.js";
import { DoEnv } from "../platform/DoEnv.js";
import { CREDENTIAL_PREFIX, decodeVaultCredential } from "../runtime/credentials.js";
import { Vault } from "../storage/Vault.js";

const DEFAULT_OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
const OPENAI_EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";
const RRF_K = 60;

/** Why an embedding call failed. The message keeps the code the memory tools and logs have always shown. */
export class EmbeddingFailed extends Schema.TaggedError<EmbeddingFailed>()("EmbeddingFailed", {
  reason: Schema.Literals([
    "config",
    "credential_missing",
    "http",
    "transport",
    "invalid_response",
    "mismatch",
    "vector_invalid",
  ]),
  provider: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "config":
        return this.detail;
      case "credential_missing":
        return `embedding_credential_missing:${this.provider}`;
      case "http":
        return `embedding_http_${this.detail}`;
      case "transport":
        return `embedding_transport:${this.detail}`;
      case "invalid_response":
        return "embedding_response_invalid";
      case "mismatch":
        return `embedding_response_mismatch:expected_${this.detail}`;
      case "vector_invalid":
        return "embedding_vector_invalid";
    }
  }
}

const isEmbeddingFailed = Schema.is(EmbeddingFailed);

const EmbeddingResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      index: Schema.optional(Schema.Number),
      embedding: Schema.Array(Schema.Number),
    }),
  ),
});

type Target = { readonly provider: string; readonly model: string; readonly url: string };

/** EMBEDDING_MODEL (`provider/model` or a bare OpenAI model) and EMBEDDING_URL; neither set means embeddings are off. */
const parseTarget = (
  env: Pick<Env, "EMBEDDING_MODEL" | "EMBEDDING_URL">,
): Target | EmbeddingFailed | null => {
  const configuredModel = env.EMBEDDING_MODEL?.trim();
  const configuredUrl = env.EMBEDDING_URL?.trim();
  if (!configuredModel && !configuredUrl) return null;
  let provider = "openai";
  let model = DEFAULT_OPENAI_EMBEDDING_MODEL;
  if (configuredModel) {
    const slash = configuredModel.indexOf("/");
    if (slash >= 0) {
      provider = configuredModel.slice(0, slash).trim();
      model = configuredModel.slice(slash + 1).trim();
      if (!provider || !model) {
        return new EmbeddingFailed({
          reason: "config",
          provider,
          detail: `invalid_embedding_model:${configuredModel}`,
        });
      }
    } else {
      model = configuredModel;
    }
  }
  const url = configuredUrl || (provider === "openai" ? OPENAI_EMBEDDINGS_URL : "");
  if (!url)
    return new EmbeddingFailed({
      reason: "config",
      provider,
      detail: `embedding_url_required_for_provider:${provider}`,
    });
  return { provider, model, url };
};

const bearerToken = (credential: Credential | undefined): string | null => {
  if (!credential) return null;
  return credential.type === "api_key"
    ? credential.key?.trim() || null
    : credential.access.trim() || null;
};

/** Text embeddings from the configured provider, authorised by the owner's credential in the vault. */
export class Embeddings extends Context.Service<
  Embeddings,
  {
    readonly configured: boolean;
    readonly embed: (
      texts: readonly string[],
    ) => Effect.Effect<readonly Float32Array[], EmbeddingFailed>;
  }
>()("@kiko/server/memory/Embeddings") {}

const make = Effect.gen(function* () {
  const env = yield* DoEnv;
  const vault = yield* Vault;
  const http = yield* HttpClient.HttpClient;
  const target = parseTarget(env);

  const embed = Effect.fn("Embeddings.embed")(function* (texts: readonly string[]) {
    if (texts.length === 0) return [];
    if (target === null)
      return yield* new EmbeddingFailed({
        reason: "config",
        provider: "",
        detail: "embedding_not_configured",
      });
    if (isEmbeddingFailed(target)) return yield* target;
    const { provider } = target;
    const raw = yield* vault.resolve(`${CREDENTIAL_PREFIX}${provider}`).pipe(Effect.orDie);
    const token = bearerToken(raw ? decodeVaultCredential(raw) : undefined);
    if (!token)
      return yield* new EmbeddingFailed({ reason: "credential_missing", provider, detail: "" });

    const request = HttpClientRequest.post(target.url).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJsonUnsafe({ model: target.model, input: [...texts] }),
    );
    const response = yield* http
      .execute(request)
      .pipe(
        Effect.mapError(
          (cause) =>
            new EmbeddingFailed({
              reason: "transport",
              provider,
              detail: cause.message.slice(0, 300),
            }),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
      return yield* new EmbeddingFailed({
        reason: "http",
        provider,
        detail: `${response.status}:${body.slice(0, 300)}`,
      });
    }
    const rows = (yield* HttpClientResponse.schemaBodyJson(EmbeddingResponse)(response).pipe(
      Effect.mapError(
        () => new EmbeddingFailed({ reason: "invalid_response", provider, detail: "" }),
      ),
    )).data;
    if (rows.length !== texts.length) {
      return yield* new EmbeddingFailed({
        reason: "mismatch",
        provider,
        detail: String(texts.length),
      });
    }
    const ordered = rows.every((row) => typeof row.index === "number")
      ? [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      : rows;
    if (
      ordered.some(
        (row) => row.embedding.length === 0 || row.embedding.some((n) => !Number.isFinite(n)),
      )
    ) {
      return yield* new EmbeddingFailed({ reason: "vector_invalid", provider, detail: "" });
    }
    return ordered.map((row) => new Float32Array(row.embedding));
  });

  return Embeddings.of({ configured: target !== null, embed });
});

export const layer = Layer.effect(Embeddings, make);

const Q8_MAGIC_0 = 0x51; // "Q"
const Q8_MAGIC_1 = 0x38; // "8"
const Q8_VERSION_0 = 0x00;
const Q8_VERSION_1 = 0x01;
const Q8_HEADER_BYTES = 8;

function bytesOf(blob: unknown): Uint8Array | null {
  if (blob instanceof Uint8Array) return blob;
  if (blob instanceof ArrayBuffer) return new Uint8Array(blob);
  if (ArrayBuffer.isView(blob)) {
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  }
  return null;
}

function isQ8Blob(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= Q8_HEADER_BYTES &&
    bytes[0] === Q8_MAGIC_0 &&
    bytes[1] === Q8_MAGIC_1 &&
    bytes[2] === Q8_VERSION_0 &&
    bytes[3] === Q8_VERSION_1
  );
}

/** Symmetric Int8 encoding: 8-byte header ("Q8", version 1, float32 scale) + one signed byte per dimension. */
export function encodeEmbedding(vec: Float32Array | readonly number[]): Uint8Array {
  const length = vec.length;
  let maxAbs = 0;
  for (let i = 0; i < length; i++) {
    const abs = Math.abs(vec[i]!);
    if (abs > maxAbs) maxAbs = abs;
  }
  const rawScale = maxAbs > 0 && Number.isFinite(maxAbs) ? maxAbs / 127 : 1;
  const roundedScale = Math.fround(rawScale);
  const scale = Number.isFinite(roundedScale) && roundedScale > 0 ? roundedScale : 1;
  const out = new Uint8Array(Q8_HEADER_BYTES + length);
  out[0] = Q8_MAGIC_0;
  out[1] = Q8_MAGIC_1;
  out[2] = Q8_VERSION_0;
  out[3] = Q8_VERSION_1;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setFloat32(4, scale, true);
  const inverse = 1 / scale;
  for (let i = 0; i < length; i++) {
    const quantized = Math.max(-127, Math.min(127, Math.round(vec[i]! * inverse)));
    out[Q8_HEADER_BYTES + i] = quantized & 0xff;
  }
  return out;
}

/** Dual-read: decode both Q8 blobs and legacy raw Float32Array bytes. */
export function decodeEmbedding(blob: unknown): Float32Array | null {
  const bytes = bytesOf(blob);
  if (!bytes) return null;
  if (isQ8Blob(bytes)) {
    const length = bytes.byteLength - Q8_HEADER_BYTES;
    const scale = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(4, true);
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const quantized = (bytes[Q8_HEADER_BYTES + i]! << 24) >> 24;
      out[i] = quantized * scale;
    }
    return out;
  }
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
  const copy = bytes.slice();
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Cosine similarity between a float query and a dequantized Int8 vector, without materializing a Float32Array. */
export function cosineSimilarityQ8(
  query: Float32Array,
  quantized: Int8Array,
  scale: number,
): number {
  if (query.length === 0 || query.length !== quantized.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < query.length; i++) {
    const x = query[i]!;
    const y = quantized[i]! * scale;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

interface EncodedScore {
  readonly score: number;
  readonly dimension: number;
}

function scoreEncodedEmbedding(queryVec: Float32Array, blob: unknown): EncodedScore | null {
  const bytes = bytesOf(blob);
  if (!bytes) return null;
  if (isQ8Blob(bytes)) {
    const dimension = bytes.byteLength - Q8_HEADER_BYTES;
    if (dimension !== queryVec.length) return { score: 0, dimension };
    const scale = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(4, true);
    const quantized = new Int8Array(
      bytes.buffer,
      bytes.byteOffset + Q8_HEADER_BYTES,
      dimension,
    );
    return { score: cosineSimilarityQ8(queryVec, quantized, scale), dimension };
  }
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
  const dimension = bytes.byteLength / 4;
  if (dimension !== queryVec.length) return { score: 0, dimension };
  let vec: Float32Array;
  if (bytes.byteOffset % 4 === 0) {
    vec = new Float32Array(bytes.buffer, bytes.byteOffset, dimension);
  } else {
    const copy = bytes.slice();
    vec = new Float32Array(copy.buffer, copy.byteOffset, dimension);
  }
  return { score: cosineSimilarity(queryVec, vec), dimension };
}

/** Scores a Q8 or legacy Float32 BLOB without decoding Q8 into a temporary Float32Array. */
export function cosineSimilarityEncoded(queryVec: Float32Array, blob: unknown): number {
  const result = scoreEncodedEmbedding(queryVec, blob);
  if (!result || result.dimension !== queryVec.length) return 0;
  return result.score;
}

export function reciprocalRankFusion<T>(
  rankings: readonly (readonly { readonly id: string; readonly item: T }[])[],
  k = RRF_K,
): T[] {
  const scores = new Map<string, { score: number; item: T }>();
  for (const list of rankings) {
    for (let rank = 0; rank < list.length; rank++) {
      const entry = list[rank]!;
      const prev = scores.get(entry.id);
      const contrib = 1 / (k + rank + 1);
      if (prev) {
        prev.score += contrib;
      } else {
        scores.set(entry.id, { score: contrib, item: entry.item });
      }
    }
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map((entry) => entry.item);
}

/** Scores raw SQLite embedding rows, slices top `limit`, and hydrates winners only. */
export function rankEmbeddedRows<
  Row extends { readonly embedding?: unknown },
  Item extends { readonly id: string },
>(
  rows: readonly Row[],
  queryVec: Float32Array,
  limit: number,
  hydrate: (row: Row) => Item,
): Array<{ readonly id: string; readonly item: Item }> {
  const scored: Array<{ row: Row; score: number }> = [];
  for (const row of rows) {
    const result = scoreEncodedEmbedding(queryVec, row.embedding);
    if (!result) continue;
    if (result.dimension !== queryVec.length) {
      console.warn("embedding_dimension_mismatch", {
        queryDimension: queryVec.length,
        storedDimension: result.dimension,
      });
      continue;
    }
    if (result.score > 0) scored.push({ row, score: result.score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ row }) => {
    const item = hydrate(row);
    return { id: item.id, item };
  });
}
