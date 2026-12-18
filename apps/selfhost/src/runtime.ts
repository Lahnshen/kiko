import { existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { HOST_BINDING } from "@kiko/protocol/host"
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare, Response as MiniflareResponse, type V4MiniflareOptions } from "miniflare"
import type { SelfHostConfig } from "./config.ts"
import type { Secrets } from "./secrets.ts"

/**
 * The deployed backend's shape, kept in step with apps/server/wrangler.split.jsonc (compatibility, Durable Objects,
 * vars) and apps/server/wrangler.jsonc (asset routing); test/parity.test.ts fails when they drift apart.
 * The bindings match what the control plane deploys into a user's Cloudflare account: both Durable Objects with SQLite
 * storage and an R2 bucket for files, here kept on local disk.
 */
const WORKER_NAME = "kiko"
export const COMPATIBILITY_DATE = "2026-09-01"
export const COMPATIBILITY_FLAGS: readonly string[] = ["nodejs_compat"]
export const DURABLE_OBJECTS: Readonly<Record<string, string>> = { TOCK_DO: "TockDO", TOCK_ACTOR_DO: "TockActorDO" }
export const DEPLOYED_VARS: Readonly<Record<string, string>> = {
  DEFAULT_TIMEZONE: "UTC",
  ACTOR_MODE: "virtual",
  WORKFLOW_MODES: "subagent,routine,script,package_loop",
}
export const RUN_WORKER_FIRST: readonly string[] = ["/api/*", "/ws", "/p/*", "/s/*", "/mcp", "/mcp/*", "/oauth/*", "/.well-known/*"]
export const ASSET_CONFIG = { html_handling: "auto-trailing-slash", not_found_handling: "single-page-application" } as const
const FILES_BUCKET = "kiko-files"

export class MissingBuildError extends Error {
  override readonly name = "MissingBuildError"
}

/** Every module of the code-split build, entry first, as workerd loads them: chunks behind `import()` included. */
function workerModules(serverDir: string): Array<{ readonly type: "ESModule" | "CompiledWasm"; readonly path: string }> {
  const entry = join(serverDir, "index.js")
  if (!existsSync(entry)) {
    throw new MissingBuildError(`No backend build at ${serverDir}. Build it first: bun run selfhost:build`)
  }
  const files = readdirSync(serverDir).filter((name) => statSync(join(serverDir, name)).isFile())
  const modules = files
    .filter((name) => name !== "index.js" && (name.endsWith(".js") || name.endsWith(".wasm")))
    .sort()
    .map((name) => ({ type: name.endsWith(".wasm") ? ("CompiledWasm" as const) : ("ESModule" as const), path: join(serverDir, name) }))
  return [{ type: "ESModule", path: entry }, ...modules]
}

/** The Worker's environment: deployed defaults, then the operator's settings, then the two secrets. */
function workerBindings(config: SelfHostConfig, secrets: Secrets): Record<string, string> {
  return { ...DEPLOYED_VARS, ...config.vars, KIKO_ACCESS_KEY: secrets.accessKey, VAULT_MASTER_KEY: secrets.vaultMasterKey }
}

export interface RuntimeOptions {
  /** The runner's "this computer" handler: exposed to the Worker as the SELFHOST service binding. */
  readonly selfhost?: (request: Request) => Promise<Response>
}

function miniflareOptions(config: SelfHostConfig, secrets: Secrets, quiet: boolean, options?: RuntimeOptions): V4MiniflareOptions {
  const selfhost = options?.selfhost
  if (config.webDir !== null && !existsSync(join(config.webDir, "index.html"))) {
    throw new MissingBuildError(`No web build at ${config.webDir}. Build it first (bun run selfhost:build) or pass --no-web.`)
  }
  return {
    // workerd listens on loopback only, on a free port: the runner's own proxy is the public listener.
    host: "127.0.0.1",
    port: 0,
    log: new Log(quiet ? LogLevel.WARN : LogLevel.INFO, { prefix: "kiko" }),
    logRequests: config.logRequests,
    resourcePersistencePath: join(config.dataDir, "state"),
    // Development conveniences a server must not offer or phone home with.
    telemetry: { enabled: false },
    enableDevRegistry: false,
    unsafeLocalExplorer: false,
    unsafeTriggerHandlers: false,
    cf: false,
    workers: [
      {
        name: WORKER_NAME,
        modules: workerModules(config.serverDir),
        modulesRoot: config.serverDir,
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: [...COMPATIBILITY_FLAGS],
        durableObjects: Object.fromEntries(
          Object.entries(DURABLE_OBJECTS).map(([binding, className]) => [binding, { className, useSQLite: true }]),
        ),
        r2Buckets: { FILES: FILES_BUCKET },
        bindings: workerBindings(config, secrets),
        // Miniflare hands the handler its own Request and needs its own Response class back.
        ...(selfhost === undefined
          ? {}
          : {
              serviceBindings: {
                [HOST_BINDING]: async (request: Request): Promise<MiniflareResponse> => {
                  const answer = await selfhost(request)
                  return new MiniflareResponse(await answer.arrayBuffer(), { status: answer.status, headers: answer.headers })
                },
              },
            }),
        ...(config.webDir === null
          ? {}
          : {
              assets: {
                directory: config.webDir,
                binding: "ASSETS",
                run_worker_first: [...RUN_WORKER_FIRST],
                // What Wrangler derives from `run_worker_first`: these paths go to the Worker before any asset.
                routerConfig: { has_user_worker: true, static_routing: { user_worker: [...RUN_WORKER_FIRST] } },
                assetConfig: { ...ASSET_CONFIG },
              },
            }),
      },
    ],
  }
}

export interface Runtime {
  /** workerd's loopback address. */
  readonly url: URL
  readonly dispose: () => Promise<void>
}

/** Starts workerd with the backend and waits until it accepts requests. `quiet` keeps its routine logs to itself. */
export async function startRuntime(config: SelfHostConfig, secrets: Secrets, quiet = false, options?: RuntimeOptions): Promise<Runtime> {
  const miniflare = new Miniflare(convertV4MiniflareOptions(miniflareOptions(config, secrets, quiet, options)))
  const url = await miniflare.ready
  return { url, dispose: () => miniflare.dispose() }
}
