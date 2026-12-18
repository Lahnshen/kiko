/**
 * The self-updater against a local stand-in for app.kiko.works and a real tar.gz. Runs under Node (`node --test`), as
 * the runner does in production.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { after, describe, it } from "node:test"
import { createUpdater, UpdateRefused, type UpdaterOptions } from "../src/update.ts"

const tempDirs: string[] = []
const servers: Server[] = []

after(() => {
  for (const server of servers) server.close()
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const until = async (check: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const execFileP = (file: string, args: string[], options: Parameters<typeof execFile>[2] = {}): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(file, args, options, (error) => (error ? reject(error) : resolve()))
  })

interface ArchiveSpec {
  readonly version?: string
  readonly includeRunner?: boolean
  readonly packageJson?: string
}

/** A real tar.gz laid out like the packed bundle: kiko/{kiko-selfhost.mjs,bundle.json,package.json}. */
async function buildArchive(spec: ArchiveSpec = {}): Promise<{ archive: Buffer; digest: string; packageJson: string }> {
  const work = makeTemp("kiko-update-build-")
  const kiko = join(work, "kiko")
  mkdirSync(kiko, { recursive: true })
  const version = spec.version ?? "9.9.9"
  if (spec.includeRunner !== false) writeFileSync(join(kiko, "kiko-selfhost.mjs"), "// the next runner\n")
  const packageJson =
    spec.packageJson ??
    `${JSON.stringify({ name: "kiko-selfhost", version, private: true, type: "module", dependencies: { miniflare: "1.0.0" } }, null, 2)}\n`
  writeFileSync(join(kiko, "package.json"), packageJson)
  writeFileSync(join(kiko, "bundle.json"), `${JSON.stringify({ version, protocol: 1 }, null, 2)}\n`)
  const archivePath = join(work, "kiko-selfhost.tar.gz")
  await execFileP("tar", ["-czf", archivePath, "-C", work, "kiko"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  })
  const archive = readFileSync(archivePath)
  return { archive, digest: createHash("sha256").update(archive).digest("hex"), packageJson }
}

interface AppOptions {
  readonly checksum?: string
  readonly checksumStatus?: number
}

/** A stand-in for app.kiko.works serving the bundle and its checksum. */
async function startApp(archive: Buffer, digest: string, options: AppOptions = {}) {
  const server = createServer((req, res) => {
    if (req.url === "/selfhost/kiko-selfhost.tar.gz.sha256") {
      if (options.checksumStatus !== undefined) {
        res.writeHead(options.checksumStatus, { "content-type": "text/plain" })
        res.end("not found")
        return
      }
      res.writeHead(200, { "content-type": "text/plain" })
      res.end(`${options.checksum ?? digest}  kiko-selfhost.tar.gz\n`)
      return
    }
    if (req.url === "/selfhost/kiko-selfhost.tar.gz") {
      res.writeHead(200, { "content-type": "application/gzip" })
      res.end(archive)
      return
    }
    res.writeHead(404)
    res.end()
  })
  servers.push(server)
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
  })
  return `http://127.0.0.1:${port}`
}

/** A kikoHome with a running app/ folder. */
function installCurrent(packageJson: string, withModules = true): { kikoHome: string; appDir: string } {
  const kikoHome = makeTemp("kiko-update-home-")
  const appDir = join(kikoHome, "app")
  mkdirSync(appDir, { recursive: true })
  writeFileSync(join(appDir, "package.json"), packageJson)
  writeFileSync(join(appDir, "kiko-selfhost.mjs"), "// the running runner\n")
  writeFileSync(join(appDir, "bundle.json"), `${JSON.stringify({ version: "1.0.0" }, null, 2)}\n`)
  if (withModules) mkdirSync(join(appDir, "node_modules"), { recursive: true })
  return { kikoHome, appDir }
}

function makeUpdater(
  app: string,
  kikoHome: string,
  appDir: string,
  overrides: Partial<UpdaterOptions> = {},
): { updater: ReturnType<typeof createUpdater>; logs: string[]; restarts: () => number } {
  const logs: string[] = []
  let restarts = 0
  const updater = createUpdater({
    app,
    appDir,
    kikoHome,
    supervised: true,
    version: "1.0.0",
    log: (line) => logs.push(line),
    onRestart: () => {
      restarts += 1
    },
    ...overrides,
  })
  return { updater, logs, restarts: () => restarts }
}

