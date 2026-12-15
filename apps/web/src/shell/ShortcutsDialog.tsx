import { Cancel01Icon, KeyboardIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { Dialog } from "@base-ui/react/dialog"
import { useWorkspaceStore } from "~/state/workspace-store"

const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
const MOD = isMac ? "⌘" : "Ctrl"

const SHORTCUT_GROUPS: readonly {
  readonly heading: string
  readonly items: readonly { readonly keys: readonly string[]; readonly label: string }[]
}[] = [
  {
    heading: "Navigation & Workspace",
    items: [
      { keys: [MOD, "K"], label: "Open command palette" },
      { keys: [MOD, "B"], label: "Toggle chats sidebar" },
      { keys: [MOD, "N"], label: "Start a new chat" },
      { keys: [MOD, "/"], label: "Show keyboard shortcuts" },
      { keys: [MOD, "."], label: "Toggle right panel" },
      { keys: [MOD, "Shift", "E"], label: "Open files explorer" },
      { keys: [MOD, "W"], label: "Close active right panel tab" },
      { keys: ["Alt", "←"], label: "Switch to previous right panel tab" },
      { keys: ["Alt", "→"], label: "Switch to next right panel tab" },
      { keys: ["Space"], label: "Toggle peek (while peeking)" },
    ],
  },
  {
    heading: "Dialogs",
    items: [
      { keys: [MOD, ","], label: "Open settings" },
      { keys: ["Esc"], label: "Close active dialog, menu, or mobile sidebar" },
    ],
  },
]

export function ShortcutsDialog() {
  const open = useWorkspaceStore((s) => s.shortcutsOpen)
  const setOpen = useWorkspaceStore((s) => s.setShortcutsOpen)

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="dialog-backdrop fixed inset-0 z-50 transition-opacity duration-fast" />
        <Dialog.Popup className="glass-dialog fixed top-1/2 left-1/2 z-50 w-[min(440px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 p-5 text-primary outline-none">
          <div className="flex items-center justify-between gap-2 pb-3">
            <div className="flex items-center gap-2">
              <AppIcon icon={KeyboardIcon} className="size-4 text-secondary" />
              <Dialog.Title className="text-heading font-semibold text-primary">
                Keyboard shortcuts
              </Dialog.Title>
            </div>
            <Dialog.Close
              aria-label="Close shortcuts dialog"
              className="flex size-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-fill-ghost-hover hover:text-primary"
            >
              <AppIcon icon={Cancel01Icon} className="size-4" />
            </Dialog.Close>
          </div>

          <Dialog.Description className="sr-only">
            Reference of global keyboard shortcuts available in Kiko.
          </Dialog.Description>

          <div className="flex flex-col gap-4">
            {SHORTCUT_GROUPS.map((group) => (
              <div key={group.heading} className="flex flex-col gap-1.5">
                <div className="text-2xs font-medium uppercase text-muted">
                  {group.heading}
                </div>
                <div className="flex flex-col divide-y divide-hairline overflow-hidden rounded-xl bg-surface-1">
                  {group.items.map((item) => (
                    <div
                      key={item.label}
                      className="flex items-center justify-between gap-3 px-3 py-2"
                    >
                      <span className="text-footnote text-secondary">{item.label}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        {item.keys.map((key) => (
                          <kbd
                            key={key}
                            className="inline-flex min-w-6 items-center justify-center rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-2xs font-medium text-primary"
                          >
                            {key}
                          </kbd>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
