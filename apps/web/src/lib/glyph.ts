import { isChannelIcon, MAIN_THREAD_ID, type ChannelIcon, type ChannelTone, type ThreadMeta } from "@kiko/protocol"
import {
  Airplane01Icon,
  BarChartHorizontalIcon,
  BookOpen01Icon,
  Brain01Icon,
  BrushCleaningIcon,
  BubbleChatIcon,
  Bug01Icon,
  BulbIcon,
  Calendar01Icon,
  CalendarCheckIn01Icon,
  ChartUpIcon,
  CheckListIcon,
  CheckmarkCircle01Icon,
  Clock01Icon,
  CloudAngledRainIcon,
  CodeSquareIcon,
  ComputerTerminal01Icon,
  Delete02Icon,
  DollarCircleIcon,
  FavouriteIcon,
  File01Icon,
  FlashIcon,
  FlaskConicalIcon,
  GitPullRequestIcon,
  Globe02Icon,
  HashtagIcon,
  HelpCircleIcon,
  Image01Icon,
  Layers01Icon,
  Luggage01Icon,
  Mail01Icon,
  Megaphone01Icon,
  MapsIcon,
  NoteEditIcon,
  PaintBoardIcon,
  PenTool01Icon,
  PlayCircleIcon,
  RefreshIcon,
  Rocket01Icon,
  Search01Icon,
  ShoppingCart01Icon,
  SparklesIcon,
  SquareLock01Icon,
  StarIcon,
  UserMultipleIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons"
import type { IconSvgElement } from "@hugeicons/react"
import { createElement, type ComponentType, type SVGProps } from "react"

export const DUET_COLOR = {
  sky: "cornflower",
  rose: "rose",
  sage: "cactus",
  lilac: "heather",
  sand: "jade",
  ochre: "ochre",
  teal: "mineral",
  slate: "plum",
  plum: "clover",
} as const satisfies Record<ChannelTone, string>
export type DuetColor = (typeof DUET_COLOR)[ChannelTone] | "clay"

const INK: Record<DuetColor, string> = {
  rose: "text-channel-rose-ink",
  clover: "text-channel-clover-ink",
  jade: "text-channel-jade-ink",
  clay: "text-channel-clay-ink",
  ochre: "text-channel-ochre-ink",
  cactus: "text-channel-cactus-ink",
  mineral: "text-channel-mineral-ink",
  plum: "text-channel-plum-ink",
  cornflower: "text-channel-cornflower-ink",
  heather: "text-channel-heather-ink",
}

const CHANNEL_TONE_CLASSES: Readonly<Record<ChannelTone | "clay", string>> = {
  clay: INK.clay,
  sky: INK.cornflower,
  rose: INK.rose,
  sage: INK.cactus,
  lilac: INK.heather,
  sand: INK.jade,
  ochre: INK.ochre,
  teal: INK.mineral,
  slate: INK.plum,
  plum: INK.clover,
}

/** The two-tone palette each channel tone renders in: an ink stroke and a wash fill at 30% (the Duet tints). */
type GlyphTint = "clay" | "cornflower" | "rose" | "matcha" | "heather" | "terracotta" | "amber" | "lagoon" | "slate" | "plum"

const GLYPH_TINTS: Readonly<Record<GlyphTint, { readonly ink: string; readonly wash: string }>> = {
  clay: { ink: "#F19264", wash: "#F18A59" },
  cornflower: { ink: "#7FB8F4", wash: "#6AABF1" },
  rose: { ink: "#F08CB5", wash: "#EE7FAC" },
  matcha: { ink: "#A3CF7A", wash: "#88BD59" },
  heather: { ink: "#B6A9F4", wash: "#A89AF0" },
  terracotta: { ink: "#F07F52", wash: "#E36436" },
  amber: { ink: "#F6C453", wash: "#EDAE24" },
  lagoon: { ink: "#52CBE0", wash: "#2CB6CF" },
  slate: { ink: "#A8B6C8", wash: "#8C9DB5" },
  plum: { ink: "#D598EA", wash: "#C278DB" },
}
const WASH_OPACITY = 0.3

const CHANNEL_GLYPH_TINT: Readonly<Record<ChannelTone | "clay", GlyphTint>> = {
  clay: "clay",
  sky: "cornflower",
  rose: "rose",
  sage: "matcha",
  lilac: "heather",
  sand: "terracotta",
  ochre: "amber",
  teal: "lagoon",
  slate: "slate",
  plum: "plum",
}

export const CHANNEL_PIN_TINT_VAR: Readonly<Record<ChannelTone | "clay", string>> = {
  clay: "var(--yk-tint-clay)",
  sky: "var(--yk-tint-cornflower)",
  rose: "var(--yk-tint-rose)",
  sage: "var(--yk-tint-matcha)",
  lilac: "var(--yk-tint-heather)",
  sand: "var(--yk-tint-terracotta)",
  ochre: "var(--yk-tint-amber)",
  teal: "var(--yk-tint-lagoon)",
  slate: "var(--yk-tint-cornflower)",
  plum: "var(--yk-tint-rose)",
}

export const inkOf = (color: DuetColor) => INK[color]

/** Each channel icon's Hugeicons glyph. */
const CHANNEL_GLYPHS: Readonly<Record<ChannelIcon, IconSvgElement>> = {
  megaphone: Megaphone01Icon,
  brain: Brain01Icon,
  code: CodeSquareIcon,
  "calendar-check": CalendarCheckIn01Icon,
  "chart-line-up": ChartUpIcon,
  hash: HashtagIcon,
  globe: Globe02Icon,
  broom: BrushCleaningIcon,
  "currency-dollar": DollarCircleIcon,
  "airplane-tilt": Airplane01Icon,
  palette: PaintBoardIcon,
  sparkle: SparklesIcon,
  "git-pull-request": GitPullRequestIcon,
  flask: FlaskConicalIcon,
  "note-pencil": NoteEditIcon,
  "cloud-rain": CloudAngledRainIcon,
  "calendar-blank": Calendar01Icon,
  "magnifying-glass": Search01Icon,
  bug: Bug01Icon,
  "rocket-launch": Rocket01Icon,
  lightbulb: BulbIcon,
  "chat-circle": BubbleChatIcon,
  "list-checks": CheckListIcon,
  "file-text": File01Icon,
  image: Image01Icon,
  "pencil-simple": PenTool01Icon,
  "check-circle": CheckmarkCircle01Icon,
  lightning: FlashIcon,
  "arrow-clockwise": RefreshIcon,
  play: PlayCircleIcon,
  "map-trifold": MapsIcon,
  "suitcase-rolling": Luggage01Icon,
  "chart-bar": BarChartHorizontalIcon,
  "envelope-simple": Mail01Icon,
  "lock-simple": SquareLock01Icon,
  trash: Delete02Icon,
  wrench: Wrench01Icon,
  question: HelpCircleIcon,
  "book-open": BookOpen01Icon,
  "terminal-window": ComputerTerminal01Icon,
  "shopping-cart": ShoppingCart01Icon,
  heart: FavouriteIcon,
  star: StarIcon,
  clock: Clock01Icon,
  users: UserMultipleIcon,
}

export type ChannelIconComponent = ComponentType<
  Omit<SVGProps<SVGSVGElement>, "ref" | "strokeWidth"> & {
    readonly size?: number | string
    readonly strokeWidth?: number
  }
>

/** A closed shape takes the wash: a path that ends in Z, or a circle, rect, ellipse or polygon. */
const isClosed = ([tag, attrs]: IconSvgElement[number]): boolean =>
  tag === "circle" || tag === "rect" || tag === "ellipse" || tag === "polygon" || (tag === "path" && /z\s*$/i.test(String(attrs.d ?? "")))

const componentCache = new Map<string, ChannelIconComponent>()

/**
 * A Hugeicons glyph drawn two-tone like the Duet channel icons it replaces: a 30% wash fill under its closed shapes and
 * the stroke in the tint's ink. An explicit `color` paints both layers.
 */
function glyphComponent(glyph: IconSvgElement, tint?: GlyphTint): ChannelIconComponent {
  const key = `${CHANNEL_GLYPH_KEYS.get(glyph) ?? "x"}:${tint ?? "currentColor"}`
  const cached = componentCache.get(key)
  if (cached) return cached
  const Comp: ChannelIconComponent = ({ size = 18, strokeWidth = 1.5, color, ...rest }) => {
    const ink = color ?? (tint ? GLYPH_TINTS[tint].ink : "currentColor")
    const wash = color ?? (tint ? GLYPH_TINTS[tint].wash : "currentColor")
    const layer = (fill: boolean) =>
      glyph.map(([tag, { key: shapeKey, stroke: _stroke, strokeWidth: _width, ...attrs }], index) =>
        fill
          ? isClosed(glyph[index]!)
            ? createElement(tag, { ...attrs, key: shapeKey ?? index, fill: wash, stroke: "none" })
            : null
          : createElement(tag, { ...attrs, key: shapeKey ?? index, fill: "none", stroke: ink, strokeWidth }),
      )
    return createElement(
      "svg",
      { xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 24 24", width: size, height: size, fill: "none", "aria-hidden": true, ...rest },
      createElement("g", { key: "wash", opacity: WASH_OPACITY }, layer(true)),
      createElement("g", { key: "ink" }, layer(false)),
    )
  }
  Comp.displayName = `ChannelGlyph(${key})`
  componentCache.set(key, Comp)
  return Comp
}

const CHANNEL_GLYPH_KEYS = new Map<IconSvgElement, string>(Object.entries(CHANNEL_GLYPHS).map(([name, glyph]) => [glyph, name]))
CHANNEL_GLYPH_KEYS.set(Layers01Icon, "main")

const FALLBACK_GLYPHS: readonly { readonly icon: ChannelIcon; readonly tone: ChannelTone }[] = [
  { icon: "code", tone: "sky" },
  { icon: "calendar-check", tone: "rose" },
  { icon: "chart-line-up", tone: "sage" },
  { icon: "hash", tone: "lilac" },
  { icon: "globe", tone: "sand" },
  { icon: "broom", tone: "ochre" },
  { icon: "currency-dollar", tone: "teal" },
  { icon: "airplane-tilt", tone: "slate" },
  { icon: "palette", tone: "plum" },
]

export interface ChannelGlyph {
  readonly icon: ChannelIcon
  readonly pinTintVar: string
  readonly Icon: ChannelIconComponent
  readonly tone: ChannelTone | "clay"
  readonly hue: string
}

function buildGlyph(icon: ChannelIcon, tone: ChannelTone | null): ChannelGlyph {
  const resolvedTone: ChannelTone | "clay" = tone ?? "clay"
  return {
    icon,
    pinTintVar: CHANNEL_PIN_TINT_VAR[resolvedTone],
    Icon: glyphComponent(CHANNEL_GLYPHS[icon], CHANNEL_GLYPH_TINT[resolvedTone]),
    tone: resolvedTone,
    hue: CHANNEL_TONE_CLASSES[resolvedTone],
  }
}

function glyphFor(id: string): ChannelGlyph {
  const idx = [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % FALLBACK_GLYPHS.length
  const picked = FALLBACK_GLYPHS[idx]!
  return buildGlyph(picked.icon, picked.tone)
}

export function glyphOf(session: {
  readonly id: string
  readonly meta?: Pick<ThreadMeta, "icon" | "tone"> | null
}): ChannelGlyph {
  if (session.id === MAIN_THREAD_ID) {
    return {
      icon: "hash",
      pinTintVar: "var(--yk-tint-rose)",
      Icon: glyphComponent(Layers01Icon, "rose"),
      tone: "clay",
      hue: INK.clay,
    }
  }
  if (session.meta?.icon && isChannelIcon(session.meta.icon)) {
    return buildGlyph(session.meta.icon, session.meta.tone ?? null)
  }
  return glyphFor(session.id)
}

export function channelIconComponent(
  icon: ChannelIcon | string | null | undefined,
  id?: string,
): ChannelIconComponent {
  if (id === MAIN_THREAD_ID) return glyphComponent(Layers01Icon, "rose")
  if (icon && isChannelIcon(icon)) return glyphComponent(CHANNEL_GLYPHS[icon])
  return id ? glyphFor(id).Icon : glyphComponent(HashtagIcon)
}

export function channelToneName(
  tone: ChannelTone | null | undefined,
  id?: string,
): ChannelTone | "clay" {
  if (id === MAIN_THREAD_ID) return "clay"
  if (tone) return tone
  return id ? glyphFor(id).tone : "clay"
}
