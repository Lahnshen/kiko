import { existsSync } from "node:fs"
import { hostname } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = fileURLToPath(new URL(".", import.meta.url))
/**
 * Where the runner looks for builds when nothing says otherwise. Installed by the setup script (or in the Docker
 * image), the bundled runner sits next to `server/` (and `web/`, if packaged); run from a checkout, it uses this
 * repository's own build outputs.
 */
const INSTALLED = existsSync(join(HERE, "server", "index.js"))
const REPO_ROOT = resolve(HERE, "../../..")
const DEFAULT_SERVER_DIR = INSTALLED ? join(HERE, "server") : resolve(REPO_ROOT, "apps/server/.split-dist")
const DEFAULT_WEB_DIR = INSTALLED ? (existsSync(join(HERE, "web", "index.html")) ? join(HERE, "web") : null) : resolve(REPO_ROOT, "apps/web/dist")
const DEFAULT_APP = "https://app.kiko.works"

/**
 * Worker variables the runner passes through from its own environment, unchanged. Everything else in the environment
 * stays with the runner: the backend only sees what it is given.
 */
const PASSTHROUGH_VARS = [
  "DEFAULT_TIMEZONE",
  "EMAIL_OWNER",
  "KIKO_MODEL",
  "BACKGROUND_MODEL",
  "OPENCODE_API_KEY",
  "GITHUB_TOKEN",
  "COMPOSIO_API_KEY",
  "AI_GATEWAY_URL",
  "EMBEDDING_MODEL",
  "EMBEDDING_URL",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "WEBHOOK_EDGE_SECRET",
  "WEBHOOK_SECRETS_JSON",
  "ALLOWED_ORIGINS",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
  "DO_START_BUDGET_MS",
] as const

export type Command = "start" | "key" | "rotate-key" | "pair" | "add-device" | "help"

export interface SelfHostConfig {
  readonly command: Command
  /** Interface the public listener binds. Loopback by default: put a TLS reverse proxy in front, or pass 0.0.0.0. */
  readonly host: string
  readonly port: number
  /** Holds `secrets.json` and the backend's state (Durable Object SQLite, files). Back it up. */
  readonly dataDir: string
  /** The code-split backend build (`bun run --cwd apps/server build`). */
  readonly serverDir: string
  /** The web build (`bun run --cwd apps/web build`) the backend serves at `/`; null runs headless (API only). */
  readonly webDir: string | null
  /** The address browsers use, when it differs from what the listener sees (a TLS proxy in front). */
  readonly publicUrl: URL | null
  /** Honour `X-Forwarded-Proto`/`X-Forwarded-Host` from the client: only safe behind a reverse proxy you run. */
  readonly trustProxy: boolean
  readonly logRequests: boolean
  /** Worker variables from `PASSTHROUGH_VARS` that are set (blank values are dropped). */
  readonly vars: Readonly<Record<string, string>>
  /** `pair`/`add-device`: the one-time code from app.kiko.works, and for `pair` the app to link to. */
  readonly app: URL
  readonly pairCode: string | null
  readonly serverName: string
}

export class ConfigError extends Error {
  override readonly name = "ConfigError"
}

const COMMANDS: ReadonlySet<string> = new Set(["start", "key", "rotate-key", "pair", "add-device", "help"])
const TRUE = new Set(["1", "true", "yes", "on"])
const FALSE = new Set(["0", "false", "no", "off"])
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
/** Flags that take a separate value, so a positional scan can skip past them. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "host",
  "port",
  "data",
  "server-dir",
  "web-dir",
  "public-url",
  "code",
  "app",
  "name",
])
const PAIR_CODE = /^[0-9a-f]{32}$/
const BAD_CODE = "that code does not look right: copy the whole command from app.kiko.works again"

function flagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === `--${name}`) {
      const value = args[i + 1]
      if (value === undefined || value.startsWith("--")) throw new ConfigError(`--${name} needs a value`)
      return value
    }
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3)
  }
  return undefined
}

/** The first bare argument (or the one after `--`), skipping flags and their values. */
function positional(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") return args[i + 1]
    if (!arg.startsWith("-")) return arg
    if (arg.startsWith("--") && !arg.includes("=") && VALUE_FLAGS.has(arg.slice(2))) i++
  }
  return undefined
}

function parseBool(name: string, raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  const value = raw.trim().toLowerCase()
  if (TRUE.has(value)) return true
  if (FALSE.has(value)) return false
  throw new ConfigError(`${name} must be true or false, got "${raw}"`)
}

function parsePort(raw: string): number {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`port must be 1-65535, got "${raw}"`)
  return port
}

function parseApp(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(`--app is not a URL: "${raw}"`)
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new ConfigError("--app must be an https:// address")
  }
  return new URL(url.origin)
}

function parsePublicUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(`KIKO_PUBLIC_URL is not a URL: "${raw}"`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ConfigError("KIKO_PUBLIC_URL must be http(s)")
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new ConfigError("KIKO_PUBLIC_URL must be an origin only, like https://kiko.example.com")
  }
  return url
}

