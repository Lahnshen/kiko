import { useEffect, useState } from "react";
import {
  AppShell,
  Badge,
  ChoiceGroup,
  Container,
  Inline,
  Inset,
  SidebarMenu,
  Toast,
} from "@tempoxyz/ds";
import {
  Analytics,
  Files,
  Grid as GridIcon,
  Home,
  Layers,
  LayoutSidebar,
  Package,
  Play,
  Server,
  Sliders,
} from "@tempoxyz/ds/icons";
import { BackendSection } from "./sections/BackendSection";
import { lazy, Suspense } from "react";
const DataSection = lazy(async () => ({
  default: (await import("./sections/DataSection")).DataSection,
}));
import { DocumentSection } from "./sections/DocumentSection";
import { FormsSection } from "./sections/FormsSection";
import { ICON_COUNT, IconsSection } from "./sections/IconsSection";
import { LayoutSection } from "./sections/LayoutSection";
import { LazyPacksSection } from "./sections/LazyPacksSection";
import { OverlaysSection } from "./sections/OverlaysSection";
import { OverviewSection, type SectionId } from "./sections/OverviewSection";
import { PlaygroundSection } from "./sections/PlaygroundSection";

const VALID_SECTIONS = new Set<SectionId>([
  "overview",
  "layout",
  "forms",
  "overlays",
  "data",
  "icons",
  "packs",
  "document",
  "backend",
  "playground",
]);

function readSectionFromHash(): SectionId {
  const raw = window.location.hash.replace(/^#\/?/, "").trim().toLowerCase() as SectionId;
  return VALID_SECTIONS.has(raw) ? raw : "overview";
}

function readInitialScheme(): "light" | "dark" {
  try {
    const raw = JSON.parse(localStorage.getItem("zyzz") || "null") as {
      colorScheme?: string;
    } | null;
    if (raw?.colorScheme === "dark") return "dark";
  } catch {
    // ignore storage errors
  }
  return "light";
}

function applyZyzzScheme(scheme: "light" | "dark") {
  const root = document.documentElement;
  root.classList.remove("z_scheme-dark", "z_scheme-light", "z_scheme-light-dark");
  root.classList.add(scheme === "dark" ? "z_scheme-dark" : "z_scheme-light");
  root.style.colorScheme = scheme;
  try {
    localStorage.setItem("zyzz", JSON.stringify({ colorScheme: scheme }));
  } catch {
    // ignore storage errors
  }
}

const SECTION_TITLES: Readonly<Record<SectionId, string>> = {
  overview: "Overview",
  layout: "Layout & Shells",
  forms: "Forms & Inputs",
  overlays: "Overlays & Feedback",
  data: "Data, Status & Charts",
  icons: "Icons",
  packs: "Lazy Client Packs",
  document: "Document Mode",
  backend: "Backend & Runtime",
  playground: "Live Playground",
};

function WorkbenchContent() {
  const [section, setSection] = useState<SectionId>(readSectionFromHash);
  const [scheme, setScheme] = useState<"light" | "dark">(readInitialScheme);

  useEffect(() => {
    const onHash = () => setSection(readSectionFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const navigate = (next: SectionId) => {
    setSection(next);
    window.history.replaceState(null, "", `#${next}`);
    window.scrollTo({ top: 0 });
  };

  const handleScheme = (value: string) => {
    if (value !== "light" && value !== "dark") return;
    setScheme(value);
    applyZyzzScheme(value);
  };

  return (
    <AppShell.Root align="start">
      <AppShell.Sidebar aria-label="Artifacts Workbench">
        <AppShell.SidebarHeader>
          <Inline align="center" justify="between" gap="8">
            <a href="#lab">← Design lab</a>
            <Badge size="small" variant="outlined">
              v2
            </Badge>
          </Inline>
        </AppShell.SidebarHeader>
        <AppShell.SidebarBody>
          <SidebarMenu.Root>
            <SidebarMenu.Group>
              <SidebarMenu.GroupLabel>Design System (TDS)</SidebarMenu.GroupLabel>
              <SidebarMenu.Item
                active={section === "overview"}
                href="#overview"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("overview");
                }}
              >
                <Home />
                Overview
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "layout"}
                href="#layout"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("layout");
                }}
              >
                <LayoutSidebar />
                Layout &amp; Shells
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "forms"}
                href="#forms"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("forms");
                }}
              >
                <Sliders />
                Forms &amp; Inputs
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "overlays"}
                href="#overlays"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("overlays");
                }}
              >
                <Layers />
                Overlays &amp; Feedback
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "data"}
                href="#data"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("data");
                }}
              >
                <Analytics />
                Data &amp; Charts
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "icons"}
                href="#icons"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("icons");
                }}
              >
                <GridIcon />
                Icons ({ICON_COUNT})
              </SidebarMenu.Item>
            </SidebarMenu.Group>

            <SidebarMenu.Group>
              <SidebarMenu.GroupLabel>Slate Capabilities</SidebarMenu.GroupLabel>
              <SidebarMenu.Item
                active={section === "packs"}
                href="#packs"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("packs");
                }}
              >
                <Package />
                Lazy Packs (26)
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "document"}
                href="#document"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("document");
                }}
              >
                <Files />
                Document Mode
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "backend"}
                href="#backend"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("backend");
                }}
              >
                <Server />
                Backend &amp; Runtime
              </SidebarMenu.Item>
              <SidebarMenu.Item
                active={section === "playground"}
                href="#playground"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("playground");
                }}
              >
                <Play />
                Live Playground
              </SidebarMenu.Item>
            </SidebarMenu.Group>
          </SidebarMenu.Root>
        </AppShell.SidebarBody>
      </AppShell.Sidebar>

      <AppShell.Main>
        <AppShell.Header>
          <Inline align="center" justify="between" gap="12" style={{ width: "100%" }}>
            <AppShell.Title>{SECTION_TITLES[section]}</AppShell.Title>
            <Inline align="center" gap="8">
              <Badge size="small" variant="outlined">
                @tempoxyz/ds
              </Badge>
              <ChoiceGroup.Root
                aria-label="Color scheme"
                value={scheme}
                onValueChange={handleScheme}
              >
                <ChoiceGroup.Item value="light">Light</ChoiceGroup.Item>
                <ChoiceGroup.Item value="dark">Dark</ChoiceGroup.Item>
              </ChoiceGroup.Root>
            </Inline>
          </Inline>
        </AppShell.Header>

        <Container size="wide">
          <Inset block="24">
            {section === "overview" ? (
              <OverviewSection onNavigate={navigate} iconCount={ICON_COUNT} />
            ) : null}
            {section === "layout" ? <LayoutSection /> : null}
            {section === "forms" ? <FormsSection /> : null}
            {section === "overlays" ? <OverlaysSection /> : null}
            {section === "data" ? (
              <Suspense fallback={<p>Loading charts…</p>}>
                <DataSection />
              </Suspense>
            ) : null}
            {section === "icons" ? <IconsSection /> : null}
            {section === "packs" ? <LazyPacksSection /> : null}
            {section === "document" ? <DocumentSection /> : null}
            {section === "backend" ? <BackendSection /> : null}
            {section === "playground" ? <PlaygroundSection /> : null}
          </Inset>
        </Container>
      </AppShell.Main>
      <AppShell.Trigger />
    </AppShell.Root>
  );
}

export function App() {
  return (
    <Toast.Provider>
      <WorkbenchContent />
      <Toast.Viewport />
    </Toast.Provider>
  );
}