describe("self updater", () => {
  it("refuses to update when not started by the wrapper", () => {
    const { kikoHome, appDir } = installCurrent("{}")
    const { updater, logs, restarts } = makeUpdater("http://127.0.0.1:1", kikoHome, appDir, { supervised: false })
    const initial = updater.status()
    assert.equal(initial.state, "idle")
    assert.equal(typeof initial.at, "number")
    assert.throws(
      () => updater.start(),
      (error: unknown) =>
        error instanceof UpdateRefused &&
        error.code === "update_unavailable" &&
        error.message ===
          "This server was not installed by the setup command, so it cannot update itself. Update it the way it was installed.",
    )
    assert.equal(updater.status().state, "idle")
    assert.deepEqual(logs, [])
    assert.equal(restarts(), 0)
  })

  it("downloads, checks, stages and restarts, reusing node_modules when package.json is unchanged", async () => {
    const { archive, digest, packageJson } = await buildArchive()
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, logs, restarts } = makeUpdater(app, kikoHome, appDir)

    const started = updater.start()
    assert.equal(started.state, "downloading")
    assert.equal(started.targetVersion, undefined)
    assert.equal(started.error, undefined)

    await until(() => restarts() === 1)
    // Let any stray second callback show itself.
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(restarts(), 1)

    const status = updater.status()
    assert.equal(status.state, "restarting")
    assert.equal(status.targetVersion, "9.9.9")
    assert.equal(status.error, undefined)

    const next = join(kikoHome, "app.next")
    assert.equal(readFileSync(join(next, "kiko-selfhost.mjs"), "utf8"), "// the next runner\n")
    assert.equal(readFileSync(join(next, ".ready"), "utf8"), "9.9.9")
    assert.equal(readFileSync(join(next, ".reuse-modules"), "utf8"), "")
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.ok(logs.some((line) => line === "Update to 9.9.9 staged; restarting."))
  })

  it("unpacks without taking the packer's owner", async () => {
    const { archive, digest, packageJson } = await buildArchive()
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent(packageJson)

    const tarCalls: Array<{ file: string; args: string[] }> = []
    const fakeExecFile: NonNullable<UpdaterOptions["execFile"]> = (file, args, options, callback) => {
      tarCalls.push({ file, args: [...args] })
      execFile(file, [...args], options, (error, stdout, stderr) => callback(error, stdout, stderr))
    }
    const { updater, restarts } = makeUpdater(app, kikoHome, appDir, { execFile: fakeExecFile })

    updater.start()
    await until(() => restarts() === 1)
    const tarExecutable =
      process.platform === "win32" ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\tar.exe` : "tar"
    assert.equal(tarCalls.length, 1)
    assert.equal(tarCalls[0]!.file, tarExecutable)
    assert.deepEqual(tarCalls[0]!.args, [
      "-xzf",
      join(kikoHome, "update.tmp", "kiko-selfhost.tar.gz"),
      "-C",
      join(kikoHome, "app.next"),
      "--strip-components=1",
      "--no-same-owner",
    ])
  })

  it("fails when the offered version is the one already running", async () => {
    const { archive, digest, packageJson } = await buildArchive({ version: "1.0.0" })
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, logs, restarts } = makeUpdater(app, kikoHome, appDir)

    updater.start()
    await until(() => updater.status().state === "failed")
    const status = updater.status()
    assert.equal(status.error, "Kiko is already on 1.0.0.")
    assert.equal(status.targetVersion, "1.0.0")
    assert.equal(existsSync(join(kikoHome, "app.next")), false)
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.equal(restarts(), 0)
    assert.ok(logs.some((line) => line === "Update failed: Kiko is already on 1.0.0."))
  })

  it("fails when the offered version is not newer than the running one", async () => {
    const { archive, digest, packageJson } = await buildArchive({ version: "0.9.0" })
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, logs, restarts } = makeUpdater(app, kikoHome, appDir)

    updater.start()
    await until(() => updater.status().state === "failed")
    const status = updater.status()
    assert.equal(status.error, "The update on offer (0.9.0) is not newer than the running version (1.0.0).")
    assert.equal(status.targetVersion, "0.9.0")
    assert.equal(existsSync(join(kikoHome, "app.next")), false)
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.equal(restarts(), 0)
    assert.ok(logs.some((line) => line.startsWith("Update failed: The update on offer (0.9.0)")))
  })

  it("refuses a second start while an update is running", async () => {
    const { archive, digest, packageJson } = await buildArchive()
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, restarts } = makeUpdater(app, kikoHome, appDir)

    assert.equal(updater.start().state, "downloading")
    assert.throws(
      () => updater.start(),
      (error: unknown) =>
        error instanceof UpdateRefused && error.code === "update_in_progress" && error.message === "An update is already running.",
    )
    await until(() => restarts() === 1)
    assert.equal(updater.status().state, "restarting")
  })

  it("fails on a checksum mismatch and leaves no app.next behind", async () => {
    const { archive, digest, packageJson } = await buildArchive()
    const wrong = digest === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64)
    const app = await startApp(archive, digest, { checksum: wrong })
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, logs, restarts } = makeUpdater(app, kikoHome, appDir)

    updater.start()
    await until(() => updater.status().state === "failed")
    const status = updater.status()
    assert.equal(status.error, "the download did not match its checksum")
    assert.equal(status.targetVersion, undefined)
    assert.equal(existsSync(join(kikoHome, "app.next")), false)
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.equal(restarts(), 0)
    assert.ok(logs.some((line) => line.startsWith("Update failed:")))
  })

  it("fails when the app has no checksum", async () => {
    const { archive, digest, packageJson } = await buildArchive()
    const app = await startApp(archive, digest, { checksumStatus: 404 })
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, restarts } = makeUpdater(app, kikoHome, appDir)

    updater.start()
    await until(() => updater.status().state === "failed")
    assert.match(updater.status().error ?? "", /app\.kiko\.works sent no checksum/)
    assert.equal(existsSync(join(kikoHome, "app.next")), false)
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.equal(restarts(), 0)
  })

  it("fails when the archive is not a Kiko bundle", async () => {
    const { archive, digest, packageJson } = await buildArchive({ includeRunner: false })
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent(packageJson)
    const { updater, restarts } = makeUpdater(app, kikoHome, appDir)

    updater.start()
    await until(() => updater.status().state === "failed")
    assert.equal(updater.status().error, "the update is not a Kiko bundle")
    assert.equal(existsSync(join(kikoHome, "app.next")), false)
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.equal(restarts(), 0)
  })

  it("installs modules with npm when package.json changed, without running real npm", async () => {
    const { archive, digest, packageJson } = await buildArchive()
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent('{"name":"kiko-selfhost","version":"1.0.0","dependencies":{}}\n')

    const npmCalls: Array<{ file: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number }> = []
    const fakeExecFile: NonNullable<UpdaterOptions["execFile"]> = (file, args, options, callback) => {
      if (args[1] === "install") {
        npmCalls.push({ file, args: [...args], cwd: options.cwd, env: options.env, timeout: options.timeout })
        callback(null, "", "")
        return
      }
      execFile(file, [...args], options, (error, stdout, stderr) => callback(error, stdout, stderr))
    }
    const { updater, restarts } = makeUpdater(app, kikoHome, appDir, { execFile: fakeExecFile })

    updater.start()
    await until(() => restarts() === 1)
    assert.equal(updater.status().state, "restarting")
    assert.equal(updater.status().targetVersion, "9.9.9")

    const next = join(kikoHome, "app.next")
    assert.equal(readFileSync(join(next, ".ready"), "utf8"), "9.9.9")
    assert.equal(existsSync(join(next, ".reuse-modules")), false)
    assert.equal(readFileSync(join(next, "package.json"), "utf8"), packageJson)

    const nodeDir = dirname(process.execPath)
    const npmCli = [
      join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    ].find((candidate) => existsSync(candidate))
    assert.ok(npmCli, "this test needs npm next to Node")
    assert.equal(npmCalls.length, 1)
    const call = npmCalls[0]!
    assert.equal(call.file, process.execPath)
    assert.deepEqual(call.args, [npmCli, "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"])
    assert.equal(call.cwd, next)
    assert.equal(call.timeout, 15 * 60_000)
    assert.equal(call.env?.PATH, `${nodeDir}${delimiter}${process.env.PATH ?? ""}`)
  })

  it("reports the tail of npm's stderr when installing modules fails", async () => {
    const { archive, digest } = await buildArchive()
    const app = await startApp(archive, digest)
    const { kikoHome, appDir } = installCurrent('{"name":"kiko-selfhost","version":"1.0.0","dependencies":{}}\n')
    const stderr = `${"a".repeat(600)}boom\n`
    const fakeExecFile: NonNullable<UpdaterOptions["execFile"]> = (file, args, options, callback) => {
      if (args[1] === "install") {
        callback(new Error("npm failed"), "", stderr)
        return
      }
      execFile(file, [...args], options, (error, stdout, out) => callback(error, stdout, out))
    }
    const { updater, restarts } = makeUpdater(app, kikoHome, appDir, { execFile: fakeExecFile })

    updater.start()
    await until(() => updater.status().state === "failed")
    const status = updater.status()
    assert.equal(status.targetVersion, "9.9.9")
    assert.equal(status.error?.length, 500)
    assert.ok(status.error?.endsWith("boom"))
    assert.equal(existsSync(join(kikoHome, "app.next")), false)
    assert.equal(existsSync(join(kikoHome, "update.tmp")), false)
    assert.equal(restarts(), 0)
  })
})
