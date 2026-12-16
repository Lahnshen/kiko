export type StyleDeclaration = Readonly<Record<string, unknown>>;

export interface StyleProps {
  readonly className?: string;
  readonly style?: Record<string, string | number>;
}

export type StyleInput = {
  readonly className?: string;
  readonly style?: StyleDeclaration;
  readonly [key: string]: unknown;
};

export type StyleFunction = (input?: StyleInput) => StyleProps;

const VAR_PREFIX = "--z-tds_2f_web-";
const CUSTOM_SUFFIX = /\s*!custom\s*$/;

const COLOR_PROPERTIES = new Set([
  "accentColor",
  "backgroundColor",
  "borderBlockColor",
  "borderBlockEndColor",
  "borderBlockStartColor",
  "borderBottomColor",
  "borderColor",
  "borderInlineColor",
  "borderInlineEndColor",
  "borderInlineStartColor",
  "borderLeftColor",
  "borderRightColor",
  "borderTopColor",
  "caretColor",
  "color",
  "columnRuleColor",
  "fill",
  "floodColor",
  "lightingColor",
  "outlineColor",
  "stopColor",
  "stroke",
  "textDecorationColor",
  "WebkitTapHighlightColor",
  "WebkitTextFillColor",
]);

const SPACING_PROPERTIES = new Set([
  "backgroundPositionX",
  "backgroundPositionY",
  "borderSpacing",
  "bottom",
  "columnGap",
  "columnWidth",
  "flexBasis",
  "gap",
  "gridColumnGap",
  "gridGap",
  "gridRowGap",
  "height",
  "inset",
  "insetBlock",
  "insetBlockEnd",
  "insetBlockStart",
  "insetInline",
  "insetInlineEnd",
  "insetInlineStart",
  "left",
  "margin",
  "marginBlock",
  "marginBlockEnd",
  "marginBlockStart",
  "marginBottom",
  "marginInline",
  "marginInlineEnd",
  "marginInlineStart",
  "marginLeft",
  "marginRight",
  "marginTop",
  "maxHeight",
  "maxWidth",
  "minHeight",
  "minWidth",
  "padding",
  "paddingBlock",
  "paddingBlockEnd",
  "paddingBlockStart",
  "paddingBottom",
  "paddingInline",
  "paddingInlineEnd",
  "paddingInlineStart",
  "paddingLeft",
  "paddingRight",
  "paddingTop",
  "right",
  "rowGap",
  "scrollMargin",
  "scrollMarginBottom",
  "scrollMarginLeft",
  "scrollMarginRight",
  "scrollMarginTop",
  "scrollPadding",
  "scrollPaddingBottom",
  "scrollPaddingLeft",
  "scrollPaddingRight",
  "scrollPaddingTop",
  "textIndent",
  "top",
  "translate",
  "width",
]);

const RADIUS_PROPERTIES = new Set([
  "borderBottomLeftRadius",
  "borderBottomRightRadius",
  "borderEndEndRadius",
  "borderEndStartRadius",
  "borderRadius",
  "borderStartEndRadius",
  "borderStartStartRadius",
  "borderTopLeftRadius",
  "borderTopRightRadius",
]);

const BORDER_WIDTH_PROPERTIES = new Set([
  "borderBlockEndWidth",
  "borderBlockStartWidth",
  "borderBlockWidth",
  "borderBottomWidth",
  "borderInlineEndWidth",
  "borderInlineStartWidth",
  "borderInlineWidth",
  "borderLeftWidth",
  "borderRightWidth",
  "borderTopWidth",
  "borderWidth",
]);

const TOKEN_KEY_PATTERNS: ReadonlyMap<string, RegExp> = new Map([
  ["aspect", /^video$/],
  ["borderWidth", /^(?:none|thin|regular|thick)$/],
  ["ease", /^(?:in|in-out|out|overshoot|snappy|spring)$/],
  ["fontFamily", /^(?:body|display|heading|mono)$/],
  ["fontSize", /^(?:12|14|16|18|20|24|30|36|48|60|72|96|128)$/],
  ["opacity", /^(?:disabled|hover)$/],
  ["outlineOffset", /^(?:-2|0|2)$/],
  ["outlineWidth", /^(?:1|2)$/],
  ["radius", /^(?:3xs|2xs|xs|sm|md|lg|xl|2xl|full|none)$/],
  ["scale", /^(?:enter|press)$/],
  ["shadow", /^(?:small|regular|large)$/],
  ["spacing", /^(?:-?\d+(?:-\d+)?|none|page\.(?:gutter|margin)|section\.(?:xs|sm|md|lg|xl|none))$/],
  ["textShadow", /^(?:0|1|2|4|8)$/],
  ["transitionDuration", /^(?:0|100|120|140|150|160|180|200|220|240|280|320)$/],
  ["zIndex", /^(?:modal|overlay|popover|toast)$/],
]);

const TYPOGRAPHY_KEY = /^(?:body|display|heading|label|mono|utility|value)\.[A-Za-z0-9]+$/;
const SAFE_TOKEN_KEY = /^[A-Za-z0-9_.-]+$/;

