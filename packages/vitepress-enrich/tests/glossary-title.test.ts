import MarkdownIt from "markdown-it"
import { expect, it } from "vitest"
import { glossaryPlugin } from "../src/glossary.ts"

const entities = [{ term: "Ink", href: "/guide/silvery-vs-ink", tooltip: "The terminal UI library" }]
const md = () => new MarkdownIt().use(glossaryPlugin, { entities })
const inlineHtml = (s: string) =>
  md().parseInline(s, {}).flatMap((t) => t.children ?? []).filter((c) => c.type === "html_inline")

it("leaves an inline-only parse alone, so a page's own title keeps its words", () => {
  expect(inlineHtml("Migrate from Ink")).toEqual([])
})
it("still links the same term inside a document", () => {
  expect(md().render("Migrate from Ink")).toContain('href="/guide/silvery-vs-ink"')
})
