import { useState } from "react";
import {
  Alert,
  AlertDialog,
  Banner,
  Button,
  ButtonGroup,
  Callout,
  Dialog,
  Drawer,
  Empty,
  Grid,
  Inline,
  LoadingDots,
  Menu,
  Pagination,
  Popover,
  Progress,
  Skeleton,
  Spinner,
  Stack,
  Stepper,
  Toast,
  Tooltip,
} from "@tempoxyz/ds";
import { Check, InfoCircle, Plus, Search } from "@tempoxyz/ds/icons";
import { DemoCard, SectionIntro } from "../components/DemoBlock";

export function OverlaysSection() {
  const [showBanner, setShowBanner] = useState(true);
  const [showAlert, setShowAlert] = useState(true);
  const [progress, setProgress] = useState(64);
  const [step, setStep] = useState(2);
  const [page, setPage] = useState(2);
  const [lastAction, setLastAction] = useState("Click any overlay trigger");
  const toast = Toast.useToast();

  return (
    <Stack gap="24">
      <SectionIntro
        title="Overlays & Feedback"
        badge="18 TDS Components"
        description="Modals, drawers, popovers, dropdown menus, tooltips, live toasts, alerts, banners, progress indicators, skeletons, pagination, and steppers."
      />

      <DemoCard
        title="Dialog, AlertDialog, Drawer, Popover, Menu, Tooltip & Toast"
        tag="Interactive triggers"
        description={`Last interaction: ${lastAction}`}
        snippet={`<Dialog.Root><Dialog.Trigger render={<Button />}>Open</Dialog.Trigger><Dialog.Popup>...</Dialog.Popup></Dialog.Root>`}
      >
        <Inline gap="8" wrap align="center">
          <Dialog.Root>
            <Dialog.Trigger render={<Button />}>Open Dialog</Dialog.Trigger>
            <Dialog.Popup closeButton size="small">
              <Dialog.Header>
                <Dialog.Title>Publish version</Dialog.Title>
                <Dialog.Description>
                  Compiles app.tsx with Sucrase and runs static TDS + server.ts validation.
                </Dialog.Description>
              </Dialog.Header>
              <ButtonGroup>
                <Dialog.Close render={<Button size="large" variant="secondary" />}>
                  Cancel
                </Dialog.Close>
                <Dialog.Close
                  render={
                    <Button
                      size="large"
                      onClick={() => setLastAction("Dialog confirmed")}
                    />
                  }
                >
                  Publish
                </Dialog.Close>
              </ButtonGroup>
            </Dialog.Popup>
          </Dialog.Root>

          <AlertDialog.Root>
            <AlertDialog.Trigger render={<Button variant="danger" />}>
              AlertDialog
            </AlertDialog.Trigger>
            <AlertDialog.Popup>
              <AlertDialog.Header>
                <AlertDialog.Title>Archive this app?</AlertDialog.Title>
                <AlertDialog.Description>
                  Data in the app&apos;s SQLite Durable Object stays preserved and can be restored.
                </AlertDialog.Description>
              </AlertDialog.Header>
              <ButtonGroup>
                <AlertDialog.Close render={<Button size="large" variant="secondary" />}>
                  Cancel
                </AlertDialog.Close>
                <AlertDialog.Close
                  render={
                    <Button
                      size="large"
                      variant="danger"
                      onClick={() => setLastAction("AlertDialog confirmed")}
                    />
                  }
                >
                  Archive
                </AlertDialog.Close>
              </ButtonGroup>
            </AlertDialog.Popup>
          </AlertDialog.Root>

          <Drawer.Root swipeDirection="right">
            <Drawer.Trigger render={<Button variant="secondary" />}>Open Drawer</Drawer.Trigger>
            <Drawer.Popup closeButton>
              <Drawer.Title>App Inspector</Drawer.Title>
              <Drawer.Description>
                Slide-over drawer with touch swipe dismiss and focus trapping.
              </Drawer.Description>
            </Drawer.Popup>
          </Drawer.Root>

          <Popover.Root>
            <Popover.Trigger render={<Button variant="secondary" />}>Popover</Popover.Trigger>
            <Popover.Popup>
              <Popover.Title>Zero-wake edge cache</Popover.Title>
              <Popover.Description>
                Public artifacts serve directly from Cloudflare R2 + Cache API without waking your
                Durable Object.
              </Popover.Description>
            </Popover.Popup>
          </Popover.Root>

          <Menu.Root>
            <Menu.Trigger render={<Button variant="secondary" />}>Menu</Menu.Trigger>
            <Menu.Popup>
              <Menu.Item onClick={() => setLastAction("Menu: Copy link")}>Copy URL</Menu.Item>
              <Menu.Item onClick={() => setLastAction("Menu: Duplicate")}>Duplicate</Menu.Item>
              <Menu.Separator />
              <Menu.Item intent="negative" onClick={() => setLastAction("Menu: Delete")}>
                Delete
              </Menu.Item>
            </Menu.Popup>
          </Menu.Root>

          <Tooltip.Root>
            <Tooltip.Trigger render={<Button shape="icon" variant="secondary" aria-label="Info" />}>
              <InfoCircle />
            </Tooltip.Trigger>
            <Tooltip.Popup>Tooltip rendered in TDS portal</Tooltip.Popup>
          </Tooltip.Root>

          <Button
            variant="secondary"
            onClick={() => {
              setLastAction("Toast triggered");
              toast.add({
                intent: "positive",
                title: "Artifact verified",
                description: "0 console errors, 0 layout overflows.",
              });
            }}
          >
            <Check />
            Trigger Toast
          </Button>
        </Inline>
      </DemoCard>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Alert, Banner & Callout"
          tag="<Alert> / <Banner> / <Callout>"
          snippet={`<Alert intent="warning"><Alert.Icon /><Alert.Content><Alert.Title>Title</Alert.Title>Body</Alert.Content></Alert>`}
        >
          <Stack gap="12">
            {showBanner ? (
              <Banner intent="info">
                <Banner.Content>
                  artifacts.kiko.works runs on its own isolated Cloudflare Worker.
                </Banner.Content>
                <Banner.Dismiss onClick={() => setShowBanner(false)} />
              </Banner>
            ) : (
              <Button size="small" variant="secondary" onClick={() => setShowBanner(true)}>
                Restore Banner
              </Button>
            )}

            {showAlert ? (
              <Alert intent="warning">
                <Alert.Icon />
                <Alert.Content>
                  <Alert.Title>Secret egress protection</Alert.Title>
                  Client bundles never see Vault secrets; declare hosts and secrets in server.ts.
                </Alert.Content>
                <Alert.Dismiss onClick={() => setShowAlert(false)} />
              </Alert>
            ) : (
              <Button size="small" variant="secondary" onClick={() => setShowAlert(true)}>
                Restore Alert
              </Button>
            )}

            <Callout>
              Compound namespaces like TextInput, Tabs, Dialog, Select, and Progress are validated
              at publish time so broken JSX cannot deploy.
            </Callout>
          </Stack>
        </DemoCard>

        <DemoCard
          title="Progress, Spinner, LoadingDots & Skeleton"
          tag="<Progress> / <Spinner> / <LoadingDots> / <Skeleton>"
          snippet={`<Progress.Root value={64}><Progress.Label>Build</Progress.Label><Progress.Value /><Progress.Track><Progress.Indicator /></Progress.Track></Progress.Root>`}
        >
          <Stack gap="16">
            <Progress.Root value={progress}>
              <Progress.Label>Bundle readiness</Progress.Label>
              <Progress.Value />
              <Progress.Track>
                <Progress.Indicator />
              </Progress.Track>
            </Progress.Root>
            <Inline gap="8">
              <Button
                size="small"
                variant="secondary"
                onClick={() => setProgress((v) => Math.max(0, v - 20))}
              >
                -20%
              </Button>
              <Button
                size="small"
                variant="secondary"
                onClick={() => setProgress((v) => Math.min(100, v + 20))}
              >
                +20%
              </Button>
            </Inline>

            <Inline gap="16" align="center">
              <Spinner />
              <LoadingDots />
            </Inline>

            <Stack gap="8">
              <Skeleton style={{ height: 16, width: "60%" }} />
              <Skeleton style={{ height: 16, width: "90%" }} />
            </Stack>
          </Stack>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Stepper & Pagination"
          tag="<Stepper.Root> / <Pagination>"
          snippet={`<Stepper.Root aria-label="Setup" count={4} value={2} />`}
        >
          <Stack gap="16">
            <Stepper.Root aria-label="Publish pipeline" count={4} value={step} />
            <Inline gap="8">
              <Button
                size="small"
                variant="secondary"
                disabled={step <= 1}
                onClick={() => setStep((s) => Math.max(1, s - 1))}
              >
                Prev step
              </Button>
              <Button
                size="small"
                variant="secondary"
                disabled={step >= 4}
                onClick={() => setStep((s) => Math.min(4, s + 1))}
              >
                Next step
              </Button>
            </Inline>

            <Pagination>
              <Pagination.Previous
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              />
              {[1, 2, 3, 4].map((n) => (
                <Pagination.Page key={n} current={page === n} onClick={() => setPage(n)}>
                  {n}
                </Pagination.Page>
              ))}
              <Pagination.Next
                disabled={page >= 4}
                onClick={() => setPage((p) => Math.min(4, p + 1))}
              />
            </Pagination>
          </Stack>
        </DemoCard>

        <DemoCard
          title="Empty State"
          tag="<Empty.Root / Icon / Title / Description / Actions>"
          snippet={`<Empty.Root><Empty.Icon><Search /></Empty.Icon><Empty.Title>No items</Empty.Title></Empty.Root>`}
        >
          <Empty.Root>
            <Empty.Icon>
              <Search />
            </Empty.Icon>
            <Empty.Title>No webhooks configured</Empty.Title>
            <Empty.Description>
              Export a webhooks array in server.ts to receive signed inbound deliveries.
            </Empty.Description>
            <Empty.Actions>
              <Button size="small" variant="secondary" onClick={() => setLastAction("Empty CTA")}>
                <Plus />
                Add webhook
              </Button>
            </Empty.Actions>
          </Empty.Root>
        </DemoCard>
      </Grid>
    </Stack>
  );
}
