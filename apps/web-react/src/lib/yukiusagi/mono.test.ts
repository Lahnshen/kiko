/// <reference types="bun" />
import { describe, expect, it } from "vitest"
import { AGENT_HUES, agentHue, WORKING_FACE_COLOR, yukiMono } from "./mono"

const NAMES = Array.from({ length: 500 }, (_, index) => `agent ${index + 1}`)

describe("agentHue", () => {
  it("assigns the launch-order palette in order", () => {
    expect(AGENT_HUES).toEqual([
      "#A78BFA",
      "#F59E0B",
      "#F472B6",
      "#38BDF8",
      "#2DD4BF",
      "#A3E635",
      "#FB7185",
      "#818CF8",
    ])
    expect(AGENT_HUES.map((_, index) => agentHue(index))).toEqual([...AGENT_HUES])
  })

  it("wraps round the list in both directions", () => {
    expect(agentHue(8)).toBe("#A78BFA")
    expect(agentHue(19)).toBe("#38BDF8")
    expect(agentHue(-1)).toBe("#818CF8")
    expect(agentHue(-8)).toBe("#A78BFA")
  })
})

describe("WORKING_FACE_COLOR", () => {
  it("is the Lighter text-secondary grey", () => {
    expect(WORKING_FACE_COLOR).toContain("var(--cds-text-secondary")
    expect(WORKING_FACE_COLOR).toContain("#8B8D87")
  })
})

describe("yukiMono", () => {
  it("keeps the exact line-face contract for every name", () => {
    for (const name of NAMES) {
      const svg = yukiMono(name)
      expect(svg.startsWith("<svg xmlns=")).toBe(true)
      expect(svg).toContain('viewBox="6 0 108 108"')
      expect(svg).toContain('aria-hidden="true"')
      // Back ear, body loaf, front ear: two rotated ear groups around one body path.
      expect(svg.match(/<g transform="translate\([^)]*\) rotate\([^)]*\)">/g)?.length).toBe(2)
      // Two solid eye dots at the outer radius.
      expect(svg.match(/<circle [^>]*fill="currentColor"\/>/g)?.length).toBe(2)
      // Closed shapes are filled with the surface behind the face; outlines never scale.
      expect(svg).toContain('fill="var(--yk-bg)"')
      expect(svg.match(/stroke-width="1\.4"/g)?.length).toBeGreaterThanOrEqual(3)
      expect(svg.match(/vector-effect="non-scaling-stroke"/g)?.length).toBeGreaterThanOrEqual(3)
      expect(svg).toContain('stroke-linejoin="round"')
      // No container or motion rides along with the face markup.
      expect(svg).not.toContain("<animate")
      expect(svg).not.toContain("<style")
    }
  })

  it("draws the same face for the same name and a fallback for blank names", () => {
    expect(yukiMono("robinhub")).toBe(yukiMono("robinhub"))
    expect(yukiMono("   ")).toBe(yukiMono("agent"))
    expect(yukiMono("  Outline  ")).toBe(yukiMono("Outline"))
  })
})
