/**
 * Publication evidence a seat can read without a remote.
 *
 * @failure 2026-12-08: every seat's gitconfig refuses every GitHub URL (ag 52c8ed94b, @cto c491b235), so `bun worktree
 *          create` could not ask any component remote whether its selected commit was published, threw from
 *          `git ls-remote --refs origin` in km/apps/maddoc, and no seat could create a dev worktree.
 * @level    l1
 * @consumer bun worktree create's submodule publication check (checkUnpushedSubmodules)
 * @testonly none
 *
 * Slow: real git repositories in a temp sandbox.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import type { ConsultedRepository } from "git-super/status"
import { pinnedByOriginMain } from "../tools/worktree.ts"

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: GIT_ENV })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} (cwd ${cwd}) failed:\n${result.stderr}`)
  return result.stdout.trim()
}

function commitWith(repo: string, gitlinks: Record<string, string>): string {
  writeFileSync(join(repo, "README.md"), `${Object.keys(gitlinks).join(",")}\n`)
  git(repo, "add", "README.md")
  for (const [path, sha] of Object.entries(gitlinks)) {
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${sha},${path}`)
  }
  git(repo, "commit", "-qm", "c")
  return git(repo, "rev-parse", "HEAD")
}

const sandboxes: string[] = []
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Root pins component `a`, whose pinned tree pins nested `a/b`; the root's origin/main is the pinning commit. */
function fixture(): { root: string; a: string; b: string; components: ConsultedRepository[] } {
  const root = mkdtempSync(join(tmpdir(), "bearly-publication-"))
  sandboxes.push(root)
  git(root, "init", "-q")
  mkdirSync(join(root, "a", "b"), { recursive: true })
  git(join(root, "a", "b"), "init", "-q")
  const b = commitWith(join(root, "a", "b"), {})
  git(join(root, "a"), "init", "-q")
  const a = commitWith(join(root, "a"), { b })
  const top = commitWith(root, { a })
  git(root, "update-ref", "refs/remotes/origin/main", top)
  const components = [{ path: "." }, { path: "a" }, { path: "a/b" }] as unknown as ConsultedRepository[]
  return { root, a, b, components }
}

describe("pinnedByOriginMain — the root's fetched main is publication evidence", () => {
  test("a component and a nested component pinned through the root's origin/main are published", async () => {
    const fx = fixture()
    expect(await pinnedByOriginMain(fx.root, fx.components, "a", fx.a)).toContain(
      "refs/remotes/origin/main, so the root queue published it",
    )
    expect(await pinnedByOriginMain(fx.root, fx.components, "a/b", fx.b)).toContain(fx.b)
  })

  test("a commit the root's origin/main does not pin is no evidence", async () => {
    const fx = fixture()
    expect(await pinnedByOriginMain(fx.root, fx.components, "a/b", fx.a)).toBeUndefined()
  })

  test("a root with no fetched origin/main is no evidence", async () => {
    const fx = fixture()
    git(fx.root, "update-ref", "-d", "refs/remotes/origin/main")
    expect(await pinnedByOriginMain(fx.root, fx.components, "a", fx.a)).toBeUndefined()
  })
})
