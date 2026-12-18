import { describe, expect, it } from "bun:test"
import { ConfigError, loadConfig, USAGE } from "../src/config.ts"

const CODE = "0123456789abcdef0123456789abcdef"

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
    expect(loadConfig(["key", "--data", "/d"], {}).dataDir).toBe("/d")
    expect(loadConfig(["--help"], {}).command).toBe("help")
    expect(USAGE).toContain("add-device")
  })

  it("reads the pair code and refuses missing or malformed codes", () => {
    const pair = loadConfig(["pair", "--code", CODE], {})
    expect(pair.command).toBe("pair")
    expect(pair.pairCode).toBe(CODE)
    expect(() => loadConfig(["pair"], {})).toThrow(ConfigError)
    expect(() => loadConfig(["pair", "--code", "ABC"], {})).toThrow(/does not look right/)
    expect(() => loadConfig(["pair", "--code", CODE.toUpperCase()], {})).toThrow(/does not look right/)
    expect(() => loadConfig(["pair", "--code", `${CODE}0`], {})).toThrow(/does not look right/)
  })

  it("reads the pair code from KIKO_PAIR, with --code or the add-device argument winning", () => {
    const other = "fedcba9876543210fedcba9876543210"
    expect(loadConfig(["pair"], { KIKO_PAIR: CODE }).pairCode).toBe(CODE)
    expect(loadConfig(["pair", "--code", CODE], {}).pairCode).toBe(CODE)
    expect(loadConfig(["pair", "--code", CODE], { KIKO_PAIR: other }).pairCode).toBe(CODE)
    expect(loadConfig(["pair"], { KIKO_PAIR: ` ${CODE} ` }).pairCode).toBe(CODE)
    expect(loadConfig(["add-device"], { KIKO_PAIR: CODE }).pairCode).toBe(CODE)
    expect(loadConfig(["add-device", CODE], { KIKO_PAIR: other }).pairCode).toBe(CODE)
    expect(loadConfig(["add-device", "--code", CODE], { KIKO_PAIR: other }).pairCode).toBe(CODE)
  })

  it("refuses a malformed KIKO_PAIR like a malformed flag", () => {
    for (const bad of ["ABC", CODE.toUpperCase(), `${CODE}0`, "not-a-code"]) {
      expect(() => loadConfig(["pair"], { KIKO_PAIR: bad })).toThrow(/does not look right/)
      expect(() => loadConfig(["add-device"], { KIKO_PAIR: bad })).toThrow(/does not look right/)
      expect(() => loadConfig(["pair", "--code", CODE], { KIKO_PAIR: bad })).not.toThrow()
    }
    expect(() => loadConfig(["pair"], { KIKO_PAIR: "   " })).toThrow(ConfigError)
  })

  it("reads the server name from --name or KIKO_NAME, with the flag winning", () => {
    expect(loadConfig(["pair", "--code", CODE], { KIKO_NAME: " Studio " }).serverName).toBe("Studio")
    expect(loadConfig(["pair", "--name", "Flag", "--code", CODE], { KIKO_NAME: "Env" }).serverName).toBe("Flag")
    expect(loadConfig(["pair", "--code", CODE], { KIKO_NAME: "Studio", KIKO_SERVER_NAME: "Old" }).serverName).toBe("Studio")
    expect(loadConfig(["pair", "--code", CODE], { KIKO_SERVER_NAME: "Old" }).serverName).toBe("Old")
    expect(USAGE).toContain("KIKO_PAIR")
    expect(USAGE).toContain("KIKO_NAME")
  })

  it("reads add-device's code from the positional argument or --code", () => {
    for (const argv of [
      ["add-device", CODE],
      ["add-device", "--code", CODE],
      [`add-device`, `--code=${CODE}`],
      ["add-device", "--data", "/d", CODE],
      ["add-device", CODE, "--data", "/d"],
    ]) {
      const config = loadConfig(argv, {})
      expect(config.command).toBe("add-device")
      expect(config.pairCode).toBe(CODE)
    }
    expect(loadConfig(["add-device", "--data", "/d", CODE], {}).dataDir).toBe("/d")
    expect(() => loadConfig(["add-device"], {})).toThrow("add-device needs the code from app.kiko.works")
    expect(() => loadConfig(["add-device", "not-a-code"], {})).toThrow(/does not look right/)
    expect(() => loadConfig(["add-device", "--code", "1234"], {})).toThrow(/does not look right/)
  })
})
