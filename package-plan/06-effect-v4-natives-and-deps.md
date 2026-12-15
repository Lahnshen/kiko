# 06 — Effect v4 (`4.2.0`) Native APIs & Zero-Bloat Dependency Audit

> **Rule:** Always check `effect@4.2.0` first. Never handroll versioning, tar/zip streaming, dependency graphs, circuit breakers, glob matchers, digests, caching, locks, or HTTP retries when Effect 4.2.0 already ships them natively. Every module below was verified directly against the installed `effect@4.2.0` `.d.ts` definitions in this workspace.

---

## 1. Effect 4.2.0 Native Primitives Map (Zero Extra Dependencies)

| Package System Need | Verified `effect@4.2.0` Module | Exact APIs to Use | Replaces / Avoids |
|---|---|---|---|
| **Manifest, RPC & Boundary Parsing** | `effect/Schema` | `Schema.Struct`, `Schema.TaggedError`, `Schema.fromJsonString`, `Schema.decodeUnknownEffect/Option`, `Schema.Literals` | Handrolled JSON validators / untyped throws |
| **JSON Schema & Patch Diffs** | `effect/JsonSchema`, `effect/JsonPatch`, `effect/JsonPointer` | Validate/emit tool & settings JSON Schemas; diff config patches | External JSON-patch / schema utils |
| **SemVer & `tock.apiVersion` Ranges** | `effect/SemVer`, `effect/SemVerRange` | `SemVer.parse`, `SemVer.Order`, `SemVerRange.parse`, `SemVerRange.matches` (supports `^`, `~`, `x`, `\|\|`, hyphen ranges) | **`semver` / `@std/semver` (not needed!)** |
| **Bundle Graph & Cycle Detection** | `effect/Graph` | `Graph.directed`, `Graph.addNode`, `Graph.addEdge`, `Graph.isAcyclic`, `Graph.topo` | Handrolled DFS / cycle check / topo sort |
| **`.tgz` / `.tar.gz` Archive Streaming** | `effect/encoding/Tar` (+ `DecompressionStream("gzip")`) | `Tar.decode()` channel over `Stream` (USTAR/PAX/GNU, never buffers whole entry) — enforce tar-bomb caps per chunk just like `apps/server/src/files/zip.ts` | **`modern-tar` / `nanotar` (not needed!)** |
| **`.zip` Archive Streaming** | `effect/encoding/Zip` | `Zip.decode()`, `Zip.encode()` (already wrapped with zip-bomb guards in `apps/server/src/files/zip.ts`) | Extra zip libs |
| **SHA-256 / SRI Integrity Checks** | `effect/crypto/Digest` | `Digest.sha256`, `Digest.layerWebCrypto` | Handrolled WebCrypto wrappers |
| **Hook & Path Pattern Matching** | `effect/Glob`, `effect/PathFilter` | `Glob.make(pattern)`, `Glob.match(path)` for native V8 declarative `when` hook filters & archive entry filters | Handrolled regex/glob matchers |
| **Package Fault Circuit-Breaker** | `effect/persistence/CircuitBreaker` | `CircuitBreaker.make({ tripPolicy: CircuitBreaker.consecutive(3), openDuration })`, `breaker.execute({ key: packageId })`, custom SQLite-backed `CircuitBreakerStore` or `layerStoreMemory` | Handrolled failure counters / backoff state machines |
| **Rate / Budget Limiting** | `effect/persistence/RateLimiter` | Per-package webhook / alarm / external-fetch rate limits | Handrolled token buckets |
| **Resolved Graph & Metadata Caching** | `effect/Cache`, `effect/ScopedCache`, `effect/Effect` | `Cache.make` (TTL for registry/npm metadata), `Effect.cached` / `SubscriptionRef` (hot resolved profile invalidated on write) | Module-scope `Map` caches |
| **Warm `djs` Sandbox Reuse** | `effect/Pool` or `effect/RcMap` | Scoped, bounded resource pool for warm QuickJS WASM instances with clean `Scope` release | Manual singleton/leak-prone isolate maps |
| **Per-Package Mutation Locks** | `effect/PartitionedSemaphore` | Serialize install/update/uninstall/state-patch per `packageId` without blocking unrelated packages | Handrolled `Map<string, Promise>` locks |
| **Outbound HTTP (Registry / npm / GitHub)** | `effect/http/HttpClient`, `effect/Schedule` | `HttpClient.filterStatusOk`, `Effect.timeout`, `HttpClient.retryTransient`, `Schedule.exponential` + `Schedule.jittered` | Raw `fetch()` without timeouts/retries |
| **Cron & Time** | `effect/Cron`, `effect/Clock`, `effect/DateTime` | Parse/next-tick cron expressions; testable timestamps via `TestClock` | `Date.now()` / handrolled cron |
| **Service Architecture & Tracing** | `effect/Context`, `effect/Layer`, `effect/Effect` | `Context.Service`, `Layer.effect`, `Effect.fn("Packages.op")`, `Effect.fnUntraced`, `Effect.catchTags`, `Effect.forkScoped` | Constructor DI, untyped catches, detached fibers |

