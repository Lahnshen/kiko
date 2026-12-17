import { useMemo, useRef, useState } from "react";
import {
  Badge,
  Button,
  Code,
  Grid,
  Inline,
  ListGroup,
  Stack,
  Surface,
  Table,
  TextInput,
  Textarea,
  style,
} from "@tempoxyz/ds";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  createSortedRowModel,
  flexRender,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type SortingState,
} from "@tanstack/react-table";
import { DndContext, closestCenter, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import dayjs from "dayjs";
import { diffWords } from "diff";
import DOMPurify from "dompurify";
import { gzipSync, strToU8 } from "fflate";
import { generateKeyBetween } from "fractional-indexing";
import { marked } from "marked";
import MiniSearch from "minisearch";
import { nanoid } from "nanoid";
import { z } from "zod";
import { DemoCard, SectionIntro } from "../components/DemoBlock";

const PACK_DIRECTORY: readonly {
  readonly pkg: string;
  readonly category: string;
  readonly useFor: string;
}[] = [
  { pkg: "@tanstack/react-virtual", category: "Data & Lists", useFor: "Virtualized 10k+ row lists, logs, and grids" },
  { pkg: "@tanstack/react-table", category: "Data & Lists", useFor: "Headless sorting, filtering, pagination with TDS Table" },
  { pkg: "@tanstack/react-query", category: "Server State", useFor: "Caching, mutations, optimistic updates, invalidation" },
  { pkg: "swr", category: "Server State", useFor: "Lightweight stale-while-revalidate hooks" },
  { pkg: "idb-keyval", category: "Client Storage", useFor: "Offline IndexedDB key-value persistence" },
  { pkg: "zustand", category: "State", useFor: "Shared React store with zero boilerplate" },
  { pkg: "immer", category: "State", useFor: "Ergonomic immutable state updates" },
  { pkg: "@dnd-kit/core", category: "Interaction", useFor: "Accessible drag-and-drop sensors & contexts" },
  { pkg: "@dnd-kit/sortable", category: "Interaction", useFor: "Sortable Kanban columns & task lists" },
  { pkg: "@dnd-kit/utilities", category: "Interaction", useFor: "CSS transform helpers for dnd-kit" },
  { pkg: "cmdk", category: "Interaction", useFor: "Fast keyboard command palette (⌘K)" },
  { pkg: "react-resizable-panels", category: "Interaction", useFor: "Split-pane editors and master-detail layouts" },
  { pkg: "motion/mini", category: "Motion", useFor: "Hardware-accelerated micro-animations (~3 KB)" },
  { pkg: "hotkeys-js", category: "Interaction", useFor: "Global keyboard shortcuts" },
  { pkg: "react-hook-form", category: "Forms", useFor: "Performant multi-field forms & validation" },
  { pkg: "zod", category: "Validation", useFor: "Runtime schema validation & typed parsing" },
  { pkg: "dayjs", category: "Dates", useFor: "Calendar & relative date math" },
  { pkg: "marked", category: "Content", useFor: "Fast Markdown-to-HTML parsing" },
  { pkg: "dompurify", category: "Security", useFor: "XSS-safe HTML sanitization" },
  { pkg: "minisearch", category: "Search", useFor: "Client-side fuzzy full-text search" },
  { pkg: "d3-dsv", category: "Import/Export", useFor: "CSV & TSV parsing and serialization" },
  { pkg: "es-toolkit", category: "Utilities", useFor: "Modern Lodash alternative (groupBy, sortBy, debounce)" },
  { pkg: "nanoid", category: "Utilities", useFor: "Short collision-safe client IDs" },
  { pkg: "fractional-indexing", category: "Ordering", useFor: "Conflict-free persistent ordering of cards & rows" },
  { pkg: "fflate", category: "Compression", useFor: "In-browser gzip/zip compression & export" },
  { pkg: "diff", category: "Diffing", useFor: "Word, line, and JSON diffs for version views" },
];

const mono = style({ typography: "mono.m1", color: "content.secondary" });

function VirtualListDemo() {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: 10_000,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 34,
    overscan: 8,
  });

  return (
    <div
      ref={parentRef}
      style={{
        height: 220,
        overflow: "auto",
        border: "1px solid var(--z-tds_2f_web-color-line-secondary)",
        borderRadius: 8,
      }}
    >
      <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualizer.getVirtualItems().map((item) => (
          <div
            key={item.key}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              boxSizing: "border-box",
              height: item.size,
              transform: `translateY(${item.start}px)`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              paddingInline: 12,
              borderBottom: "1px solid var(--z-tds_2f_web-color-line-secondary)",
            }}
          >
            <span>Event row #{item.index + 1}</span>
            <span {...mono()}>{(item.index * 7) % 99} ms</span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface MetricRow {
  readonly pkg: string;
  readonly area: string;
  readonly score: number;
}

const TABLE_DATA: MetricRow[] = [
  { pkg: "@tanstack/react-virtual", area: "10k rows", score: 99 },
  { pkg: "@tanstack/react-table", area: "Data grid", score: 97 },
  { pkg: "@dnd-kit/sortable", area: "Kanban", score: 95 },
  { pkg: "minisearch", area: "Fuzzy search", score: 96 },
];

const TABLE_FEATURES = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
});

