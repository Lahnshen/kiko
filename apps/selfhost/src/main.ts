#!/usr/bin/env node
/**
 * Kiko's backend on your own machine: the same Worker that runs on Cloudflare, on workerd (Cloudflare's open-source
 * runtime, through Miniflare), with its Durable Objects and files kept in a local data directory. It serves the web
 * app too, so a browser pointed at it needs nothing else; app.kiko.works can also connect to it by URL and access key.
 *
 *   bun run selfhost:build && node apps/selfhost/src/main.ts --data ~/.kiko
 */
import { readFileSync } from "node:fs"
import type { Server } from "node:http"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigError, loadConfig, USAGE, type SelfHostConfig } from "./config.ts"
import { createHostHandler } from "./host/handler.ts"
import { defaultWorkspace } from "./host/settings.ts"
import { loadIdentity } from "./identity.ts"
import { pair, PairError } from "./pair.ts"
import { startProxy, startRelayListener } from "./proxy.ts"
import { loopbackFor, readLink, startRelayAgent, writeRelayStatus, type RelayAgent, type RelayLink } from "./relay.ts"
import { MissingBuildError, startRuntime, type Runtime } from "./runtime.ts"
import { loadSecrets, rotateAccessKey, secretsPath } from "./secrets.ts"
import { createTunnelEndpoint, type TunnelEndpoint } from "./tunnel.ts"
import { createUpdater, RESTART_EXIT_CODE } from "./update.ts"

const log = (line = "") => process.stdout.write(`${line}\n`)
const USER_AGENT = `kiko-selfhost (node ${process.version}; ${process.platform}-${process.arch})`
const PRINTABLE_CONTROL = /[\u0000-\u001F\u007F-\u009F\p{Cf}]/gu

/** What a terminal may show: no escape sequences, bidi controls or other format characters, one line, at most 120. */
function printable(text: string): string {
  const cleaned = text.replace(PRINTABLE_CONTROL, "").replace(/\s+/gu, " ").trim()
  return [...cleaned].slice(0, 120).join("")
}
/** The folder of the running script: the unpacked bundle when installed, or apps/selfhost/src in a checkout. */
const APP_DIR = dirname(fileURLToPath(import.meta.url))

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
    log(`Linked to ${printable(link.app)} as "${printable(link.serverName)}": use Kiko there.`)
    return
  }
  log(`To use it from ${config.app.origin}: choose "Use your computer or server" there and run the command it shows on this computer.`)
}

function bundleVersion(appDir: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(appDir, "bundle.json"), "utf8")) as { version?: unknown } | null
    return typeof parsed?.version === "string" && parsed.version.trim() !== "" ? parsed.version : undefined
  } catch {
    return undefined
  }
}

async function healthVersion(url: URL): Promise<string | undefined> {
  try {
    const response = await fetch(new URL("/api/v1/health", url), { signal: AbortSignal.timeout(5_000) })
    const health = (await response.json()) as { version?: unknown } | null
    return typeof health?.version === "string" && health.version.trim() !== "" ? health.version : undefined
  } catch {
    return undefined
  }
}