---

## 2. Minimal External Dependencies (Backend-First Scope)

Because `effect@4.2.0` covers SemVer, Tar, Zip, Graph, Glob, CircuitBreaker, Digest, Cache, Pool, and HttpClient out of the box, the **entire backend package system adds at most ONE tiny package**:

| Package | Size | Import Path | Why Needed |
|---|---|---|---|
| **`es-module-lexer`** | ~6.5 KiB Brotli | **`es-module-lexer/minimal/js`** *(CRITICAL: pure JS/asm.js build — never import default entry on CF Workers because default embeds runtime-compiled WASM!)* | Rock-solid ES2025 `import` / `export` / dynamic `import()` extraction in `Validator.ts` (far safer than regex alone, 5x smaller than `acorn`, zero WASM). |

### Everything Explicitly Deferred / Skipped
- **No `semver`, `modern-tar`, `nanotar`, `minimatch`, `p-limit`:** All native in `effect@4.2.0`.
- **No `esbuild-wasm` / `sucrase`:** Creator Mode is **deferred** for now.
- **No `cordis`:** Effect 4 `Context.Service` + `Layer` + `Scope` + `Graph` already provides superior typed lifecycle & dependency composition on Cloudflare Workers.
- **No `extism`, `quickjs-emscripten`, `ses`:** Incompatible with CF Workers Free Tier (`WebAssembly.compile` / `eval` restrictions) or duplicates `@earendil-works/djs`.
- **No UI packages / no React changes right now:** Backend-first execution only; UI slots & `@tock/sdk` wait until the backend package runtime is complete and verified.

---

## 3. Effect v4 Coding Rules for `apps/server/src/packages/*`

Following `plan/effect-architecture.md` and `tsconfig.effect.json`:

1. **Services:** Every subsystem (`PackageRegistry`, `PackageValidator`, `PackageRuntime`, `PackageInstaller`) is a `Context.Service` with a module-level `layer` wired into `apps/server/src/platform/DomainLayer.ts`.
2. **Operations:** Every method uses `Effect.fn("PackageRegistry.install")` (or `Effect.fnUntraced` for per-chunk stream/delta paths). Never write `(x) => Effect.gen(...)`.
3. **Errors:** All failures are `Schema.TaggedError` classes (`PackageInvalid`, `PackageConflict`, `PackageFetchError`, `PackageSandboxError`, `PackageCircuitOpen`) handled via `Effect.catchTags`.
4. **No Globals in Effect Code:** Use `Clock.currentTimeMillis` (not `Date.now()`), `HttpClient.HttpClient` (not global `fetch`), `Digest` (not raw `crypto.subtle`), and `Predicate` guards (not handrolled `typeof` checks; note `Predicate.isObject` / `Predicate.isString` exist in 4.2.0, `Predicate.isRecord` does not).
5. **No `Effect.run*` Inside Services:** Effects execute only at DO entry points (`TockDO` / `TockActorDO`) and tests.