function encodeSegment(segment: string): string {
  let encoded = "";
  for (const char of segment) {
    if (/^[A-Za-z0-9_]$/.test(char)) {
      encoded += char;
    } else {
      encoded += `_${char.codePointAt(0)!.toString(16)}_`;
    }
  }
  return encoded;
}

export function tokenVariable(path: string): string {
  return VAR_PREFIX + path.split(".").map(encodeSegment).join("-");
}

function categoryFor(property: string): string | undefined {
  if (COLOR_PROPERTIES.has(property)) return "color";
  if (SPACING_PROPERTIES.has(property)) return "spacing";
  if (RADIUS_PROPERTIES.has(property)) return "radius";
  if (BORDER_WIDTH_PROPERTIES.has(property)) return "borderWidth";
  switch (property) {
    case "aspectRatio":
      return "aspect";
    case "boxShadow":
      return "shadow";
    case "fontFamily":
      return "fontFamily";
    case "fontSize":
      return "fontSize";
    case "opacity":
      return "opacity";
    case "outlineOffset":
      return "outlineOffset";
    case "outlineWidth":
      return "outlineWidth";
    case "scale":
      return "scale";
    case "textShadow":
      return "textShadow";
    case "transitionDuration":
      return "transitionDuration";
    case "transitionTimingFunction":
      return "ease";
    case "zIndex":
      return "zIndex";
    default:
      return undefined;
  }
}

function tokenReference(category: string, key: string): string {
  return `var(${tokenVariable(`${category}.${key}`)})`;
}

const COLOR_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  "surface.primary": "background.primary",
  "surface.secondary": "background.secondary",
  "surface.elevated": "background.elevated",
  "surface.sidebar": "background.sidebar",
  "surface.menu": "background.menu",
  "border.primary": "line.primary",
  "border.secondary": "line.secondary",
  "border.tertiary": "line.tertiary",
  "border.card": "line.card",
};

const RADIUS_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  s: "sm",
  m: "md",
  l: "lg",
  max: "full",
};

function resolveValue(property: string, raw: string): string {
  const trimmed = raw.trim();
  if (CUSTOM_SUFFIX.test(trimmed)) return trimmed.replace(CUSTOM_SUFFIX, "");
  const category = categoryFor(property);
  if (!category) return raw;
  if (trimmed.length === 0 || /[()\s,#%/'"]/.test(trimmed)) return trimmed;
  let key = trimmed;
  if (key.startsWith(`${category}.`)) key = key.slice(category.length + 1);
  if (!SAFE_TOKEN_KEY.test(key)) return trimmed;
  if (category === "color") {
    if (!key.includes(".")) return trimmed;
    const mapped = COLOR_TOKEN_ALIASES[key] ?? key;
    return tokenReference(category, mapped);
  }
  if (category === "radius") {
    key = RADIUS_TOKEN_ALIASES[key] ?? key;
  }
  const pattern = TOKEN_KEY_PATTERNS.get(category);
  if (!pattern || !pattern.test(key)) return trimmed;
  return tokenReference(category, key);
}

function resolveTypography(raw: string): Record<string, string> {
  const trimmed = raw.trim().replace(CUSTOM_SUFFIX, "");
  const key = trimmed.startsWith("typography.") ? trimmed.slice("typography.".length) : trimmed;
  if (!TYPOGRAPHY_KEY.test(key)) return {};
  const base = `typography.${key}`;
  return {
    fontFamily: `var(${tokenVariable(`${base}.fontFamily`)})`,
    fontSize: `var(${tokenVariable(`${base}.fontSize`)})`,
    fontWeight: `var(${tokenVariable(`${base}.fontWeight`)})`,
    letterSpacing: `var(${tokenVariable(`${base}.letterSpacing`)})`,
    lineHeight: `var(${tokenVariable(`${base}.lineHeight`)})`,
  };
}

export function resolveStyles(
  declaration: StyleDeclaration | undefined,
): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  if (!declaration || typeof declaration !== "object") return result;
  for (const [property, raw] of Object.entries(declaration)) {
    if (property === "selectors" || property === "vars" || property === "targets") continue;
    if (typeof raw === "number") {
      result[property] = raw;
      continue;
    }
    if (typeof raw !== "string") continue;
    if (property === "typography") {
      Object.assign(result, resolveTypography(raw));
      continue;
    }
    result[property] = resolveValue(property, raw);
  }
  return result;
}

export function style(definition: StyleDeclaration = {}): StyleFunction {
  const base = resolveStyles(definition);
  return (input: StyleInput = {}): StyleProps => {
    const overrides =
      input && typeof input.style === "object" && input.style !== null
        ? resolveStyles(input.style)
        : {};
    const merged = { ...base, ...overrides };
    const props: { className?: string; style?: Record<string, string | number> } = {};
    if (Object.keys(merged).length > 0) props.style = merged;
    if (typeof input?.className === "string" && input.className.length > 0)
      props.className = input.className;
    return props;
  };
}
