import type { ReactNode } from "react";
import { Badge, Code, Inline, Separator, Snippet, Stack, Surface, style } from "@tempoxyz/ds";

const headingStyle = style({ typography: "heading.h2", color: "content.primary", margin: "0" });
const subStyle = style({ typography: "body.b1", color: "content.secondary", margin: "0" });
const descStyle = style({ typography: "body.b2", color: "content.secondary", margin: "0" });

export function SectionIntro({
  title,
  badge,
  description,
}: {
  readonly title: string;
  readonly badge?: string;
  readonly description: string;
}) {
  return (
    <Stack gap="12">
      <Inline align="center" gap="12" wrap>
        <h2 {...headingStyle()}>{title}</h2>
        {badge ? (
          <Badge size="small" variant="outlined">
            {badge}
          </Badge>
        ) : null}
      </Inline>
      <p {...subStyle()}>{description}</p>
      <Separator />
    </Stack>
  );
}

export function DemoCard({
  title,
  tag,
  description,
  snippet,
  children,
}: {
  readonly title: string;
  readonly tag?: string;
  readonly description?: string;
  readonly snippet?: string;
  readonly children: ReactNode;
}) {
  return (
    <Surface size="medium">
      <Stack gap="16">
        <Stack gap="4">
          <Inline align="center" justify="between" gap="8" wrap>
            <Surface.Title>{title}</Surface.Title>
            {tag ? <Code>{tag}</Code> : null}
          </Inline>
          {description ? <p {...descStyle()}>{description}</p> : null}
        </Stack>
        <div>{children}</div>
        {snippet ? <Snippet>{snippet}</Snippet> : null}
      </Stack>
    </Surface>
  );
}
