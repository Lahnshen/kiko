import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The secrets a backend cannot run without. On Cloudflare the control plane seeds them as Worker secrets; here they
 * live in `<data>/secrets.json` (mode 0600), generated on first start. The access key and vault key can be overridden
 * from the environment, which takes precedence over the file; the relay key is only ever in the file.
 */
export interface Secrets {
  /**
   * Signs browsers in and authenticates app.kiko.works' gateway (`Authorization: Bearer`). Once linked it stays on
   * this computer: browsers reach the backend through the encrypted tunnel, which uses the key on loopback only.
   */
  readonly accessKey: string
  /** Encrypts the vault (provider keys, OAuth tokens). Losing it loses every saved credential. */
  readonly vaultMasterKey: string
  /**
   * What app.kiko.works holds for this server and the relay agent connects with. It opens nothing else: the control
   * plane cannot use it to read the backend, only to pass encrypted tunnel frames along.
   */
  readonly relayKey: string
}

export interface LoadedSecrets extends Secrets {
  /** Secrets this start generated, so the runner can say so once. */
  readonly generated: ReadonlyArray<keyof Secrets>
  readonly warnings: readonly string[]
}

const FILE = "secrets.json"
const MIN_ACCESS_KEY_LENGTH = 16

/** 32 random bytes as hex, as the control plane generates for a Cloudflare backend. */
const randomSecret = (): string => randomBytes(32).toString("hex")

export const secretsPath = (dataDir: string): string => join(dataDir, FILE)

function readStored(dataDir: string): Partial<Secrets> {
  const path = secretsPath(dataDir)
  if (!existsSync(path)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (cause) {
    throw new Error(`${path} is not valid JSON; fix or restore it from a backup before starting`, { cause })
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error(`${path} must hold a JSON object`)
  const record = parsed as Record<string, unknown>
  const pick = (key: keyof Secrets) => (typeof record[key] === "string" && record[key].trim() ? record[key].trim() : undefined)
  const accessKey = pick("accessKey")
  const vaultMasterKey = pick("vaultMasterKey")
  const relayKey = pick("relayKey")
  return {
    ...(accessKey ? { accessKey } : {}),
    ...(vaultMasterKey ? { vaultMasterKey } : {}),
    ...(relayKey ? { relayKey } : {}),
  }
}

function writeStored(dataDir: string, secrets: Partial<Secrets>): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const path = secretsPath(dataDir)
  const staging = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(staging, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 })
    chmodSync(staging, 0o600)
    renameSync(staging, path)
  } catch (error) {
    try {
      unlinkSync(staging)
    } catch {
      // The staging file was never written or is already gone.
    }
    throw error
  }
}

/** The secrets for this start: environment first, then the file, then fresh ones (written back to the file). */
export function loadSecrets(dataDir: string, env: Readonly<Record<string, string | undefined>>): LoadedSecrets {
  const stored = readStored(dataDir)
  const fromEnv = { accessKey: env.KIKO_ACCESS_KEY?.trim() || undefined, vaultMasterKey: env.VAULT_MASTER_KEY?.trim() || undefined }
  const warnings: string[] = []
  if (fromEnv.vaultMasterKey && stored.vaultMasterKey && fromEnv.vaultMasterKey !== stored.vaultMasterKey) {
    warnings.push(
      `VAULT_MASTER_KEY differs from the one in ${secretsPath(dataDir)}: credentials saved under the stored key will not decrypt.`,
    )
  }
  const generated: Array<keyof Secrets> = []
  const accessKey = fromEnv.accessKey ?? stored.accessKey ?? (generated.push("accessKey"), randomSecret())
  const vaultMasterKey = fromEnv.vaultMasterKey ?? stored.vaultMasterKey ?? (generated.push("vaultMasterKey"), randomSecret())
  const relayKey = stored.relayKey ?? (generated.push("relayKey"), randomSecret())
  if (accessKey.length < MIN_ACCESS_KEY_LENGTH) {
    warnings.push(`The access key is only ${accessKey.length} characters; anyone who guesses it controls this backend. Use 32 or more.`)
  }
  if (generated.length > 0) {
    // A value the environment supplied stays out of the file, so the file never silently pins it.
    writeStored(dataDir, {
      ...stored,
      ...(generated.includes("accessKey") ? { accessKey } : {}),
      ...(generated.includes("vaultMasterKey") ? { vaultMasterKey } : {}),
      ...(generated.includes("relayKey") ? { relayKey } : {}),
    })
  }
  return { accessKey, vaultMasterKey, relayKey, generated, warnings }
}

/** Replaces the stored access key. A key set in the environment still wins, so the caller refuses that case. */
export function rotateAccessKey(dataDir: string): string {
  const stored = readStored(dataDir)
  const accessKey = randomSecret()
  writeStored(dataDir, { ...stored, accessKey })
  return accessKey
}
