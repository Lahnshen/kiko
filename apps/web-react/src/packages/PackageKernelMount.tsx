import { Suspense, type ReactNode } from "react"
import { lazyChunk } from "~/lib/chunkReloadGuard"

const LazyPackageKernel = lazyChunk(() =>
  import("./runtime/PackageKernel").then((m) => ({ default: m.PackageKernel })),
)

export interface PackageKernelMountProps {
  readonly activeThreadId?: string
}

export function PackageKernelMount({ activeThreadId }: PackageKernelMountProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LazyPackageKernel activeThreadId={activeThreadId} />
    </Suspense>
  )
}
