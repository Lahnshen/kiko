export interface SlateLazyPack {
  readonly specifier: string;
  readonly file: string;
  readonly defaultExport: boolean;
}

export const SLATE_LAZY_PACKS = [
  {
    specifier: "@tanstack/react-virtual",
    file: "packs/tanstack-react-virtual.js",
    defaultExport: false,
  },
  {
    specifier: "@tanstack/react-table",
    file: "packs/tanstack-react-table.js",
    defaultExport: false,
  },
  {
    specifier: "@tanstack/react-query",
    file: "packs/tanstack-react-query.js",
    defaultExport: false,
  },
  { specifier: "dayjs", file: "packs/dayjs.js", defaultExport: true },
  { specifier: "@dnd-kit/core", file: "packs/dnd-kit-core.js", defaultExport: false },
  { specifier: "@dnd-kit/sortable", file: "packs/dnd-kit-sortable.js", defaultExport: false },
  { specifier: "@dnd-kit/utilities", file: "packs/dnd-kit-utilities.js", defaultExport: false },
  { specifier: "zod", file: "packs/zod.js", defaultExport: true },
  { specifier: "marked", file: "packs/marked.js", defaultExport: false },
  { specifier: "dompurify", file: "packs/dompurify.js", defaultExport: true },
  { specifier: "minisearch", file: "packs/minisearch.js", defaultExport: true },
  { specifier: "d3-dsv", file: "packs/d3-dsv.js", defaultExport: false },
  { specifier: "swr", file: "packs/swr.js", defaultExport: true },
  { specifier: "idb-keyval", file: "packs/idb-keyval.js", defaultExport: false },
  { specifier: "zustand", file: "packs/zustand.js", defaultExport: false },
  { specifier: "immer", file: "packs/immer.js", defaultExport: false },
  { specifier: "fractional-indexing", file: "packs/fractional-indexing.js", defaultExport: false },
  { specifier: "es-toolkit", file: "packs/es-toolkit.js", defaultExport: false },
  { specifier: "nanoid", file: "packs/nanoid.js", defaultExport: false },
  { specifier: "motion/mini", file: "packs/motion-mini.js", defaultExport: false },
  {
    specifier: "react-resizable-panels",
    file: "packs/react-resizable-panels.js",
    defaultExport: false,
  },
  { specifier: "cmdk", file: "packs/cmdk.js", defaultExport: false },
  { specifier: "react-hook-form", file: "packs/react-hook-form.js", defaultExport: false },
  { specifier: "hotkeys-js", file: "packs/hotkeys-js.js", defaultExport: true },
  { specifier: "fflate", file: "packs/fflate.js", defaultExport: false },
  { specifier: "diff", file: "packs/diff.js", defaultExport: false },
] as const satisfies readonly SlateLazyPack[];