function TanStackTableDemo() {
  const [sorting, setSorting] = useState<SortingState>([{ id: "score", desc: true }]);
  const columns = useMemo(
    () => [
      { accessorKey: "pkg", header: "Package" },
      { accessorKey: "area", header: "Use case" },
      { accessorKey: "score", header: "Score" },
    ],
    [],
  );
  const table = useTable({
    features: TABLE_FEATURES,
    data: TABLE_DATA,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  });

  return (
    <Table>
      <Table.Head>
        {table.getHeaderGroups().map((hg) => (
          <Table.Row key={hg.id}>
            {hg.headers.map((header) => (
              <Table.HeaderCell key={header.id}>
                <Table.SortButton onClick={header.column.getToggleSortingHandler()}>
                  {flexRender(header.column.columnDef.header, header.getContext())}
                </Table.SortButton>
              </Table.HeaderCell>
            ))}
          </Table.Row>
        ))}
      </Table.Head>
      <Table.Body>
        {table.getRowModel().rows.map((row) => (
          <Table.Row key={row.id}>
            {row.getAllCells().map((cell) => (
              <Table.Cell key={cell.id}>
                {flexRender(cell.column.columnDef.cell, cell.getContext())}
              </Table.Cell>
            ))}
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
}

function SortableCard({ id }: { readonly id: string }) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        cursor: "grab",
      }}
      {...attributes}
      {...listeners}
    >
      <Surface size="small">
        <Inline justify="between" align="center">
          <span>{id}</span>
          <Badge size="small" variant="outlined">
            Drag
          </Badge>
        </Inline>
      </Surface>
    </div>
  );
}

function SortableDemo() {
  const [items, setItems] = useState(["1. Design schema", "2. Wire env.router()", "3. Ship artifact"]);
  const handleEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      setItems((prev) => {
        const from = prev.indexOf(String(active.id));
        const to = prev.indexOf(String(over.id));
        return arrayMove(prev, from, to);
      });
    }
  };

  return (
    <DndContext collisionDetection={closestCenter} onDragEnd={handleEnd}>
      <SortableContext items={items} strategy={verticalListSortingStrategy}>
        <Stack gap="8">
          {items.map((id) => (
            <SortableCard key={id} id={id} />
          ))}
        </Stack>
      </SortableContext>
    </DndContext>
  );
}

const EmailSchema = z.object({ email: z.string().email() });

