import type { ReactNode } from "react";
import {
  Badge,
  Code,
  CopyButton,
  Inline,
  Separator,
  Stack,
  Surface,
  style,
} from "@tempoxyz/ds";

const subStyle = style({ typography: "body.b1", color: "content.secondary", margin: "0" });
const descStyle = style({ typography: "body.b2", color: "content.secondary", margin: "0" });
const codeBox = style({
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "space-between",
  gap: "12",
  padding: "12",
  borderRadius: "xs",
  backgroundColor: "container.subtle",
});
const preStyle = style({
  margin: "0",
  typography: "mono.m1",
  color: "content.primary",
});

export function CodeBlock({ code }: { readonly code: string }) {
  return (
    <div {...codeBox()}>
      <pre
        {...preStyle()}
        style={{
          ...preStyle().style,
          overflowX: "auto",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          flex: 1,
          minWidth: 0,
        }}
      >
        <code>{code}</code>
      </pre>
      <CopyButton aria-label="Copy code" value={code} />
    </div>
  );
}

export function SectionIntro({
  badge,
  description,
}: {
  readonly title?: string;
  readonly badge?: string;
  readonly description: string;
}) {
  return (
    <Stack gap="12">
      <Inline align="center" justify="between" gap="12" wrap>
        <p {...subStyle()}>{description}</p>
        {badge ? (
          <Badge size="small" variant="outlined">
            {badge}
          </Badge>
        ) : null}
      </Inline>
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
        {snippet ? <CodeBlock code={snippet} /> : null}
      </Stack>
    </Surface>
  );
}
