import { useState } from "react";
import {
  Accordion,
  Badge,
  Breadcrumbs,
  Button,
  Container,
  Frame,
  Grid,
  Inline,
  Inset,
  ListGroup,
  Separator,
  Stack,
  Surface,
  Tabs,
  style,
} from "@tempoxyz/ds";
import { DemoCard, SectionIntro } from "../components/DemoBlock";

const box = style({
  padding: "12",
  borderRadius: "xs",
  backgroundColor: "container.subtle",
  color: "content.primary",
  typography: "body.b2",
});

export function LayoutSection() {
  const [frameOpen, setFrameOpen] = useState(true);

  return (
    <Stack gap="24">
      <SectionIntro
        title="Layout & Shells"
        badge="14 TDS Primitives"
        description="TDS ships responsive containers, multi-column grids, stacks, inline bars, application shells, tabs, accordions, and grouped lists out of the box — no custom page wrapper styles needed."
      />

      <DemoCard
        title="Container sizes"
        tag="<Container size='wide|medium|narrow|full' gutter>"
        description="Centers content automatically at TDS breakpoints (wide = 1280px, medium = 1024px, narrow = 768px, full = none) with responsive 24px -> 32px gutters."
        snippet={`<Container render={<main />} size="wide">...</Container>`}
      >
        <Stack gap="8">
          {(["narrow", "medium", "wide", "full"] as const).map((size) => (
            <Container key={size} size={size} gutter={false}>
              <div {...box()}>
                <Inline justify="between" align="center">
                  <strong>size=&quot;{size}&quot;</strong>
                  <Badge size="small" variant="outlined">
                    {size === "narrow"
                      ? "max 768px"
                      : size === "medium"
                        ? "max 1024px"
                        : size === "wide"
                          ? "max 1280px (default)"
                          : "max none"}
                  </Badge>
                </Inline>
              </div>
            </Container>
          ))}
        </Stack>
      </DemoCard>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Stack & Inline"
          tag="<Stack gap> / <Inline align justify wrap>"
          description="Flex column and row primitives driven directly by TDS spacing tokens (0, 4, 8, 12, 16, 24, 32, 48, 64)."
          snippet={`<Inline align="center" justify="between" gap="12" wrap>...</Inline>`}
        >
          <Stack gap="12">
            <Inline align="center" justify="between" gap="8" wrap>
              <div {...box()}>Start item</div>
              <div {...box()}>Center item</div>
              <div {...box()}>End item</div>
            </Inline>
            <Separator>or</Separator>
            <Inline align="center" gap="8" wrap>
              <Badge>gap=&quot;8&quot;</Badge>
              <Badge variant="outlined">wrap=true</Badge>
              <Badge variant="outlined">align=&quot;center&quot;</Badge>
            </Inline>
          </Stack>
        </DemoCard>

        <DemoCard
          title="Grid (auto-fit & fixed columns)"
          tag="<Grid fit='small|medium|large' gap>"
          description="Responsive CSS grid that collapses automatically on mobile without manual media queries."
          snippet={`<Grid fit="small" gap="12">...</Grid>`}
        >
          <Grid fit="small" gap="12">
            <div {...box()}>Track 1</div>
            <div {...box()}>Track 2</div>
            <div {...box()}>Track 3</div>
            <div {...box()}>Track 4</div>
          </Grid>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Surface sizes & Inset"
          tag="<Surface size='small|medium|large'> / <Inset>"
          description="Use Surface for discrete cards inside a layout grid — never to wrap the entire page."
          snippet={`<Surface size="small"><Surface.Title>Card</Surface.Title>...</Surface>`}
        >
          <Grid fit="small" gap="12">
            <Surface size="small">
              <Surface.Title>Small (12px)</Surface.Title>
              <Surface.Description>Compact metric or summary tile.</Surface.Description>
            </Surface>
            <Surface size="medium">
              <Surface.Title>Medium (16px)</Surface.Title>
              <Surface.Description>Standard section card.</Surface.Description>
            </Surface>
            <Surface size="large">
              <Inset space="0">
                <Surface.Title>Large (24px)</Surface.Title>
                <Surface.Description>Feature or detail panel.</Surface.Description>
              </Inset>
            </Surface>
          </Grid>
        </DemoCard>

        <DemoCard
          title="ListGroup & Breadcrumbs"
          tag="<ListGroup variant='boxed|plain'> / <Breadcrumbs>"
          description="Key-value rows, meters, and hierarchy breadcrumbs."
          snippet={`<ListGroup variant="boxed"><ListGroup.Row><ListGroup.Label>Key</ListGroup.Label>Value</ListGroup.Row></ListGroup>`}
        >
          <Stack gap="16">
            <Breadcrumbs>
              <Breadcrumbs.Item href="#overview">Artifacts</Breadcrumbs.Item>
              <Breadcrumbs.Item href="#layout">Layout</Breadcrumbs.Item>
              <Breadcrumbs.Item current>Primitives</Breadcrumbs.Item>
            </Breadcrumbs>
            <ListGroup variant="boxed">
              <ListGroup.Row>
                <ListGroup.Label>Runtime</ListGroup.Label>
                /slate-runtime/v2
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>Default width</ListGroup.Label>
                Container wide (1280px)
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>Isolation</ListGroup.Label>
                Dedicated Worker + origin
              </ListGroup.Row>
            </ListGroup>
          </Stack>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Tabs"
          tag="<Tabs.Root / List / Tab / Indicator / Panel>"
          description="Compound tabbed view switcher with animated indicator."
          snippet={`<Tabs.Root defaultValue="a"><Tabs.List><Tabs.Tab value="a">One</Tabs.Tab><Tabs.Indicator /></Tabs.List><Tabs.Panel value="a">...</Tabs.Panel></Tabs.Root>`}
        >
          <Tabs.Root defaultValue="spec">
            <Tabs.List aria-label="Example tabs">
              <Tabs.Tab value="spec">Spec</Tabs.Tab>
              <Tabs.Tab value="tokens">Tokens</Tabs.Tab>
              <Tabs.Tab value="a11y">A11y</Tabs.Tab>
              <Tabs.Indicator />
            </Tabs.List>
            <Tabs.Panel value="spec">
              <Inset block="12">Keyboard-navigable tabs backed by Base UI primitives.</Inset>
            </Tabs.Panel>
            <Tabs.Panel value="tokens">
              <Inset block="12">Inherits Inter typography, hairlines, and light/dark scheme.</Inset>
            </Tabs.Panel>
            <Tabs.Panel value="a11y">
              <Inset block="12">Arrow-key navigation, roving tabindex, ARIA roles built in.</Inset>
            </Tabs.Panel>
          </Tabs.Root>
        </DemoCard>

        <DemoCard
          title="Accordion"
          tag="<Accordion.Root / Item / Trigger / Panel>"
          description="Expandable disclosure sections with smooth spring height transitions."
          snippet={`<Accordion.Root><Accordion.Item value="1"><Accordion.Trigger>Q</Accordion.Trigger><Accordion.Panel>A</Accordion.Panel></Accordion.Item></Accordion.Root>`}
        >
          <Accordion.Root defaultValue={["one"]}>
            <Accordion.Item value="one">
              <Accordion.Trigger>Why use AppShell &amp; Container?</Accordion.Trigger>
              <Accordion.Panel>
                They ship Tempo&apos;s exact breakpoints, sticky sidebar, mobile drawer, and gutters
                with zero custom wrapper CSS.
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="two">
              <Accordion.Trigger>What about AdminShell?</Accordion.Trigger>
              <Accordion.Panel>
                Import <code>AdminShell</code> and <code>Spotlight</code> from{" "}
                <code>@tempoxyz/ds/admin</code> for multi-service operator consoles.
              </Accordion.Panel>
            </Accordion.Item>
          </Accordion.Root>
        </DemoCard>
      </Grid>

      <DemoCard
        title="Frame"
        tag="<Frame / Header / Title / Close / Body>"
        description="Structured dismissible dialog/workflow frame used inside drawers or step flows."
        snippet={`<Frame onDismiss={close}><Frame.Header><Frame.Title>Flow</Frame.Title><Frame.Close /></Frame.Header><Frame.Body>...</Frame.Body></Frame>`}
      >
        {frameOpen ? (
          <Frame onDismiss={() => setFrameOpen(false)}>
            <Frame.Header>
              <Frame.Title>Publish Artifact</Frame.Title>
              <Frame.Close />
            </Frame.Header>
            <Frame.Body>
              Clean framed workflow container with built-in close handling and header alignment.
            </Frame.Body>
          </Frame>
        ) : (
          <Button size="small" variant="secondary" onClick={() => setFrameOpen(true)}>
            Re-open Frame
          </Button>
        )}
      </DemoCard>
    </Stack>
  );
}
