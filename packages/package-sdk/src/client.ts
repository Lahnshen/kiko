import type { AdditiveSlotName, ExclusiveSlotName, PackageId, PackageScope } from "@kiko/protocol/packages"

export interface TockClientMessage {
  readonly id: string
  readonly role: "user" | "assistant"
  readonly text: string
  readonly timestamp?: number
  readonly isStreaming?: boolean
}

export interface TockActiveThread {
  readonly id: string
  readonly title: string
  readonly channelId: string
}

export interface TockStreamingState {
  readonly busy: boolean
  readonly streamingText: string
}

export interface TockPackageStateHandle<T = unknown> {
  readonly value: T
  readonly version: number
  readonly loading: boolean
  readonly patch: (next: T | ((prev: T) => T)) => Promise<void>
}

export interface TockShortcutSpec {
  readonly id: string
  readonly keys: string
  readonly description: string
  readonly onTrigger: () => void
}

export interface TockIconOverride {
  readonly viewBox?: string
  readonly svgInnerHtml: string
}

export interface TockClientSdk {
  readonly packageId: PackageId
  readonly version: string
  readonly useActiveThread: () => TockActiveThread | null
  readonly useMessages: (threadId?: string) => readonly TockClientMessage[]
  readonly useStreamingState: (threadId?: string) => TockStreamingState
  readonly sendMessage: (text: string, opts?: { readonly threadId?: string }) => Promise<void>
  readonly navigate: (path: string) => void
  readonly toast: (message: string, kind?: "info" | "success" | "warning" | "error") => void
  readonly usePackageState: <T = unknown>(scope?: "global" | "channel") => TockPackageStateHandle<T>
  readonly usePackageSettings: <T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>() => T
  readonly callServer: <R = unknown>(
    action: string,
    args?: Readonly<Record<string, unknown>>,
    opts?: { readonly channelId?: string | null },
  ) => Promise<R>
  readonly onServerEvent: <E = unknown>(eventName: string, handler: (payload: E) => void) => () => void
  readonly registerShortcut?: (shortcut: TockShortcutSpec) => () => void
  readonly setIconOverrides?: (overrides: Readonly<Record<string, TockIconOverride>>) => void
}

export interface TockSlotProps<TProps extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly sdk: TockClientSdk
  readonly slot: ExclusiveSlotName | AdditiveSlotName
  readonly props: TProps
  readonly defaultContent?: unknown
}

export type TockSlotComponent<TProps extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> = (
  input: TockSlotProps<TProps>,
) => unknown

export interface TockSlotEntryDescriptor {
  readonly packageId: PackageId
  readonly version: string
  readonly slot: ExclusiveSlotName | AdditiveSlotName
  readonly trust: "declarative" | "sandboxed" | "native"
  readonly exportName: string
  readonly title?: string
  readonly order: number
  readonly scope: PackageScope
  readonly config: Readonly<Record<string, unknown>>
  readonly connectAllowlist: readonly string[]
  readonly uiAssetUrl?: string
  readonly component?: TockSlotComponent
  readonly sdk?: TockClientSdk
}

export interface TockPackageUiModule {
  readonly default?: TockSlotComponent | Readonly<Record<string, TockSlotComponent>>
  readonly [exportName: string]: unknown
}

export const TOCK_SDK_DTS = `declare module "@tock/sdk" {
  export interface TockClientMessage {
    readonly id: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly timestamp?: number;
    readonly isStreaming?: boolean;
  }
  export interface TockActiveThread {
    readonly id: string;
    readonly title: string;
    readonly channelId: string;
  }
  export interface TockStreamingState {
    readonly busy: boolean;
    readonly streamingText: string;
  }
  export interface TockPackageStateHandle<T = unknown> {
    readonly value: T;
    readonly version: number;
    readonly loading: boolean;
    readonly patch: (next: T | ((prev: T) => T)) => Promise<void>;
  }
  export interface TockShortcutSpec {
    readonly id: string;
    readonly keys: string;
    readonly description: string;
    readonly onTrigger: () => void;
  }
  export interface TockIconOverride {
    readonly viewBox?: string;
    readonly svgInnerHtml: string;
  }
  export interface TockClientSdk {
    readonly packageId: string;
    readonly version: string;
    useActiveThread(): TockActiveThread | null;
    useMessages(threadId?: string): readonly TockClientMessage[];
    useStreamingState(threadId?: string): TockStreamingState;
    sendMessage(text: string, opts?: { readonly threadId?: string }): Promise<void>;
    navigate(path: string): void;
    toast(message: string, kind?: "info" | "success" | "warning" | "error"): void;
    usePackageState<T = unknown>(scope?: "global" | "channel"): TockPackageStateHandle<T>;
    usePackageSettings<T extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(): T;
    callServer<R = unknown>(action: string, args?: Readonly<Record<string, unknown>>, opts?: { readonly channelId?: string | null }): Promise<R>;
    onServerEvent<E = unknown>(eventName: string, handler: (payload: E) => void): () => void;
    registerShortcut?(shortcut: TockShortcutSpec): () => void;
    setIconOverrides?(overrides: Readonly<Record<string, TockIconOverride>>): void;
  }
  export function useTockSdk(): TockClientSdk;
}
`
