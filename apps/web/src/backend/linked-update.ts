import type { UpdateStatus } from "@kiko/protocol/host"
import { getHostInfo, getHostUpdate, startHostUpdate, waitForVersion } from "./host-api"

export type LinkedUpdateResult =
  | { readonly kind: "updated"; readonly version: string }
  | { readonly kind: "manual" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "not_applied"; readonly running: string }
  | { readonly kind: "timeout" }

const UPDATE_POLL_MS = 1_500

const UPDATE_STAGE_LABEL: Record<UpdateStatus["state"], string | null> = {
  idle: null,
  downloading: "Downloading…",
  installing: "Installing…",
  restarting: "Restarting…",
  failed: null,
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const MANUAL_MESSAGE =
  "This server wasn't installed by the setup command, so it can't update itself from here. Update it the way you installed it: rebuild the Docker image, or pull and rebuild the checkout, then restart it."

/**
 * Updates a linked server through its runner: asks it to start, follows its updater until it restarts, then waits for
 * health to report the staged version.
 */
export async function runLinkedUpdate(options: {
  readonly latestVersion: string | null
  readonly onStage?: (label: string) => void
}): Promise<LinkedUpdateResult> {
  const info = await getHostInfo()
  if (!info.selfUpdate) return { kind: "manual" }

  let lastStage: string | null = null
  const reportStage = (label: string) => {
    if (label === lastStage) return
    lastStage = label
    options.onStage?.(label)
  }

  let status = await startHostUpdate()
  for (;;) {
    const label = UPDATE_STAGE_LABEL[status.state]
    if (label) reportStage(label)
    if (status.state === "failed") {
      return { kind: "failed", message: status.error ?? "The update failed." }
    }
    if (status.state === "restarting" || status.state === "idle") break
    await delay(UPDATE_POLL_MS)
    try {
      status = await getHostUpdate()
    } catch {
      // The server can go down for the swap before a poll sees "restarting"; wait for the new version.
      break
    }
  }
  reportStage("Restarting…")
  // The version the server staged is the one to wait for; the app's idea of the latest is only a fallback.
  const target = status.targetVersion ?? options.latestVersion ?? null
  if (target === null) return { kind: "timeout" }
  const result = await waitForVersion(target)
  switch (result.kind) {
    case "updated":
      return { kind: "updated", version: target }
    case "other_version":
      return { kind: "not_applied", running: result.version }
    case "timeout":
      return { kind: "timeout" }
  }
}

export function linkedUpdateMessage(result: Exclude<LinkedUpdateResult, { kind: "updated" }>): string {
  switch (result.kind) {
    case "manual":
      return MANUAL_MESSAGE
    case "failed":
      return result.message
    case "not_applied":
      return `The update did not apply. Your server restarted on version ${result.running}, the one it had before. Try again, or run \`kiko update\` on the server.`
    case "timeout":
      return "The server restarted but did not come back yet. It may still be starting. Check again in a minute."
  }
}
