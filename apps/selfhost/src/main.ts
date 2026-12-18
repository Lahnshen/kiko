#!/usr/bin/env node
/**
 * Kiko's backend on your own machine: the same Worker that runs on Cloudflare, on workerd (Cloudflare's open-source
 * runtime, through Miniflare), with its Durable Objects and files kept in a local data directory. It serves the web
 * app too, so a browser pointed at it needs nothing else; app.kiko.works can also connect to it by URL and access key.
 *
 *   bun run selfhost:build && node apps/selfhost/src/main.ts --data ~/.kiko
 */
import { ConfigError, loadConfig, USAGE, type SelfHostConfig } from "./config.ts"
import { pair, PairError } from "./pair.ts"
import { startProxy } from "./proxy.ts"
import { loopbackFor, readLink, startRelayAgent, writeRelayStatus, type RelayLink } from "./relay.ts"
import { MissingBuildError, startRuntime } from "./runtime.ts"
import { loadSecrets, rotateAccessKey, secretsPath } from "./secrets.ts"

const log = (line = "") => process.stdout.write(`${line}\n`)
const USER_AGENT = `kiko-selfhost (node ${process.version}; ${process.platform}-${process.arch})`

/** The address to show for the listener: the public URL, or a browsable form of the bind address. */
function localOrigin(config: SelfHostConfig): string {
  if (config.publicUrl) return config.publicUrl.origin
  const host = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host.includes(":") ? `[${config.host}]` : config.host
  return `http://${host}:${config.port}`
}

/** A link that signs a browser in: the key rides in the fragment, which never leaves the browser. */
const signInLink = (config: SelfHostConfig, accessKey: string) => `${localOrigin(config)}/#kiko-key=${encodeURIComponent(accessKey)}`

function printKey(config: SelfHostConfig, accessKey: string, link: RelayLink | null): void {
  log(`Access key:  ${accessKey}`)
  if (config.webDir !== null) log(`Sign in:     ${signInLink(config, accessKey)}`)
  if (link !== null) {
    log(`Linked to ${link.app} as "${link.serverName}": use Kiko there.`)
    return
  }
  log(`To use it from ${config.app}: choose "Or use your own computer or server" there, then run this server's`)
  log(`\`pair --code <code>\` with the code from the command it shows, and restart it. Or, under "Already have a`)
  log(`server at an HTTPS address?", enter ${config.publicUrl?.origin ?? "this server's public HTTPS address"} with this key.`)
}

async function runningVersion(config: SelfHostConfig): Promise<string | undefined> {
  try {
    const host = loopbackFor(config.host)
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${config.port}/api/v1/health`
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
    const health = (await response.json()) as { version?: unknown } | null
    return typeof health?.version === "string" ? health.version : undefined
  } catch {
    return undefined
  }
}

async function start(config: SelfHostConfig): Promise<void> {
  const secrets = loadSecrets(config.dataDir, process.env)
  for (const warning of secrets.warnings) log(`warning: ${warning}`)

  const runtime = await startRuntime(config, secrets)
  const server = await startProxy(
    { upstream: runtime.url, publicUrl: config.publicUrl, trustProxy: config.trustProxy },
    { host: config.host, port: config.port },
  )

  const link = readLink(config.dataDir)
  const version = link === null ? undefined : await runningVersion(config)
  const relay =
    link === null
      ? null
      : startRelayAgent({
          link,
          accessKey: secrets.accessKey,
          local: { host: loopbackFor(config.host), port: config.port },
          userAgent: USER_AGENT,
          version,
          log,
          onState: (state, detail) => writeRelayStatus(config.dataDir, state, detail),
        })

  log()
  log(`Kiko backend is running.`)
  log(`  Address:   ${localOrigin(config)}${config.webDir === null ? " (API only)" : ""}`)
  if (link !== null) log(`  Linked to: ${link.app} as "${link.serverName}"`)
  if (config.publicUrl === null && config.host !== "127.0.0.1" && config.host !== "localhost" && config.host !== "::1") {
    log(`  Listening on ${config.host}:${config.port} without TLS: put an HTTPS reverse proxy in front before exposing it.`)
  }
  log(`  Data:      ${config.dataDir}`)
  if (secrets.generated.length > 0) {
    log()
    log(`Generated ${secrets.generated.join(" and ")} in ${secretsPath(config.dataDir)}. Back that file up with the data:`)
    log(`without the vault key, saved provider keys and sign-ins cannot be decrypted.`)
    if (secrets.generated.includes("accessKey") && link === null) {
      log()
      printKey(config, secrets.accessKey, link)
    }
  } else if (link === null) {
    log(`  Access key: run this runner's \`key\` command (with --data ${config.dataDir}) to show it.`)
  }
  log()

  let stopping = false
  const stop = (signal: string) => {
    if (stopping) process.exit(1)
    stopping = true
    log(`${signal}: stopping…`)
    relay?.stop()
    server.close()
    server.closeAllConnections()
    void runtime.dispose().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.on("SIGINT", () => stop("SIGINT"))
  process.on("SIGTERM", () => stop("SIGTERM"))
}

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2), process.env)
  switch (config.command) {
    case "help":
      log(USAGE)
      return
    case "key": {
      printKey(config, loadSecrets(config.dataDir, process.env).accessKey, readLink(config.dataDir))
      return
    }
    case "pair": {
      const secrets = loadSecrets(config.dataDir, process.env)
      const link = await pair(config, secrets, USER_AGENT)
      log(`Linked to ${link.app} as "${link.serverName}". Start (or restart) the server to connect.`)
      return
    }
    case "rotate-key": {
      if (process.env.KIKO_ACCESS_KEY?.trim()) {
        throw new ConfigError("KIKO_ACCESS_KEY is set in the environment; change it there instead.")
      }
      const accessKey = rotateAccessKey(config.dataDir)
      const link = readLink(config.dataDir)
      log("New access key saved. Restart the backend to use it; every browser signs in again.")
      log(
        link === null
          ? "app.kiko.works needs it too: Settings → Account and backend → Disconnect backend, then connect again."
          : `${link.app} still holds the old key: get a new setup command there (Settings → Account and backend) and run it to link again.`,
      )
      log()
      printKey(config, accessKey, null)
      return
    }
    case "start":
      return start(config)
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof MissingBuildError || error instanceof PairError) {
    process.stderr.write(`kiko: ${error.message}\n`)
    process.exit(2)
  }
  process.stderr.write(`kiko: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exit(1)
})
