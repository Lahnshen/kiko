import { describe, expect, test } from "vitest"
import { resolvePendingUpdate } from "./ReleasePeekCard"

describe("resolvePendingUpdate", () => {
  test("returns null when neither backend nor web update is available", () => {
    expect(
      resolvePendingUpdate({
        backendUpdateAvailable: false,
        latestBackendVersion: "0.2.1",
        webUpdateAvailable: false,
        latestWebBuildId: null,
      }),
    ).toBeNull()
  })

  test("returns web update when only a newer web build is live", () => {
    expect(
      resolvePendingUpdate({
        backendUpdateAvailable: false,
        latestBackendVersion: "0.2.1",
        webUpdateAvailable: true,
        latestWebBuildId: "8807fe97-m1234",
      }),
    ).toEqual({
      kind: "web",
      dismissKey: "web:8807fe97-m1234",
      buildId: "8807fe97-m1234",
    })
  })

  test("returns null when webUpdateAvailable is true but latestWebBuildId is null", () => {
    expect(
      resolvePendingUpdate({
        backendUpdateAvailable: false,
        latestBackendVersion: "0.2.1",
        webUpdateAvailable: true,
        latestWebBuildId: null,
      }),
    ).toBeNull()
  })

  test("prioritizes backend update over web update so one deploy + reload covers both", () => {
    expect(
      resolvePendingUpdate({
        backendUpdateAvailable: true,
        latestBackendVersion: "0.2.2",
        webUpdateAvailable: true,
        latestWebBuildId: "8807fe97-m1234",
      }),
    ).toEqual({
      kind: "backend",
      dismissKey: "0.2.2",
      version: "0.2.2",
    })
  })
})
