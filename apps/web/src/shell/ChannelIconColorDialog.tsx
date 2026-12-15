import { CHANNEL_ICONS, type ChannelIcon, type ChannelTone } from "@kiko/protocol"
import { useState } from "react"
import { Button, buttonClass } from "~/components/ui/button"
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import {
  CHANNEL_PIN_TINT_VAR,
  DUET_COLOR,
  channelIconComponent,
  glyphOf,
  inkOf,
  type DuetColor,
} from "~/lib/glyph"
import { cn } from "~/lib/utils"
import { pushAppToast, updateThread, type Session } from "~/state/app-store"

/**
 * Duet's ten channel colours in the picker's order, each with the Kiko tone it is saved as.
 * Clay is the absence of a tone, as in the pre-Duet `icon-picker.tsx` this ports.
 */
const COLORS: readonly {
  readonly color: DuetColor
  readonly label: string
  readonly swatch: string
}[] = [
  { color: "rose", label: "Rose", swatch: "bg-channel-rose" },
  { color: "clover", label: "Clover", swatch: "bg-channel-clover" },
  { color: "jade", label: "Jade", swatch: "bg-channel-jade" },
  { color: "clay", label: "Clay", swatch: "bg-channel-clay" },
  { color: "ochre", label: "Ochre", swatch: "bg-channel-ochre" },
  { color: "cactus", label: "Cactus", swatch: "bg-channel-cactus" },
  { color: "mineral", label: "Mineral", swatch: "bg-channel-mineral" },
  { color: "plum", label: "Plum", swatch: "bg-channel-plum" },
  { color: "cornflower", label: "Cornflower", swatch: "bg-channel-cornflower" },
  { color: "heather", label: "Heather", swatch: "bg-channel-heather" },
]

const toneOf = (color: DuetColor): ChannelTone | null =>
  (Object.entries(DUET_COLOR).find(([, value]) => value === color)?.[0] as
    | ChannelTone
    | undefined) ?? null

const colorOf = (tone: ChannelTone | null | undefined): DuetColor =>
  tone ? DUET_COLOR[tone] : "clay"

const labelOf = (name: string) =>
  name.replace(/-/g, " ").replace(/^./, (character) => character.toLocaleUpperCase())

export interface ChannelIconColorDialogProps {
  readonly session: Session
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

/**
 * Change channel icon and colour: the pre-Duet `icon-picker.tsx` dialog on the React Base UI
 * Dialog. A 64px preview of the glyph in its tint, the full channel-icon grid (eight to a row),
 * Duet's ten colours as a 5x2 swatch grid, then Cancel and Save. Save writes `{ icon, tone }`
 * through `updateThread`; the row glyph and your bubble in that channel take the colour at once.
 */
export function ChannelIconColorDialog({ open, ...form }: ChannelIconColorDialogProps) {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-w-120" showCloseButton={false}>
        <ChannelIconColorDialogForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** The dialog's contents mount each time it opens, so every field starts fresh. */
function ChannelIconColorDialogForm({
  session,
  onOpenChange,
}: Omit<ChannelIconColorDialogProps, "open">) {
  const initialGlyph = glyphOf(session)
  const [icon, setIcon] = useState<ChannelIcon>(initialGlyph.icon)
  const [color, setColor] = useState<DuetColor>(
    colorOf(initialGlyph.tone === "clay" ? null : initialGlyph.tone),
  )
  const [saving, setSaving] = useState(false)

  const PreviewIcon = channelIconComponent(icon)
  const tone = toneOf(color)
  const previewTint = CHANNEL_PIN_TINT_VAR[tone ?? "clay"]

  const save = () => {
    if (saving) return
    setSaving(true)
    void updateThread(session.id, { icon, tone })
      .then(() => {
        setSaving(false)
        onOpenChange(false)
      })
      .catch((err) => {
        setSaving(false)
        pushAppToast({
          type: "error",
          title: "Couldn’t update the channel icon",
          description: err instanceof Error ? err.message : String(err),
        })
      })
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Change channel icon</DialogTitle>
        <DialogDescription>
          Pick an icon and a colour for this channel. It shows in the sidebar and tints your
          messages here.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel scrollFade={false} className="flex flex-col items-center gap-5 pt-1">
        <span
          aria-hidden="true"
          className={cn("grid size-16 flex-none place-items-center rounded-full", inkOf(color))}
          style={{
            backgroundColor: `color-mix(in srgb, ${previewTint} 18%, var(--cds-surface-0))`,
          }}
        >
          <PreviewIcon size={40} color="currentColor" className="size-10" />
        </span>

        <div className="flex w-full flex-col items-center gap-1.5">
          <span className="text-body leading-none font-control text-primary">Icon</span>
          <div
            role="radiogroup"
            aria-label="Channel icon"
            className="grid w-full max-w-[23rem] grid-cols-8 gap-1"
          >
            {CHANNEL_ICONS.map((name) => {
              const Icon = channelIconComponent(name)
              return (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={icon === name}
                  aria-label={labelOf(name)}
                  onClick={() => setIcon(name)}
                  className={cn(
                    "flex h-10 min-w-0 cursor-pointer items-center justify-center rounded-lg outline-none transition-colors duration-fast hover:bg-fill-ghost-hover focus-visible:shadow-focus aria-checked:bg-fill-ghost-selected aria-checked:ring-2 aria-checked:ring-stronger aria-checked:ring-inset",
                    inkOf(color),
                  )}
                >
                  <Icon size={22} color="currentColor" className="size-[22px]" />
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-col items-center gap-1.5">
          <span className="text-body leading-none font-control text-primary">Colour</span>
          <div role="radiogroup" aria-label="Channel colour" className="grid grid-cols-5 gap-2">
            {COLORS.map((each) => (
              <button
                key={each.color}
                type="button"
                role="radio"
                aria-checked={color === each.color}
                aria-label={each.label}
                onClick={() => setColor(each.color)}
                className="group/sw flex size-10 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:shadow-focus"
              >
                <span className="flex size-9 items-center justify-center rounded-full border-2 border-transparent transition-colors duration-fast group-aria-checked/sw:border-stronger">
                  <span className={cn("size-7 rounded-full", each.swatch)} />
                </span>
              </button>
            ))}
          </div>
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose className={buttonClass("secondary", "sm")}>Cancel</DialogClose>
        <Button size="sm" variant="primary" onClick={save} disabled={saving}>
          Save
        </Button>
      </DialogFooter>
    </>
  )
}