async function start(config: SelfHostConfig): Promise<void> {
  const secrets = loadSecrets(config.dataDir, process.env)
  for (const warning of secrets.warnings) log(`warning: ${warning}`)
  const link = readLink(config.dataDir)
  const identity = await loadIdentity(config.dataDir)
  // A server reached by address with its access key held elsewhere must not run commands for whoever holds that key.
  const computerEnabled = link !== null || process.env.KIKO_COMPUTER?.trim() === "1"

  let runtime: Runtime | null = null
  let tunnel: TunnelEndpoint | null = null
  let hostHandler: ((request: Request) => Promise<Response>) | null = null
  let server: Server | null = null
  let relayListener: Awaited<ReturnType<typeof startRelayListener>> | null = null
  let relay: RelayAgent | null = null
  let stopping = false

  const stop = (reason: string, code = 0) => {
    if (stopping) return
    stopping = true
    log(`${reason}: stopping…`)
    relay?.stop()
    tunnel?.close()
    relayListener?.server.close()
    server?.close()
    server?.closeAllConnections()
    process.exitCode = code
    const disposed = runtime?.dispose() ?? Promise.resolve()
    const force = setTimeout(() => process.exit(code), 10_000)
    void disposed.then(
      () => {
        clearTimeout(force)
        process.exit(code)
      },
      () => {
        clearTimeout(force)
        process.exit(code)
      },
    )
  }

  // The handler needs the version, and in a checkout without bundle.json the version comes from the running server,
  // so the Worker binding calls the handler through this variable once startup has read the health answer.
  const runtimeOptions = computerEnabled
    ? {
        selfhost: async (request: Request): Promise<Response> => {
          if (hostHandler === null) throw new Error("computer access is still starting")
          return hostHandler(request)
        },
      }
    : undefined
  runtime = await startRuntime(config, secrets, false, runtimeOptions)
  const version = bundleVersion(APP_DIR) ?? (await healthVersion(runtime.url)) ?? "dev"
  const supervised = process.env.KIKO_SUPERVISED === "1"
  const updater = createUpdater({
    app: link?.app ?? config.app.origin,
    appDir: APP_DIR,
    kikoHome: process.env.KIKO_HOME || dirname(APP_DIR),
    supervised,
    version,
    log,
    onRestart: () => stop("update", RESTART_EXIT_CODE),
  })
  if (computerEnabled) {
    hostHandler = createHostHandler({
      dataDir: config.dataDir,
      protectedRoots: [config.dataDir, ...(process.env.KIKO_HOME ? [process.env.KIKO_HOME] : [])],
      version,
      updater,
      defaultWorkspace: defaultWorkspace(process.env),
      selfUpdate: supervised,
      onDeviceRemoved: (id) => tunnel?.closeDevice(id),
    })
  }

  tunnel = createTunnelEndpoint({
    dataDir: config.dataDir,
    identity,
    serverName: () => link?.serverName || hostname(),
    version,
    target: { host: loopbackFor(config.host), port: config.port },
    accessKey: secrets.accessKey,
    log,
  })
  const proxyOptions = { upstream: runtime.url, publicUrl: config.publicUrl, trustProxy: config.trustProxy }
  server = await startProxy(proxyOptions, { host: config.host, port: config.port }, { tunnel })

  if (link !== null) {
    relayListener = await startRelayListener({
      proxy: proxyOptions,
      tunnel,
      relayKey: secrets.relayKey,
      accessKey: secrets.accessKey,
    })
    relay = startRelayAgent({
      link,
      relayKey: secrets.relayKey,
      local: { host: "127.0.0.1", port: relayListener.port },
      userAgent: USER_AGENT,
      version,
      log,
      onState: (state, detail) => writeRelayStatus(config.dataDir, state, detail),
    })
  }

  log()
  log(`Kiko backend is running.`)
  log(`  Address:   ${localOrigin(config)}${config.webDir === null ? " (API only)" : ""}`)
  if (link !== null) {
    log(`  Linked to: ${printable(link.app)} as "${printable(link.serverName)}"`)
    log("  Encrypted: your chats, files, keys and commands reach only your browsers.")
  }
  if (computerEnabled) log("  Computer:  Yuki can use this computer (Settings → This computer).")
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

  process.on("SIGINT", () => stop("SIGINT"))
  process.on("SIGTERM", () => stop("SIGTERM"))
}

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2), process.env)
  // The pairing code is single-use and must not reach the backend or any command the agent later runs.
  delete process.env.KIKO_PAIR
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
      const result = await pair(config, secrets, USER_AGENT, "link")
      log(
        `Linked to ${printable(result.link.app)} as "${printable(result.link.serverName)}". Start (or restart) the server to connect.`,
      )
      log(`This browser can use it: ${printable(result.deviceName)}.`)
      return
    }
    case "add-device": {
      const secrets = loadSecrets(config.dataDir, process.env)
      const result = await pair(config, secrets, USER_AGENT, "device")
      log(`Added ${printable(result.deviceName)}. Go back to it: it connects by itself.`)
      return
    }
    case "rotate-key": {
      if (process.env.KIKO_ACCESS_KEY?.trim()) {
        throw new ConfigError("KIKO_ACCESS_KEY is set in the environment; change it there instead.")
      }
      const accessKey = rotateAccessKey(config.dataDir)
      const link = readLink(config.dataDir)
      log(
        link === null
          ? "New access key saved. Restart the backend to use it; every browser signs in again."
          : "New access key saved. Restart the backend to use it.",
      )
      if (link === null) {
        log("app.kiko.works needs it too: Settings → Account and backend → Disconnect backend, then connect again.")
      }
      log()
      printKey(config, accessKey, link)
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
