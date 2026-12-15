# Bklit charts for Tock

The source in this directory comes from the [Bklit registry](https://bklit.com/r/registry.json) and is distributed under the [MIT license](LICENSE). The chart families are loaded on demand. OpenUI adapters live in [src/visual/charts](../../src/visual/charts) and the Tock color tokens are scoped in [visual.css](../../src/visual/visual.css).

## Refreshing the registry source

Download the JSON for each component from `https://bklit.com/r/<name>.json` and follow its `@bklit/` registry dependencies. Keep the paths relative to `src/`, map the registry's `@/lib/utils` to Tock's `~/lib/utils` and retain the files reachable from the adapters. The registry supplies its examples separately.

- Cartesian entries include `line-chart`, `area-chart`, `bar-chart`, `composed-chart`, `scatter-chart`, `candlestick-chart`, `live-line-chart`, `x-axis`, `y-axis`, `grid` and `chart-tooltip`.
- Polar entries include `pie-chart` (including donuts), `ring-chart`, `radar-chart`, `radial-chart`, `gauge-chart`, `sunburst-chart` and `legend`.
- Other entries include `heatmap-chart`, `funnel-chart`, `sankey-chart`, `gantt-chart` and `sparkline`.

Preserve the Tock adaptations when updating. These include caption and footnote tokens, stable legend keys, category labels in tooltip headers, signed scatter domains and marker sizes, ring center content at rest, matrix labels and rectangular heatmap cells, unit-neutral Sankey labels, fractional schedule offsets and paused live charts anchored to their last sample. Paused plots update their tooltips on pointer movement without running a continuous frame loop.

Run the web tests and typecheck, then check a streaming response at phone and desktop widths. Confirm category names and values on hover, including after resizing.
