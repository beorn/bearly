import { describe, expect, it } from "vitest"
import { discoveryVerdict } from "../src/lib/discover"

describe("discoveryVerdict (#45951)", () => {
  it("calls a missing artifact NOT CHECKED and exits 3, so /sop cannot record a pass", () => {
    const verdict = discoveryVerdict(null)
    expect(verdict.status).toBe("not-checked")
    expect(verdict.exitCode).toBe(3)
    expect(verdict.message).toContain("NOT CHECKED")
    expect(verdict.message).toContain("update-pricing")
  })

  it("calls a fresh artifact with no candidates nothing new, names its time, and passes", () => {
    const verdict = discoveryVerdict({ discoveredAt: "2026-12-17T14:45:44.579Z", candidates: [] })
    expect(verdict.status).toBe("nothing-new")
    expect(verdict.exitCode).toBe(0)
    expect(verdict.message).toContain("2026-12-17T14:45:44.579Z")
    expect(verdict.message).not.toContain("update-pricing")
  })
})
