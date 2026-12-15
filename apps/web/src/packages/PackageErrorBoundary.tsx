import type { PackageId } from "@kiko/protocol/packages"
import { Component, type ErrorInfo, type ReactNode } from "react"
import { markPackageCrashed } from "./slot-store"

interface PackageErrorBoundaryProps {
  readonly packageId: PackageId
  readonly slot: string
  readonly resetKey?: string
  readonly fallback: ReactNode
  readonly children: ReactNode
}

interface PackageErrorBoundaryState {
  readonly failed: boolean
  readonly resetKey?: string
}

export class PackageErrorBoundary extends Component<PackageErrorBoundaryProps, PackageErrorBoundaryState> {
  override state: PackageErrorBoundaryState = {
    failed: false,
    resetKey: this.props.resetKey,
  }

  static getDerivedStateFromError(): Partial<PackageErrorBoundaryState> {
    return { failed: true }
  }

  static getDerivedStateFromProps(
    props: PackageErrorBoundaryProps,
    state: PackageErrorBoundaryState,
  ): Partial<PackageErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { failed: false, resetKey: props.resetKey }
    }
    return null
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    markPackageCrashed(this.props.packageId, error.message || "slot_render_failed", this.props.resetKey)
  }

  override render(): ReactNode {
    if (this.state.failed) return this.props.fallback
    return this.props.children
  }
}
