import { describe, expect, it } from "vitest"
import { keyFromSignInLink } from "./server-session"

describe("keyFromSignInLink", () => {
  it("reads the key a self-hosted server's sign-in link carries in its fragment", () => {
    expect(keyFromSignInLink("https://kiko.example.com/#kiko-key=0123abcd")).toBe("0123abcd")
    expect(keyFromSignInLink("#kiko-key=0123abcd")).toBe("0123abcd")
    expect(keyFromSignInLink("#other=1&kiko-key=a%2Bb")).toBe("a+b")
  })

  it("finds no key in a plain address, a query string or a malformed fragment", () => {
    expect(keyFromSignInLink("https://kiko.example.com")).toBeNull()
    expect(keyFromSignInLink("https://kiko.example.com/?kiko-key=abc")).toBeNull()
    expect(keyFromSignInLink("#kiko-key=")).toBeNull()
    expect(keyFromSignInLink("#kiko-key=%E0%A4%A")).toBeNull()
  })
})
