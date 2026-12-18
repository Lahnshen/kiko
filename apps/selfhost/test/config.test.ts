import { describe, expect, it } from "bun:test"
import { ConfigError, loadConfig } from "../src/config.ts"

describe("loadConfig", () => {
  it("defaults to a loopback listener that trusts its local reverse proxy", () => {
    const config = loadConfig([], {})
    expect(config.command).toBe("start")
    expect(config.host).toBe("127.0.0.1")
    expect(config.port).toBe(8787)
    expect(config.trustProxy).toBe(true)
    expect(config.publicUrl).toBeNull()
    expect(config.serverDir.endsWith("apps/server/.split-dist")).toBe(true)
    expect(config.webDir?.endsWith("apps/web/dist")).toBe(true)
    expect(config.vars.DEFAULT_TIMEZONE).toBeTruthy()
  })

  it("does not trust forwarded headers on a public interface unless told to", () => {
    expect(loadConfig(["--host", "0.0.0.0"], {}).trustProxy).toBe(false)
    expect(loadConfig(["--host", "0.0.0.0"], { KIKO_TRUST_PROXY: "true" }).trustProxy).toBe(true)
    expect(loadConfig([], { KIKO_TRUST_PROXY: "0" }).trustProxy).toBe(false)
  })

  it("lets flags win over the environment", () => {
    const config = loadConfig(["start", "--port=9000", "--data", "/srv/kiko"], { KIKO_PORT: "7000", KIKO_DATA_DIR: "/elsewhere" })
    expect(config.port).toBe(9000)
    expect(config.dataDir).toBe("/srv/kiko")
  })

  it("reads PORT as a fallback, for platforms that assign one", () => {
    expect(loadConfig([], { PORT: "3000" }).port).toBe(3000)
  })

  it("runs headless without the web app", () => {
    expect(loadConfig(["--no-web"], {}).webDir).toBeNull()
    expect(loadConfig([], { KIKO_SERVE_WEB: "false" }).webDir).toBeNull()
  })

  it("passes through only the backend's own settings", () => {
    const config = loadConfig([], { KIKO_MODEL: "anthropic/claude-opus-5-5", EMAIL_OWNER: " me@example.com ", HOME: "/root", AWS_SECRET: "x", GITHUB_TOKEN: "" })
    expect(config.vars.KIKO_MODEL).toBe("anthropic/claude-opus-5-5")
    expect(config.vars.EMAIL_OWNER).toBe("me@example.com")
    expect(config.vars).not.toHaveProperty("HOME")
    expect(config.vars).not.toHaveProperty("AWS_SECRET")
    expect(config.vars).not.toHaveProperty("GITHUB_TOKEN")
  })

  it("accepts an origin as the public URL and refuses anything else", () => {
    expect(loadConfig([], { KIKO_PUBLIC_URL: "https://kiko.example.com" }).publicUrl?.origin).toBe("https://kiko.example.com")
    expect(() => loadConfig([], { KIKO_PUBLIC_URL: "https://kiko.example.com/app" })).toThrow(ConfigError)
    expect(() => loadConfig([], { KIKO_PUBLIC_URL: "ftp://kiko.example.com" })).toThrow(ConfigError)
    expect(() => loadConfig([], { KIKO_PUBLIC_URL: "kiko.example.com" })).toThrow(ConfigError)
  })

  it("refuses bad ports, booleans and commands", () => {
    expect(() => loadConfig(["--port", "0"], {})).toThrow(ConfigError)
    expect(() => loadConfig(["--port"], {})).toThrow(ConfigError)
    expect(() => loadConfig([], { KIKO_TRUST_PROXY: "maybe" })).toThrow(ConfigError)
    expect(() => loadConfig(["deploy"], {})).toThrow(ConfigError)
  })

  it("reads the key commands and help", () => {
    expect(loadConfig(["key", "--data", "/d"], {}).command).toBe("key")
    expect(loadConfig(["rotate-key"], {}).command).toBe("rotate-key")
    expect(loadConfig(["--help"], {}).command).toBe("help")
  })
})
