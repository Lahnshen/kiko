import { isRelayOrigin } from "@kiko/protocol"
import type { StoredBackend } from "./BackendConfig"

type Shown = Pick<StoredBackend, "backendOrigin" | "kind" | "serverName" | "workerName">

/** What to call the user's backend: the Worker's name, or the computer a self-hosted server runs on. */
export const backendName = (backend: Shown): string =>
  backend.kind === "self_hosted" ? backend.serverName || "Your server" : backend.workerName || "kiko"

/** Where it is, for people: a public address, or (linked by the setup command) no address at all. */
export const backendAddress = (backend: Shown): string =>
  isRelayOrigin(backend.backendOrigin) ? "Linked with the setup command, no public address needed" : backend.backendOrigin

/** A server linked by the setup command, which updates by running that command again. */
export const isLinkedServer = (backend: Pick<StoredBackend, "backendOrigin">): boolean => isRelayOrigin(backend.backendOrigin)
