import {
  ARTIFACT_BRIDGE_PROTOCOL,
  type ArtifactHandshakeEnvelope,
  type HostToSandboxMessage,
} from "@kiko/protocol/artifacts"
import { Component, h, render, type ComponentChildren, type ComponentType } from "preact"
import { defaultBridge } from "./bridge-client.js"
import { detectUiSdkSubpaths } from "./catalog.js"
import { linkArtifactModules, type LinkedArtifactModules } from "./module-linker.js"

interface ErrorBoundaryProps {
  readonly onError: (error: Error) => void
  readonly children?: ComponentChildren
}

interface ErrorBoundaryState {
  readonly error: Error | null
}

class ArtifactErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null }

  static override getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(error: Error): void {
    this.props.onError(error)
  }

  override render() {
    if (this.state.error) {
      return h(
        "div",
        { role: "alert", class: "tock-artifact-error" },
        h("strong", null, "Artifact render error"),
        h("pre", null, this.state.error.message),
      )
    }
    return this.props.children ?? null
  }
}

function applyThemeAttributes(theme: string, surface: string, reducedMotion: boolean): void {
  const root = document.documentElement
  root.dataset.theme = theme
  root.dataset.accent = "dusk"
  root.dataset.surface = surface
  root.dataset.reducedMotion = reducedMotion ? "true" : "false"
}

export function startArtifactSandbox(): void {
  const expectedNonce = document.documentElement.dataset.nonce ?? ""
  const expectedFrameId = document.documentElement.dataset.frameId ?? ""
  const rootEl = document.getElementById("root")
  if (!rootEl) return

  let handshakeComplete = false
  let activeLinked: LinkedArtifactModules | null = null
  let activeStyles: HTMLStyleElement[] = []
  let resizeObserver: ResizeObserver | null = null
  let lastHeight = 0
  let mountGen = 0

  const cleanupMounted = (): void => {
    mountGen += 1
    render(null, rootEl)
    for (const style of activeStyles) style.remove()
    activeStyles = []
    if (activeLinked) {
      activeLinked.dispose()
      activeLinked = null
    }
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
  }

  const reportHeight = (): void => {
    const nextHeight = Math.ceil(document.documentElement.getBoundingClientRect().height)
    if (nextHeight > 0 && nextHeight !== lastHeight) {
      lastHeight = nextHeight
      defaultBridge.host.resize(nextHeight)
    }
  }

  const mountArtifact = async (init: Extract<HostToSandboxMessage, { readonly kind: "init" }>): Promise<void> => {
    cleanupMounted()
    const gen = ++mountGen
    applyThemeAttributes(init.context.theme, init.context.surface, init.context.reducedMotion)

    let localLinked: LinkedArtifactModules | null = null
    try {
      // Auto-register only the @ui-sdk/web custom elements referenced by this artifact before mounting.
      const neededSubpaths = detectUiSdkSubpaths(init.files)
      if (neededSubpaths.length > 0) {
        await Promise.all(neededSubpaths.map((sub) => import(/* @vite-ignore */ `@ui-sdk/web/${sub}`)))
      }
      if (gen !== mountGen) return

      localLinked = linkArtifactModules(init.entry, init.files)
      activeLinked = localLinked

      for (const block of localLinked.cssBlocks) {
        const styleEl = document.createElement("style")
        styleEl.dataset.artifactCss = block.path
        styleEl.textContent = block.css
        document.head.appendChild(styleEl)
        activeStyles.push(styleEl)
      }

      const mod = (await import(/* @vite-ignore */ localLinked.entryUrl)) as { default?: ComponentType<Record<string, never>> }
      if (gen !== mountGen) return

      const App = mod.default
      if (typeof App !== "function") {
        throw new Error(`Artifact entry "${init.entry}" must export a default function component`)
      }

      let renderFailed = false
      render(
        h(
          ArtifactErrorBoundary,
          {
            onError: (err) => {
              renderFailed = true
              defaultBridge.host.reportError(err.message || "Render error", "render", err.stack)
            },
          },
          h(App, {}),
        ),
        rootEl,
      )

      if (renderFailed) return

      // Standalone artifacts own full-viewport scrolling (height: 100dvh); skip auto-resize feedback loops.
      if (init.context.surface !== "standalone") {
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => reportHeight())
          resizeObserver.observe(document.body)
        }
        void document.fonts?.ready.then(() => {
          if (gen === mountGen) reportHeight()
        })
        const initialHeight = Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, rootEl.scrollHeight))
        lastHeight = initialHeight
        defaultBridge.host.ready(initialHeight)
      } else {
        defaultBridge.host.ready()
      }
    } catch (error) {
      if (gen !== mountGen) {
        localLinked?.dispose()
        return
      }
      const err = error instanceof Error ? error : new Error(String(error))
      render(
        h(
          "div",
          { role: "alert", class: "tock-artifact-error" },
          h("strong", null, "Artifact failed to load"),
          h("pre", null, err.message),
        ),
        rootEl,
      )
      defaultBridge.host.reportError(err.message, "load", err.stack)
    }
  }

  window.addEventListener("error", (event) => {
    defaultBridge.host.reportError(event.message || "Uncaught error", "runtime", event.error?.stack)
  })
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason instanceof Error ? event.reason : new Error(String(event.reason))
    defaultBridge.host.reportError(reason.message || "Unhandled rejection", "runtime", reason.stack)
  })

  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (handshakeComplete || !expectedNonce || !expectedFrameId) return
    const data = event.data as Partial<ArtifactHandshakeEnvelope> | null
    if (
      !data ||
      data.protocol !== ARTIFACT_BRIDGE_PROTOCOL ||
      data.kind !== "handshake" ||
      data.nonce !== expectedNonce ||
      data.frameInstanceId !== expectedFrameId
    ) {
      return
    }
    const port = event.ports[0]
    if (!port) return
    handshakeComplete = true

    defaultBridge._attachPort(
      port,
      (msg) => {
        if (!msg || msg.protocol !== ARTIFACT_BRIDGE_PROTOCOL) return
        if (msg.kind === "init") {
          void mountArtifact(msg)
        } else if (msg.kind === "theme_update") {
          applyThemeAttributes(msg.theme, msg.surface, msg.reducedMotion)
        }
      },
      () => {
        cleanupMounted()
      },
    )
  })
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.getElementById("root")) {
  startArtifactSandbox()
}
