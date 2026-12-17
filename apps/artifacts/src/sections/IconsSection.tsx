import { useMemo, useState, type ReactElement } from "react";
import { Badge, Button, Grid, Inline, Stack, Surface, TextInput, style } from "@tempoxyz/ds";
import * as Icons from "@tempoxyz/ds/icons";
import { Search } from "@tempoxyz/ds/icons";
import { CodeBlock, SectionIntro } from "../components/DemoBlock";

const iconTile = style({
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: "8",
  padding: "12",
  borderRadius: "xs",
  cursor: "pointer",
});

const iconNameStyle = style({
  typography: "mono.m1",
  color: "content.secondary",
});

type IconFn = (props: { "aria-hidden"?: boolean }) => ReactElement;

const ALL_ICONS: readonly (readonly [string, IconFn])[] = (
  Object.entries(Icons) as [string, unknown][]
)
  .filter((entry): entry is [string, IconFn] => typeof entry[1] === "function")
  .sort((a, b) => a[0].localeCompare(b[0]));

export const ICON_COUNT = ALL_ICONS.length;

export function IconsSection() {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string>("Search");
  const [copied, setCopied] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ALL_ICONS;
    return ALL_ICONS.filter(([name]) => name.toLowerCase().includes(q));
  }, [query]);

  const importSnippet = `import { ${selected} } from "@tempoxyz/ds/icons";`;

  return (
    <Stack gap="24">
      <SectionIntro
        title="Icons"
        badge={`${ALL_ICONS.length} icons · @tempoxyz/ds/icons`}
        description="Every 1em SVG icon available in the Slate runtime. Click any icon to preview its import statement and copy it."
      />

      <Stack gap="12">
        <Inline align="center" justify="between" gap="12" wrap>
          <div style={{ flex: "1 1 280px", maxWidth: 420 }}>
            <TextInput.Group>
              <TextInput.Prefix>
                <Search />
              </TextInput.Prefix>
              <TextInput.Control
                aria-label="Filter icons"
                placeholder={`Filter ${ALL_ICONS.length} icons...`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query ? <TextInput.Clear onClick={() => setQuery("")} /> : null}
            </TextInput.Group>
          </div>
          <Inline gap="8" align="center">
            <Badge size="small" variant="outlined">
              {filtered.length} shown
            </Badge>
            {copied ? <Badge size="small">Copied {copied}</Badge> : null}
          </Inline>
        </Inline>

        <CodeBlock code={importSnippet} />
      </Stack>

      <Grid fit="small" gap="8">
        {filtered.map(([name, Icon]) => (
          <Surface key={name} size="small">
            <Button
              variant={selected === name ? "secondary" : "tertiary"}
              style={{ width: "100%", height: "auto" }}
              onClick={() => {
                setSelected(name);
                void navigator.clipboard?.writeText(`import { ${name} } from "@tempoxyz/ds/icons";`);
                setCopied(name);
              }}
            >
              <div {...iconTile()}>
                <Icon aria-hidden />
                <span {...iconNameStyle()}>{name}</span>
              </div>
            </Button>
          </Surface>
        ))}
      </Grid>
    </Stack>
  );
}
