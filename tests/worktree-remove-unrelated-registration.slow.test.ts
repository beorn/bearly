/**
 * #43375: `bun worktree remove <tree> --delete-branch` removes the tree, then runs a repo-wide prune of stale
 * registrations. One unrelated broken registration (an admin dir with no gitdir file) made that prune throw, so the
 * command exited 1 and never deleted the branch it was asked to delete. The prune is housekeeping of other trees:
 * its failures are warnings naming each registration, and this tree's own steps decide the outcome.
 *
 * Marked .slow because it shells out to git and does real filesystem work.
 * @reach fs-walk <fixture-only: every repo and worktree lives in the mkdtempSync sandbox>
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest"
import { $ } from "bun"
import { existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { removeWorktree } from "../tools/worktree.ts"

let sandbox: string
let consoleLogSpy: ReturnType<typeof vi.spyOn>
let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "wt-unrelated-reg-"))
  consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {})
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  consoleLogSpy.mockRestore()
  consoleErrorSpy.mockRestore()
  if (sandbox && existsSync(sandbox)) rmSync(sandbox, { recursive: true, force: true })
}, 20_000)

/** A main repo with a fake origin/main and two branch worktrees, `a` (to remove) and `b` (whose registration breaks). */
async function buildTwoTrees(): Promise<{ mainRepo: string; a: string; b: string }> {
  const mainRepo = join(sandbox, "main")
  mkdirSync(mainRepo, { recursive: true })
  await $`cd ${mainRepo} && git init -q -b main && git config user.email t@t && git config user.name t`.quiet()
  await $`cd ${mainRepo} && git config worktree.poolRoot ..`.quiet()
  writeFileSync(join(mainRepo, "README.md"), "main\n")
  await $`cd ${mainRepo} && git add -A && git commit -qm init`.quiet()
  const origin = join(sandbox, "origin.git")
  await $`git init --bare -q -b main ${origin}`.quiet()
  await $`cd ${mainRepo} && git remote add origin ${origin} && git push -q origin main`.quiet()
  const a = join(sandbox, "main-a")
  const b = join(sandbox, "main-b")
  await $`git -C ${mainRepo} worktree add -q -b task/a ${a} main`.quiet()
  await $`git -C ${mainRepo} worktree add -q -b task/b ${b} main`.quiet()
  return { mainRepo, a, b }
}

async function hasBranch(repo: string, branch: string): Promise<boolean> {
  return (await $`git -C ${repo} show-ref --verify --quiet refs/heads/${branch}`.nothrow().quiet()).exitCode === 0
}

const printed = (): string => [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].flat().join("\n")

describe("#43375 remove beside an unrelated broken registration", () => {
  /** @failure an unrelated stale registration fails the remove and skips --delete-branch
   * @level l2 @consumer bun worktree remove --delete-branch @testonly none */
  test("removes the tree, deletes its branch, and warns about the other registration by path", async () => {
    const { mainRepo, a } = await buildTwoTrees()
    const brokenAdmin = join(mainRepo, ".git", "worktrees", "main-b")
    rmSync(join(brokenAdmin, "gitdir"))
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await expect(removeWorktree(a, { deleteBranch: true })).resolves.toBeUndefined()
    } finally {
      process.chdir(origCwd)
    }
    expect(existsSync(a)).toBe(false)
    expect(await hasBranch(mainRepo, "task/a")).toBe(false)
    // The other tree's registration is named, not swallowed, and left for its owner.
    expect(printed()).toContain(brokenAdmin)
    expect(existsSync(brokenAdmin)).toBe(true)
    expect(await hasBranch(mainRepo, "task/b")).toBe(true)
  }, 60_000)

  /** @failure the tree's own branch delete fails behind 2>/dev/null and the remove still reports success
   * @level l2 @consumer bun worktree remove --delete-branch @testonly none */
  test("a failed delete of the tree's own branch rejects, naming the branch step", async () => {
    const { mainRepo, a } = await buildTwoTrees()
    // A held ref lock makes `git branch -D task/a` fail after the tree itself is gone.
    writeFileSync(join(mainRepo, ".git", "refs", "heads", "task", "a.lock"), "")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await expect(removeWorktree(a, { deleteBranch: true })).rejects.toThrow(/deleting branch task\/a failed/)
    } finally {
      process.chdir(origCwd)
    }
    expect(existsSync(a)).toBe(false)
    expect(await hasBranch(mainRepo, "task/a")).toBe(true)
  }, 60_000)
})
