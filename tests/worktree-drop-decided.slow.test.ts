/**
 * #42593 (@chief 44f97b6e, @cto ec4d8055): a tree whose work was decided away retires WITHOUT preserving, but only
 * on an attested finding for exactly its branch and tip. A tip that moved after the finding refuses and names both
 * shas, and the tree stays.
 *
 * Marked .slow because it shells out to git and does real filesystem work.
 * @reach fs-walk <fixture-only: every repository lives in the mkdtempSync sandbox>
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest"
import { $ } from "bun"
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "fs"
import { safeRemoveSync } from "removely"
import { join, dirname } from "path"
import { tmpdir } from "os"

import { createWorktree, removeWorktree } from "../tools/worktree.ts"

let sandbox: string
let logSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>

async function initRepo(path: string): Promise<void> {
  mkdirSync(path, { recursive: true })
  await $`cd ${path} && git init -q -b main && git config user.email t@t && git config user.name t`.quiet()
  await $`cd ${path} && git config worktree.poolRoot ..`.quiet()
}

async function commitAll(path: string, message: string): Promise<void> {
  await $`cd ${path} && git add -A && git commit -qm ${message}`.quiet()
}

/** A superproject with one submodule and a bare origin; returns the main checkout. */
async function buildSubmoduleMain(): Promise<string> {
  const mainRepo = join(sandbox, "main")
  const subRepo = join(sandbox, "sub")
  await initRepo(subRepo)
  writeFileSync(join(subRepo, "file.txt"), "original\n")
  await commitAll(subRepo, "sub-init")
  await initRepo(mainRepo)
  writeFileSync(join(mainRepo, "README.md"), "main\n")
  await commitAll(mainRepo, "main-init")
  await $`cd ${mainRepo} && git -c protocol.file.allow=always submodule add ${subRepo} vendor/sub`.quiet()
  await commitAll(mainRepo, "add-sub")
  const upstreamRepo = join(sandbox, "origin.git")
  await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
  await $`git -C ${mainRepo} remote add origin ${upstreamRepo}`.quiet()
  await $`git -C ${mainRepo} push -q origin main`.quiet()
  return mainRepo
}

/** A clean tree whose submodule pin exists only in it: the #42001 shape. */
async function pinOnlyTree(mainRepo: string, slot: string): Promise<{ path: string; branch: string; tip: string }> {
  await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false, base: "HEAD" })
  const path = join(dirname(mainRepo), `main-${slot}`)
  const sub = join(path, "vendor/sub")
  writeFileSync(join(sub, "file.txt"), "pinned-only-here\n")
  await $`git -C ${sub} commit -qam ${"pin only here"}`.quiet()
  await commitAll(path, "move the pin")
  const branch = (await $`git -C ${path} symbolic-ref --short HEAD`.text()).trim()
  const tip = (await $`git -C ${path} rev-parse HEAD`.text()).trim()
  return { path, branch, tip }
}

const refsOf = async (repo: string) =>
  await $`git -C ${repo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "wt-drop-decided-"))
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  logSpy.mockRestore()
  errorSpy.mockRestore()
  if (sandbox) safeRemoveSync(sandbox, { within: tmpdir(), allowMissing: true })
}, 20_000)

/** @failure a drop-decided tree could not retire: preserve ran anyway and its custody push was refused
 * @level l2 @consumer #42593 worktree remove --drop-decided @testonly none */
describe("#42593 an attested drop retires without preserving", () => {
  test("the attested branch and tip retire the tree; only a component's own commit keeps a name (48698)", async () => {
    const mainRepo = await buildSubmoduleMain()
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      const tree = await pinOnlyTree(mainRepo, "dropped")
      const mainSub = join(mainRepo, "vendor/sub")
      const subRefsBefore = await refsOf(mainSub)
      const pinned = (await $`git -C ${join(tree.path, "vendor/sub")} rev-parse HEAD`.text()).trim()
      const originBefore = await refsOf(join(sandbox, "origin.git"))

      await removeWorktree("dropped", { discardAttested: { branch: tree.branch, tip: tree.tip } })

      expect(existsSync(tree.path)).toBe(false)
      expect(await refsOf(mainSub)).toBe(`refs/archive/preserve-worktree/${pinned} ${pinned}\n${subRefsBefore}`)
      expect(await refsOf(join(sandbox, "origin.git"))).toBe(originBefore)
      expect((await $`git -C ${mainRepo} for-each-ref refs/archive`.text()).trim()).toBe("")
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("a tip that moved after the finding refuses, names both shas, and keeps the tree", async () => {
    const mainRepo = await buildSubmoduleMain()
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      const tree = await pinOnlyTree(mainRepo, "moved")
      writeFileSync(join(tree.path, "later.txt"), "after the finding\n")
      await commitAll(tree.path, "after the finding")
      const now = (await $`git -C ${tree.path} rev-parse HEAD`.text()).trim()

      const attempt = removeWorktree("moved", { discardAttested: { branch: tree.branch, tip: tree.tip } })
      await expect(attempt).rejects.toThrow(`${tree.branch}@${tree.tip}`)
      await expect(attempt).rejects.toThrow(`${tree.branch}@${now}`)
      expect(existsSync(tree.path)).toBe(true)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("an attested drop never reaches uncommitted work: --force with it refuses and keeps the tree", async () => {
    const mainRepo = await buildSubmoduleMain()
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      const tree = await pinOnlyTree(mainRepo, "forced")
      writeFileSync(join(tree.path, "dirt.txt"), "uncommitted\n")

      const attempt = removeWorktree("forced", { force: true, discardAttested: { branch: tree.branch, tip: tree.tip } })
      await expect(attempt).rejects.toThrow(/would reach past the attested tip; nothing was removed/u)
      expect(existsSync(join(tree.path, "dirt.txt"))).toBe(true)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)
})
