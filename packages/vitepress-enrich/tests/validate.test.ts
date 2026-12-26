import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { validateGlossary } from "../src/validate.ts"
import type { GlossaryEntity } from "../src/types.ts"

const term = (href: string): GlossaryEntity => ({ term: "scrollback", href })

const site = (html?: string): { outDir: string; pages: string[] } => {
  const outDir = mkdtempSync(join(tmpdir(), "glossary-validate-"))
  if (html !== undefined) {
    mkdirSync(join(outDir, "guide"), { recursive: true })
    writeFileSync(join(outDir, "guide", "page.html"), html)
  }
  return { outDir, pages: ["guide/page.md"] }
}

describe("validateGlossary", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("does not report a link whose page and section both exist", () => {
    const result = validateGlossary([term("/guide/page#rendering")], site('<h2 id="rendering">Rendering</h2>'))
    expect(result.broken).toEqual([])
  })

  it("reports a section the built page does not have, by name", () => {
    const result = validateGlossary([term("/guide/page#missing")], site('<h2 id="rendering">Rendering</h2>'))
    expect(result.broken).toEqual(['"scrollback" → /guide/page#missing (the page has no id="missing")'])
  })

  it("still reports a page that was never built", () => {
    const result = validateGlossary([term("/guide/gone#rendering")], site())
    expect(result.broken).toEqual(['"scrollback" → /guide/gone#rendering'])
  })
})
