import {
  ResolvedProfile,
  type AdditiveSlotName,
  type ExclusiveSlotName,
  type PackageId,
} from "@kiko/protocol/packages"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { useEffect, useRef } from "react"
import { callBackend } from "~/backend/calls"
import { liveSyncHub } from "~/lib/live-sync"
import { hasSandboxedSlotRenderer } from "../SlotOutlet"
import { setPackageBootState, setPackageSlots } from "../slot-store"
import { loadProfileSlots } from "./loader"
import {
  beginPackageStage2Boot,
  didPreviousBootCrash,
  isSafeModeUrl,
  settlePackageStage2Boot,
} from "./safe-mode"
import { installSandboxedSlotRenderer } from "./SandboxedSlotFrame"
import { clearSdkRegistry, toPackageScope } from "./sdk-host"
import { syncPackageSkins, unmountAllSkins } from "./skins"

export interface PackageKernelProps {
  readonly activeThreadId?: string
  readonly navigate?: (path: string) => void
}

const decodeResolvedProfile = Schema.decodeUnknownOption(ResolvedProfile)

const EMPTY_EXCLUSIVE = new Map<ExclusiveSlotName, TockSlotEntryDescriptor>()
const EMPTY_ADDITIVE = new Map<AdditiveSlotName, readonly TockSlotEntryDescriptor[]>()
const EMPTY_PAGES = new Map<PackageId, TockSlotEntryDescriptor>()

export function PackageKernel({ activeThreadId, navigate }: PackageKernelProps): null {
  const runSeqRef = useRef(0)
  const safeModeRef = useRef<boolean | null>(null)
  const navigateRef = useRef(navigate)
  navigateRef.current = navigate

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- syncs external package skins and slot descriptors with TockDO profile on mount, thread change, package domain events, and WS reconnect
  useEffect(() => {
    if (!hasSandboxedSlotRenderer()) installSandboxedSlotRenderer()
    const scope = activeThreadId ? toPackageScope(activeThreadId) : "global"

    const enterSafeMode = (): void => {
      safeModeRef.current = true
      unmountAllSkins()
      clearSdkRegistry()
      setPackageSlots({
        safeMode: true,
        bootState: "safe_mode",
        exclusive: EMPTY_EXCLUSIVE,
        additive: EMPTY_ADDITIVE,
        pages: EMPTY_PAGES,
      })
      setPackageBootState("safe_mode", true)
    }

    const runSync = async (): Promise<void> => {
      if (safeModeRef.current === null) {
        const urlSafe = isSafeModeUrl()
        const crashedPrev = !urlSafe && didPreviousBootCrash()
        safeModeRef.current = urlSafe || crashedPrev
        if (crashedPrev) settlePackageStage2Boot()
      }

      if (safeModeRef.current || isSafeModeUrl()) {
        enterSafeMode()
        return
      }

      const seq = ++runSeqRef.current
      setPackageBootState("booting", false)
      beginPackageStage2Boot()

      try {
        const raw = await callBackend("package.resolve", { scope })
        if (seq !== runSeqRef.current) return

        const decoded = decodeResolvedProfile(raw)
        if (Option.isNone(decoded)) {
          setPackageBootState("error", false)
          settlePackageStage2Boot()
          return
        }

        const profile = decoded.value
        await syncPackageSkins(profile)
        if (seq !== runSeqRef.current) return

        const loaded = await loadProfileSlots(profile, {
          activeChannelId: activeThreadId ?? null,
          navigate: navigateRef.current,
        })
        if (seq !== runSeqRef.current) return

        setPackageSlots({
          epoch: profile.epoch,
          safeMode: false,
          bootState: "ready",
          exclusive: loaded.exclusive,
          additive: loaded.additive,
          pages: loaded.pages,
        })
        settlePackageStage2Boot()
      } catch {
        if (seq === runSeqRef.current) {
          setPackageBootState("error", false)
          settlePackageStage2Boot()
        }
      }
    }

    void runSync()

    const offDomain = liveSyncHub.onDomainChange("packages", (change) => {
      if (change.sourceEvent === "unknown") return
      void runSync()
    })
    const offReconnect = liveSyncHub.onReconnect(() => {
      void runSync()
    })

    return () => {
      runSeqRef.current += 1
      offDomain()
      offReconnect()
    }
  }, [activeThreadId])

  return null
}