/** Reads the command line and environment. Flags win over environment variables. */
export function loadConfig(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): SelfHostConfig {
  const first = argv[0]
  const named = first !== undefined && !first.startsWith("-")
  const command = (named ? first : "start") as Command
  const args = named ? argv.slice(1) : argv
  if (!COMMANDS.has(command)) throw new ConfigError(`unknown command "${command}"`)
  if (argv.includes("--help") || argv.includes("-h")) return { ...loadConfig([], env), command: "help" }

  const host = flagValue(argv, "host") ?? env.KIKO_HOST?.trim() ?? "127.0.0.1"
  const port = parsePort(flagValue(argv, "port") ?? env.KIKO_PORT?.trim() ?? env.PORT?.trim() ?? "8787")
  const dataDir = resolve(flagValue(argv, "data") ?? env.KIKO_DATA_DIR?.trim() ?? "kiko-data")
  const serverDir = resolve(flagValue(argv, "server-dir") ?? env.KIKO_SERVER_DIR?.trim() ?? DEFAULT_SERVER_DIR)
  const serveWeb = !argv.includes("--no-web") && parseBool("KIKO_SERVE_WEB", env.KIKO_SERVE_WEB) !== false
  const rawWebDir = flagValue(argv, "web-dir") ?? env.KIKO_WEB_DIR?.trim() ?? DEFAULT_WEB_DIR
  const webDir = serveWeb && rawWebDir !== null ? resolve(rawWebDir) : null
  const rawPublicUrl = flagValue(argv, "public-url") ?? env.KIKO_PUBLIC_URL?.trim()
  const publicUrl = rawPublicUrl ? parsePublicUrl(rawPublicUrl) : null
  // Only a proxy on this machine can reach a loopback listener, so its forwarded headers can be believed by default.
  const trustProxy = parseBool("KIKO_TRUST_PROXY", env.KIKO_TRUST_PROXY) ?? LOOPBACK_HOSTS.has(host)
  const logRequests = parseBool("KIKO_LOG_REQUESTS", env.KIKO_LOG_REQUESTS) ?? false

  const vars: Record<string, string> = {}
  for (const name of PASSTHROUGH_VARS) {
    const value = env[name]?.trim()
    if (value) vars[name] = value
  }
  vars.DEFAULT_TIMEZONE ??= Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

  const app = parseApp(flagValue(argv, "app") ?? env.KIKO_APP_URL?.trim() ?? DEFAULT_APP)
  const givenCode =
    flagValue(argv, "code")?.trim() || (command === "add-device" ? positional(args)?.trim() : undefined) || null
  const pairCode = givenCode ?? (env.KIKO_PAIR?.trim() || null)
  if (command === "pair" && pairCode === null) throw new ConfigError("pair needs --code <code> or KIKO_PAIR (from app.kiko.works)")
  if (command === "add-device" && pairCode === null) throw new ConfigError("add-device needs the code from app.kiko.works")
  if ((command === "pair" || command === "add-device") && pairCode !== null && !PAIR_CODE.test(pairCode)) {
    throw new ConfigError(BAD_CODE)
  }
  const serverName =
    (flagValue(argv, "name") ?? env.KIKO_NAME ?? env.KIKO_SERVER_NAME ?? "").trim() || hostname().replace(/\.local$/i, "")

  return { command, host, port, dataDir, serverDir, webDir, publicUrl, trustProxy, logRequests, vars, app, pairCode, serverName }
}

export const USAGE = `Run Kiko's backend on your own machine: a VPS, a home server or your laptop.

Usage: node apps/selfhost/src/main.ts [command] [options]

Commands:
  start        Start the backend (default)
  key          Print the access key and a one-click sign-in link
  rotate-key   Replace the access key; signs every browser out
  pair         Link this server to your app.kiko.works account with a one-time code from there
  add-device   Let one more browser use this server: run the command app.kiko.works shows
  help         Show this help

Options (environment variable in brackets):
  --host <addr>        Interface to listen on [KIKO_HOST] (default 127.0.0.1; use 0.0.0.0 to expose it)
  --port <n>           Port [KIKO_PORT or PORT] (default 8787)
  --data <dir>         Data directory [KIKO_DATA_DIR] (default ./kiko-data)
  --public-url <url>   Address browsers use, e.g. https://kiko.example.com [KIKO_PUBLIC_URL]
  --no-web             Serve the API only, not the web app [KIKO_SERVE_WEB=false]
  --server-dir <dir>   Backend build [KIKO_SERVER_DIR] (default apps/server/.split-dist)
  --web-dir <dir>      Web build [KIKO_WEB_DIR] (default apps/web/dist)
  --code <code>        pair, add-device: the one-time code app.kiko.works showed [KIKO_PAIR]
  --app <url>          pair: the app to link to [KIKO_APP_URL] (default ${DEFAULT_APP})
  --name <name>        pair: what to call this computer there [KIKO_NAME] (default its host name)

Also read: KIKO_ACCESS_KEY, VAULT_MASTER_KEY (generated into <data>/secrets.json when unset),
KIKO_TRUST_PROXY, KIKO_LOG_REQUESTS, and the backend's own settings: ${PASSTHROUGH_VARS.join(", ")}.`
