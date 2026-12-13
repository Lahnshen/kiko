import type { KikoVerifyHandle } from "../src/fixtures/install"
import { assert, seedLocalStorage, type Scenario } from "./harness.ts"

export const openUIStreaming: Scenario = {
  name: "openui-streaming",
  covers: "Partial OpenUI statements, Bklit tooltips and stable Tock colors across commit and resize",
  run: async ({ open }) => {
    const { page, errors } = await open({
      host: "https://kiko.test",
      setup: seedLocalStorage({ "kiko.onboarding.done.v1": "1" }),
    })
    await page.locator("[data-committed-row]").first().waitFor({ timeout: 10_000 })
    const partial = [
      "~~~openui-lang",
      'root = Card([chart, trend], "Workspace activity")',
      'chart = AreaChart([{day:"Mon",active:248,prev:145},{day:"Fri",active:471,prev:354},{day:"Sun",active:713,prev:404}], "day", [{key:"active",label:"This week"},{key:"prev",label:"Last week"}], "Active members")',
      'trend = BarChart([{day:"Fri",count:7',
    ].join("\n")
    const text = partial + '13},{day:"Sun",count:845}], "day", [{key:"count",label:"Invites"}], "Invites sent")\n~~~'
    await page.evaluate(({ text, cut }) => {
      const { __kikoVerify } = window as unknown as { __kikoVerify: KikoVerifyHandle }
      const resume = new Promise<void>((resolve) => window.addEventListener("resume-openui", () => resolve(), { once: true }))
      void __kikoVerify.emitStreamingFeed("main", text, [[0, cut], [resume, text.length]])
    }, { text, cut: partial.length })

    const visual = page.locator('[data-visual-root="inline"]').filter({ hasText: "Workspace activity" })
    const charts = visual.locator("[data-visual-chart]")
    const area = charts.first()
    const plot = area.locator("svg").first()
    const colors = () => area.locator("[data-chart-legend] [style*=background-color]").evaluateAll(
      (markers) => markers.map((marker) => getComputedStyle(marker).backgroundColor),
    )
    await visual.getByRole("status", { name: "Building visual" }).waitFor({ timeout: 5000 })
    await plot.waitFor({ timeout: 5000 })
    assert((await charts.count()) === 1, "Rendered an unfinished bar chart")
    const streamingColors = await colors()
    assert(streamingColors.length === 2 && new Set(streamingColors).size === 2, "Area series do not have distinct colors")
    const mapped = await area.evaluate((figure) => {
      const styles = getComputedStyle(figure)
      const token = (name: string) => styles.getPropertyValue(name).trim()
      return token("--chart-1") === token("--yk-viz-2") && token("--chart-2") === token("--yk-viz-7")
    })
    assert(mapped, "Bklit defaults should use Tock blue and apricot")
    await page.evaluate(() => window.dispatchEvent(new Event("resume-openui")))
    await visual.getByRole("button", { name: "Expand visual" }).waitFor({ timeout: 5000 })
    await charts.nth(1).locator("svg").first().waitFor({ timeout: 5000 })
    assert((await charts.count()) === 2 && await charts.nth(1).getByText("Invites sent").isVisible(), "Missing completed chart")
    assert((await colors()).join() === streamingColors.join(), "Colors changed on commit")

    await plot.hover()
    const tooltip = area.locator('[data-slot="tooltip-panel-surface"]').filter({ hasText: "Fri" })
    await tooltip.waitFor({ timeout: 3500 })
    await page.waitForFunction(() => {
      const panel = document.querySelector('[data-visual-chart] [data-slot="tooltip-panel-surface"]')
      return panel?.checkVisibility({ opacityProperty: true }) && Number(getComputedStyle(panel).opacity) > 0.95
    }, undefined, { timeout: 3500 })
    const values = await tooltip.innerText()
    assert(values.includes("471") && values.includes("354"), "The tooltip lost a series")
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole("button", { name: "Close sidebar", exact: true }).click({ timeout: 3000 })
    await page.waitForFunction(() => {
      const figures = document.querySelectorAll("[data-visual-root] figure")
      return figures.length === 2 && [...figures].every((figure) => {
        const bounds = figure.querySelector("svg")?.getBoundingClientRect()
        return bounds && bounds.width > 0 && bounds.left >= 0 && bounds.right <= window.innerWidth
      })
    }, undefined, { timeout: 5000 })
    assert((await colors()).join() === streamingColors.join(), "Colors changed on mobile")
    assert(errors.length === 0, errors.join("\n"))
  },
}