export function LazyPacksSection() {
  const [md, setMd] = useState("### Live Markdown\nSanitized with **DOMPurify** & rendered via `marked`.");
  const [searchQuery, setSearchQuery] = useState("kanban");
  const [emailInput, setEmailInput] = useState("ops@kiko.works");
  const [idSample, setIdSample] = useState(() => nanoid(8));
  const [fracKey, setFracKey] = useState(() => generateKeyBetween("a0", "a1"));

  const sanitizedHtml = useMemo(() => {
    const parsed = marked.parse(md, { async: false });
    return DOMPurify.sanitize(typeof parsed === "string" ? parsed : "");
  }, [md]);

  const searchHits = useMemo(() => {
    const index = new MiniSearch({
      fields: ["pkg", "category", "useFor"],
      storeFields: ["pkg", "useFor"],
    });
    index.addAll(PACK_DIRECTORY.map((p, idx) => ({ id: idx + 1, ...p })));
    return searchQuery.trim()
      ? index.search(searchQuery, { prefix: true, fuzzy: 0.2 }).slice(0, 5)
      : [];
  }, [searchQuery]);

  const emailCheck = EmailSchema.safeParse({ email: emailInput });
  const gzippedBytes = useMemo(() => gzipSync(strToU8(md)).byteLength, [md]);
  const wordDiff = useMemo(
    () => diffWords("Slate v1 iframe shell", "Slate v2 direct origin"),
    [],
  );

  return (
    <Stack gap="24">
      <SectionIntro
        title="Lazy Client Packs"
        badge="26 On-Demand Packs · 0 B until imported"
        description="Every pack is prebuilt into /slate-runtime/v2/packs/* and wired into the Product import map. Apps pay zero download cost unless they import a pack."
      />

      <Grid fit="large" gap="16">
        <DemoCard
          title="10,000-Row Virtualized List"
          tag="@tanstack/react-virtual"
          description="Only ~15 DOM nodes mounted at any moment."
        >
          <VirtualListDemo />
        </DemoCard>

        <DemoCard
          title="Sortable Headless Data Grid"
          tag="@tanstack/react-table"
          description="Click any column header to sort."
        >
          <TanStackTableDemo />
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Drag & Drop Reordering"
          tag="@dnd-kit/core + sortable + utilities"
          description="Drag cards to reorder in place."
        >
          <SortableDemo />
        </DemoCard>

        <DemoCard
          title="Markdown + Sanitization + Gzip"
          tag="marked + dompurify + fflate"
          description={`Live output · gzipped payload: ${gzippedBytes} bytes`}
        >
          <Stack gap="12">
            <Textarea value={md} onChange={(e) => setMd(e.target.value)} rows={3} />
            <Surface size="small">
              <div dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />
            </Surface>
          </Stack>
        </DemoCard>
      </Grid>

      <Grid fit="large" gap="16">
        <DemoCard
          title="Client Fuzzy Full-Text Search"
          tag="minisearch"
          description="Try typing 'kanban', 'virtual', 'csv', or 'offline'."
        >
          <Stack gap="12">
            <TextInput.Group>
              <TextInput.Control
                aria-label="Fuzzy search packs"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </TextInput.Group>
            <ListGroup variant="boxed">
              {searchHits.map((hit) => (
                <ListGroup.Row key={String(hit.id)}>
                  <ListGroup.Label>{String(hit.pkg)}</ListGroup.Label>
                  {String(hit.useFor)}
                </ListGroup.Row>
              ))}
            </ListGroup>
          </Stack>
        </DemoCard>

        <DemoCard
          title="Zod, Dayjs, Nanoid, Fractional Indexing & Diff"
          tag="zod · dayjs · nanoid · fractional-indexing · diff"
        >
          <Stack gap="12">
            <Inline gap="8" align="center">
              <div style={{ flex: 1 }}>
                <TextInput.Group>
                  <TextInput.Control
                    aria-label="Test email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                  />
                </TextInput.Group>
              </div>
              <Badge>{emailCheck.success ? "Valid email" : "Invalid"}</Badge>
            </Inline>
            <ListGroup variant="boxed">
              <ListGroup.Row>
                <ListGroup.Label>dayjs</ListGroup.Label>
                {dayjs().format("ddd, MMM D YYYY · HH:mm")}
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>nanoid(8)</ListGroup.Label>
                <Inline gap="8" align="center">
                  <Code>{idSample}</Code>
                  <Button size="small" variant="tertiary" onClick={() => setIdSample(nanoid(8))}>
                    New
                  </Button>
                </Inline>
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>fractional-indexing</ListGroup.Label>
                <Inline gap="8" align="center">
                  <Code>{fracKey}</Code>
                  <Button
                    size="small"
                    variant="tertiary"
                    onClick={() => setFracKey((k) => generateKeyBetween(k, "a1"))}
                  >
                    Next
                  </Button>
                </Inline>
              </ListGroup.Row>
              <ListGroup.Row>
                <ListGroup.Label>diffWords</ListGroup.Label>
                <span>
                  {wordDiff.map((part, idx) => (
                    <span
                      key={idx}
                      style={{
                        textDecoration: part.removed ? "line-through" : undefined,
                        fontWeight: part.added ? 600 : undefined,
                      }}
                    >
                      {part.value}
                    </span>
                  ))}
                </span>
              </ListGroup.Row>
            </ListGroup>
          </Stack>
        </DemoCard>
      </Grid>

      <DemoCard title="Complete 26-Pack Catalog" tag="/slate-runtime/v2/packs/*">
        <Table>
          <Table.Head>
            <Table.Row>
              <Table.HeaderCell>Import specifier</Table.HeaderCell>
              <Table.HeaderCell>Category</Table.HeaderCell>
              <Table.HeaderCell justify="start">Unlocks</Table.HeaderCell>
            </Table.Row>
          </Table.Head>
          <Table.Body>
            {PACK_DIRECTORY.map((pack) => (
              <Table.Row key={pack.pkg}>
                <Table.Cell>
                  <Code>{pack.pkg}</Code>
                </Table.Cell>
                <Table.Cell>
                  <Badge size="small" variant="outlined">
                    {pack.category}
                  </Badge>
                </Table.Cell>
                <Table.Cell justify="start">{pack.useFor}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </DemoCard>
    </Stack>
  );
}
