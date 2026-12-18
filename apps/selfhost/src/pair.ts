import type { SelfHostConfig } from "./config.ts"
import { loopbackFor, writeLink, type RelayLink } from "./relay.ts"
import { startRuntime } from "./runtime.ts"
import type { Secrets } from "./secrets.ts"

/**
 * Links this server to an app.kiko.works account with the one-time code the account's setup command carries. The app
 * learns this server's access key and what it can do; this server learns the relay id it connects with.
 */

/** `CONTROL_API.selfHostedPair()`, spelled out so the runner needs no more of the protocol package than the relay frames. */
const PAIR_PATH = "/api/control/backend/self-hosted/pair"

export class PairError extends Error {
  override readonly name = "PairError"
}

interface Health {
  readonly version: string
  readonly protocol: number
  readonly capabilities: { readonly r2: boolean; readonly maxFileBytes: number }
}

const isHealth = (value: unknown): value is Health => {
  const health = value as Partial<Health> | null
  return (
    typeof health?.version === "string" &&
    typeof health.protocol === "number" &&
    typeof health.capabilities?.r2 === "boolean" &&
    typeof health.capabilities.maxFileBytes === "number"
  )
}

async function readHealth(origin: string, accessKey: string): Promise<Health | null> {
  try {
    // Only this server answers its own key: another program, or another Kiko with other data, on the port does not count.
    const auth = await fetch(new URL("/api/v1/auth", origin), { headers: { authorization: `Bearer ${accessKey}` }, signal: AbortSignal.timeout(3_000) })
    if (!auth.ok) return null
    const health: unknown = await (await fetch(new URL("/api/v1/health", origin), { signal: AbortSignal.timeout(3_000) })).json()
    return isHealth(health) ? health : null
  } catch {
    return null
  }
}

/** What this server reports about itself: asked of the running server, or of the backend started just for this. */
async function serverHealth(config: SelfHostConfig, secrets: Secrets): Promise<Health> {
  const running = await readHealth(`http://${hostForUrl(loopbackFor(config.host))}:${config.port}`, secrets.accessKey)
  if (running) return running
  const runtime = await startRuntime({ ...config, webDir: null }, secrets, true)
  try {
    const health = await readHealth(runtime.url.origin, secrets.accessKey)
    if (!health) throw new PairError("The backend started but did not report its health.")
    return health
  } finally {
    await runtime.dispose()
  }
}

const hostForUrl = (host: string) => (host.includes(":") ? `[${host}]` : host)

export async function pair(config: SelfHostConfig, secrets: Secrets, userAgent: string): Promise<RelayLink> {
  const code = config.pairCode
  if (code === null) throw new PairError("pair needs --code <code>")
  const health = await serverHealth(config, secrets)
  let response: Response
  try {
    response = await fetch(new URL(PAIR_PATH, config.app), {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": userAgent },
      body: JSON.stringify({
        code,
        accessKey: secrets.accessKey,
        serverName: config.serverName,
        version: health.version,
        protocol: health.protocol,
        r2: health.capabilities.r2,
        maxFileBytes: health.capabilities.maxFileBytes,
      }),
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    })
  } catch (cause) {
    throw new PairError(`Could not reach ${config.app.origin}: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  const answer = (await response.json().catch(() => null)) as { relayId?: unknown; serverName?: unknown; message?: unknown } | null
  if (!response.ok || typeof answer?.relayId !== "string") {
    throw new PairError(typeof answer?.message === "string" ? answer.message : `${config.app.origin} refused to link this server (HTTP ${response.status}).`)
  }
  const link: RelayLink = {
    app: config.app.origin,
    relayId: answer.relayId,
    serverName: typeof answer.serverName === "string" ? answer.serverName : config.serverName,
  }
  writeLink(config.dataDir, link)
  return link
}
