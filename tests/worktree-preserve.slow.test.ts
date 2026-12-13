/**
 * Preserve-first guarantee for destructive worktree operations.
 *
 * The plateau gap (L4→L5): `bun worktree create/reset/remove` USED to silently
 * discard a slot's uncommitted work + ahead-of-origin/main commits on the
 * destructive step (`git worktree remove --force`, `-B <slot> origin/main`).
 * On 2026-07-14 `bun worktree create wt2 --allow-dirty` reset-to-origin/main
 * and threw away uncommitted 21102 work — the silvery half lived inside a
 * dirty SUBMODULE, the class of loss the superproject snapshot alone misses.
 *
 * The L5 invariant proved here: NO destructive step ever loses dirty-or-ahead
 * state. Before removing a slot the tooling AUTO-preserves onto the tree's OWN
 * issue branch (#42593, @cto ec4d8055): a snapshot commit built from a temporary
 * index (never `git stash`) advances that branch, local only, in every store that
 * needs it; it prints the branch loudly and continues. It never writes a
 * refs/archive ref and never pushes. A step that would delete that branch
 * (reset --force, remove --delete-branch) or a detached tree REFUSES before any
 * ref write and leaves the tree in place.
 * Fresh creation refuses an orphan slot ref with commits absent from its base;
 * choosing an exact destination does not authorize replacing that ref.
 * Submodule dirt is preserved into the MAIN submodule store, on a branch of the
 * same name, so it survives the per-worktree isolated-store teardown.
 *
 * Marked .slow because it shells out to git and does real filesystem work;
 * included in test:vendor / test:all but excluded from test:fast.
 * @reach fs-walk <fixture-only: buildMain and worktrees use the mkdtempSync sandbox>
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest"
import { $ } from "bun"
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, realpathSync } from "fs"
import { join, dirname } from "path"
import { tmpdir } from "os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { safeRemoveSync } from "removely"
import * as worktreeMechanics from "git-super/worktree"

import {
  createWorktree,
  removeWorktree,
  resetWorktree,
  preserveRemoteRef,
  preserveSlotState,
} from "../tools/worktree.ts"

let sandbox: string
let consoleLogSpy: ReturnType<typeof vi.spyOn>
let consoleErrorSpy: ReturnType<typeof vi.spyOn>

async function initRepo(path: string): Promise<void> {
  mkdirSync(path, { recursive: true })
  await $`cd ${path} && git init -q -b main && git config user.email t@t && git config user.name t`.quiet()
  // These rows assume the sibling layout (<sandbox>/<repo>-<slot>). Since the pool root has one resolver
  // (4a6775fe, @cto ebf2cc43) an undeclared repo falls to HH_WORKTREE_HOME, so the layout is declared here.
  await $`cd ${path} && git config worktree.poolRoot ..`.quiet()
}

async function commitAll(path: string, message: string): Promise<void> {
  await $`cd ${path} && git add -A && git commit -qm ${message}`.quiet()
}

/** #44468: the preserve log lives in the main worktree's .cache, never the git common dir (read-only shared main). */
function preserveLog(mainRepo: string): string {
  return join(mainRepo, ".cache", "worktree-preserve.log")
}

/** Build a superproject with a fake origin/main. Returns { mainRepo }. */
async function buildMain(): Promise<string> {
  const mainRepo = join(sandbox, "main")
  await initRepo(mainRepo)
  writeFileSync(join(mainRepo, "README.md"), "main\n")
  await commitAll(mainRepo, "main-init")
  const upstreamRepo = join(sandbox, "origin.git")
  await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
  await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()
  return mainRepo
}

async function buildSubmoduleMain(nested = false): Promise<string> {
  const mainRepo = join(sandbox, "main")
  const subRepo = join(sandbox, "sub")
  await initRepo(subRepo)
  writeFileSync(join(subRepo, "file.txt"), "original\n")
  await commitAll(subRepo, "sub-init")
  if (nested) {
    const leafRepo = join(sandbox, "leaf")
    await initRepo(leafRepo)
    writeFileSync(join(leafRepo, "file.txt"), "original\n")
    await commitAll(leafRepo, "leaf-init")
    await $`cd ${subRepo} && git -c protocol.file.allow=always submodule add ${leafRepo} apps/maddoc`.quiet()
    await commitAll(subRepo, "add-leaf")
  }
  await initRepo(mainRepo)
  writeFileSync(join(mainRepo, "README.md"), "main\n")
  await commitAll(mainRepo, "main-init")
  await $`cd ${mainRepo} && git -c protocol.file.allow=always submodule add ${subRepo} vendor/sub`.quiet()
  await commitAll(mainRepo, "add-sub")
  if (nested) await $`cd ${mainRepo} && git -c protocol.file.allow=always submodule update --init --recursive`.quiet()
  const upstreamRepo = join(sandbox, "origin.git")
  await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
  await $`git -C ${mainRepo} remote add origin ${upstreamRepo}`.quiet()
  await $`git -C ${mainRepo} push -q origin main`.quiet()
  return mainRepo
}

/** Every ref under refs/archive in a repo (main, submodule or origin). #42593: preserve never writes one. */
async function archiveRefs(repo: string): Promise<string[]> {
  const res = await $`git -C ${repo} for-each-ref --format=${"%(refname)"} refs/archive`.nothrow().quiet()
  if (res.exitCode !== 0) throw new Error(`cannot list refs/archive in ${repo}: ${res.stderr.toString()}`)
  return res.stdout.toString().trim().split("\n").filter(Boolean)
}

/** No refs/archive ref in any of these repositories. */
async function expectNoArchive(...repos: string[]): Promise<void> {
  for (const repo of repos) expect(await archiveRefs(repo), repo).toEqual([])
}

/** Every ref and its tip in a repo: the "nothing written / nothing pushed" witness. */
async function allRefs(repo: string): Promise<string> {
  return await $`git -C ${repo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()
}

/** The tip of a local branch, or null when that branch is absent. */
async function branchTip(repo: string, branch: string): Promise<string | null> {
  const res = await $`git -C ${repo} rev-parse --verify --quiet ${`refs/heads/${branch}^{commit}`}`.nothrow().quiet()
  if (res.exitCode === 0) return res.stdout.toString().trim()
  if (res.exitCode === 1) return null
  throw new Error(`cannot read refs/heads/${branch} in ${repo}: ${res.stderr.toString()}`)
}

/** The branch a worktree's root is attached to. */
async function attachedBranch(worktreePath: string): Promise<string> {
  return (await $`git -C ${worktreePath} symbolic-ref --short HEAD`.text()).trim()
}

/** Did any console.log line print this custody branch? (loud-print proof) */
function loggedBranch(branch: string): boolean {
  return consoleLogSpy.mock.calls.some((call: unknown[]) =>
    call
      .map((a: unknown) => String(a))
      .join(" ")
      .includes(`refs/heads/${branch}`),
  )
}

/** The refusal a step that deletes the tree's own branch gives over unsaved work (#42593). */
const DELETES_BRANCH_REFUSAL = "this step would delete that branch; no refs written"

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "wt-preserve-"))
  consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {})
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  consoleLogSpy.mockRestore()
  consoleErrorSpy.mockRestore()
  if (sandbox && existsSync(sandbox)) rmSync(sandbox, { recursive: true, force: true })
}, 20_000)

describe("worktree preserve-first (L5): destructive ops never discard", () => {
  /** @failure 30814: a dirty environment close archives bytes instead of advancing its real issue branch.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected destination publishes staged and working state on the real branch", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "staged\n")
      await $`git -C ${worktreePath} add README.md`.quiet()
      writeFileSync(join(worktreePath, "README.md"), "working\n")
      const selected: Array<{ path: string; head: string; needsPreserve: boolean }> = []
      const result = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async (repositories) => {
          selected.push(...repositories)
          return new Map([
            [
              ".",
              {
                kind: "branch" as const,
                ref: `refs/heads/${slot}`,
                remote: "origin",
                expectedLocal: head,
                expectedRemote: null,
              },
            ],
          ])
        },
      })
      expect(selected).toMatchObject([{ path: ".", head, needsPreserve: true }])
      expect(result).toMatchObject({ preserved: true, ref: `refs/heads/${slot}` })
      expect(await $`git -C ${join(sandbox, "origin.git")} show ${`refs/heads/${slot}:README.md`}`.text()).toBe(
        "working\n",
      )
      expect(await $`git -C ${join(sandbox, "origin.git")} show ${`refs/heads/${slot}^2:README.md`}`.text()).toBe(
        "staged\n",
      )
      expect(await archiveRefs(mainRepo)).toEqual([])
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("working\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 33552: env close's early preserve check writes a snapshot, ref, push or log line, or disagrees with the
   * real run's validation. @level l2 @consumer yrd env close through tools/worktree.ts preserve --check @testonly none */
  test("validateOnly runs the same validation, says checked, and writes nothing", async () => {
    const mainRepo = await buildMain()
    const slot = "wt8"
    const worktreePath = join(sandbox, "main-wt8")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "working\n")
      const origin = join(sandbox, "origin.git")
      const state = async () =>
        JSON.stringify({
          main: await $`git -C ${mainRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text(),
          origin: await $`git -C ${origin} for-each-ref --format=${"%(refname) %(objectname)"}`.text(),
          status: await $`git -C ${worktreePath} status --porcelain --untracked-files=all`.text(),
          log: existsSync(preserveLog(mainRepo)),
        })
      const destination = (ref: string) => async () =>
        new Map([[".", { kind: "branch" as const, ref, remote: "origin", expectedLocal: head, expectedRemote: null }]])
      const before = await state()
      const passing = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        validateOnly: true,
        selectDestinations: destination(`refs/heads/${slot}`),
      })
      expect(passing).toMatchObject({ preserved: false, checked: true, reason: "dirty", submodules: [] })
      expect(passing.ref).toBeUndefined()
      expect(await state()).toBe(before)
      // A destination the real run would refuse (not the attached branch) refuses the check with the same message.
      const refusal = /preserve: \. is attached to refs\/heads\/wt8, expected refs\/heads\/other; no refs written/u
      await expect(
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          validateOnly: true,
          selectDestinations: destination("refs/heads/other"),
        }),
      ).rejects.toThrow(refusal)
      expect(await state()).toBe(before)
      await expect(
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: destination("refs/heads/other"),
        }),
      ).rejects.toThrow(refusal)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: a missing later-store destination can leave an earlier store's ref mutated.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected destinations preflight every required store before any branch write", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { base: "HEAD", install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "vendor/sub/file.txt"), "child dirt\n")
      const rootBefore = await $`git -C ${mainRepo} show-ref`.text()
      await expect(
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: async () => new Map(),
        }),
      ).rejects.toThrow(/destination/u)
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(rootBefore)
      expect(readFileSync(join(worktreePath, "vendor/sub/file.txt"), "utf8")).toBe("child dirt\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: a known-incompatible later root destination is checked only after an earlier child publishes.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected destinations reject later incompatible ancestry before child publication", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { base: "HEAD", install: false, direnv: false, hooks: false })
      const child = join(worktreePath, "vendor/sub")
      await $`git -C ${child} switch -q -c task/issue`.quiet()
      writeFileSync(join(child, "file.txt"), "child dirt before later refusal\n")
      const childRemote = join(sandbox, "sub")
      const rootHead = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      const unrelated = (
        await $`git -C ${mainRepo} -c user.name=t -c user.email=t@t commit-tree HEAD^{tree} -m unrelated`.text()
      ).trim()
      await $`git -C ${mainRepo} push -q origin ${`${unrelated}:refs/heads/${slot}`}`.quiet()
      await expect(
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: async () =>
            new Map([
              [
                ".",
                {
                  kind: "branch",
                  ref: `refs/heads/${slot}`,
                  remote: "origin",
                  expectedLocal: rootHead,
                  expectedRemote: unrelated,
                },
              ],
              [
                "vendor/sub",
                {
                  kind: "branch",
                  ref: "refs/heads/task/issue",
                  remote: "origin",
                  expectedLocal: null,
                  expectedRemote: null,
                },
              ],
            ]),
        }),
      ).rejects.toThrow(/remote destination.*not an ancestor/u)
      expect((await $`git -C ${join(sandbox, "origin.git")} rev-parse refs/heads/${slot}`.text()).trim()).toBe(
        unrelated,
      )
      expect((await $`git -C ${childRemote} show-ref --heads task/issue`.nothrow().quiet()).exitCode).not.toBe(0)
      expect(
        (await $`git -C ${join(mainRepo, "vendor/sub")} show-ref --heads task/issue`.nothrow().quiet()).exitCode,
      ).not.toBe(0)
      expect(readFileSync(join(child, "file.txt"), "utf8")).toBe("child dirt before later refusal\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: a root branch can outlive removal while its child object and parent gitlink do not.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected child and parent branches retain the child graph and overridden pin", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { base: "HEAD", install: false, direnv: false, hooks: false })
      const child = join(worktreePath, "vendor/sub")
      await $`git -C ${child} switch -q -c task/issue`.quiet()
      const childHead = (await $`git -C ${child} rev-parse HEAD`.text()).trim()
      const rootHead = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(child, "file.txt"), "child staged\n")
      await $`git -C ${child} add file.txt`.quiet()
      writeFileSync(join(child, "file.txt"), "child working\n")
      const result = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async (repositories) => {
          expect(repositories.map((repo) => [repo.path, repo.needsPreserve])).toEqual([
            [".", true],
            ["vendor/sub", true],
          ])
          return new Map([
            [
              ".",
              {
                kind: "branch",
                ref: `refs/heads/${slot}`,
                remote: "origin",
                expectedLocal: rootHead,
                expectedRemote: null,
              },
            ],
            [
              "vendor/sub",
              {
                kind: "branch",
                ref: "refs/heads/task/issue",
                remote: "origin",
                expectedLocal: null,
                expectedRemote: null,
              },
            ],
          ])
        },
      })
      expect(result.ref).toBe(`refs/heads/${slot}`)
      expect(result.submodules).toHaveLength(1)
      const saved = result.submodules[0]!.sha
      expect(saved).not.toBe(childHead)
      const childRemote = join(sandbox, "sub")
      expect(await $`git -C ${childRemote} show refs/heads/task/issue:file.txt`.text()).toBe("child working\n")
      expect(await $`git -C ${childRemote} show refs/heads/task/issue^2:file.txt`.text()).toBe("child staged\n")
      expect(
        (await $`git -C ${childRemote} merge-base --is-ancestor ${childHead} ${saved}`.nothrow().quiet()).exitCode,
      ).toBe(0)
      const parentRemote = join(sandbox, "origin.git")
      expect(await $`git -C ${parentRemote} ls-tree refs/heads/${slot} vendor/sub`.text()).toContain(saved)
      expect(await archiveRefs(mainRepo)).toEqual([])
      expect(await archiveRefs(join(mainRepo, "vendor/sub"))).toEqual([])
      expect(readFileSync(join(child, "file.txt"), "utf8")).toBe("child working\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: remote acceptance followed by a local CAS failure can hide saved bytes and claim success.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected branch keeps remote custody when local CAS refuses and reuses it on retry", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      const file = join(worktreePath, "README.md")
      const staged = "staged survives CAS refusal\n"
      const working = "working survives CAS refusal\n"
      writeFileSync(file, staged)
      await $`git -C ${worktreePath} add README.md`.quiet()
      writeFileSync(file, working)
      const common = (await $`git -C ${mainRepo} rev-parse --path-format=absolute --git-common-dir`.text()).trim()
      const hook = join(common, "hooks/reference-transaction")
      writeFileSync(
        hook,
        '#!/usr/bin/env bun\nif (process.argv[2] === "prepared" && (await Bun.stdin.text()).includes("refs/heads/wt7")) process.exit(1)\n',
      )
      chmodSync(hook, 0o755)
      const preserve = (expectedRemote: string | null, expectedLocal = head) =>
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: async () =>
            new Map([
              [
                ".",
                {
                  kind: "branch",
                  ref: `refs/heads/${slot}`,
                  remote: "origin",
                  expectedLocal,
                  expectedRemote,
                },
              ],
            ]),
        })
      await expect(preserve(null)).rejects.toThrow(/update-ref.*refs\/heads\/wt7/u)
      expect((await $`git -C ${mainRepo} rev-parse refs/heads/${slot}`.text()).trim()).toBe(head)
      const remote = join(sandbox, "origin.git")
      expect(await $`git -C ${remote} show refs/heads/${slot}:README.md`.text()).toBe("working survives CAS refusal\n")
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("working survives CAS refusal\n")
      const saved = (await $`git -C ${remote} rev-parse refs/heads/${slot}`.text()).trim()
      expect(await $`git -C ${remote} show refs/heads/${slot}^2:README.md`.text()).toBe(staged)
      rmSync(hook)

      writeFileSync(file, "staged changed since publication\n")
      await $`git -C ${worktreePath} add README.md`.quiet()
      writeFileSync(file, working)
      await expect(preserve(saved)).rejects.toThrow("does not match the current worktree and index")
      expect(await branchTip(remote, slot)).toBe(saved)
      expect(await branchTip(mainRepo, slot)).toBe(head)

      writeFileSync(file, staged)
      await $`git -C ${worktreePath} add README.md`.quiet()
      writeFileSync(file, working)
      expect(await preserve(saved)).toMatchObject({ preserved: true, sha: saved })
      expect(await branchTip(mainRepo, slot)).toBe(saved)
      expect(await branchTip(remote, slot)).toBe(saved)
      expect(await preserve(saved, saved)).toMatchObject({ preserved: true, sha: saved })
      expect(await branchTip(remote, slot)).toBe(saved)

      writeFileSync(file, "staged after publication\n")
      await $`git -C ${worktreePath} add README.md`.quiet()
      writeFileSync(file, "working after publication\n")
      const next = await preserve(saved, saved)
      expect(next.preserved).toBe(true)
      expect(await $`git -C ${remote} rev-parse refs/heads/${slot}^1`.text()).toBe(`${saved}\n`)
      expect(await $`git -C ${remote} show refs/heads/${slot}:README.md`.text()).toBe("working after publication\n")
      expect(await $`git -C ${remote} show refs/heads/${slot}^2:README.md`.text()).toBe("staged after publication\n")
      expect(await archiveRefs(mainRepo)).toEqual([])
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: Git writes a selected local branch then exits nonzero, omitting completed custody from failure.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected branch failure reports a local ref written before Git returned failure", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const originalCwd = process.cwd()
    const originalPath = process.env.PATH
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "saved despite git failure\n")
      const git = Bun.which("git")
      if (!git) throw new Error("fixture requires git on PATH")
      const bin = join(sandbox, "git-bin")
      mkdirSync(bin)
      writeFileSync(
        join(bin, "git"),
        `#!/usr/bin/env bun
const args = process.argv.slice(2)
const result = Bun.spawnSync([${JSON.stringify(git)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
if (result.exitCode === 0 && args[1] === ${JSON.stringify(mainRepo)} && args.includes("update-ref") && args.includes("refs/heads/wt7")) process.exit(1)
process.exit(result.exitCode)
`,
      )
      chmodSync(join(bin, "git"), 0o755)
      process.env.PATH = bin + ":" + originalPath
      let failure: unknown
      try {
        await preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: async () =>
            new Map([
              [
                ".",
                {
                  kind: "branch",
                  ref: `refs/heads/${slot}`,
                  remote: "origin",
                  expectedLocal: head,
                  expectedRemote: null,
                },
              ],
            ]),
        })
      } catch (cause) {
        failure = cause
      }
      expect(failure).toBeInstanceOf(Error)
      const saved = (await $`git -C ${mainRepo} rev-parse refs/heads/${slot}`.text()).trim()
      expect(saved).not.toBe(head)
      expect((failure as Error).message).toContain(`${mainRepo}:refs/heads/${slot}@${saved}`)
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("saved despite git failure\n")
    } finally {
      process.env.PATH = originalPath
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: a changed remote after accepted publication is mistaken for durable custody.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected branch rejects a changed independent remote readback", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "working before readback race\n")
      const remote = join(sandbox, "origin.git")
      const hook = join(remote, "hooks/post-receive")
      writeFileSync(
        hook,
        `#!/usr/bin/env bun\nBun.spawnSync(["git", "update-ref", "refs/heads/wt7", ${JSON.stringify(head)}], { cwd: ${JSON.stringify(remote)} })\n`,
      )
      chmodSync(hook, 0o755)
      await expect(
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: async () =>
            new Map([
              [
                ".",
                {
                  kind: "branch",
                  ref: `refs/heads/${slot}`,
                  remote: "origin",
                  expectedLocal: head,
                  expectedRemote: null,
                },
              ],
            ]),
        }),
      ).rejects.toThrow(/readback|publication/u)
      expect((await $`git -C ${mainRepo} rev-parse refs/heads/${slot}`.text()).trim()).toBe(head)
      expect((await $`git -C ${remote} rev-parse refs/heads/${slot}`.text()).trim()).toBe(head)
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("working before readback race\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: an arbitrary primary ref containing a clean off-target child hides required child and parent custody.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected destinations keep a clean off-target child even when another primary ref contains it", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { base: "HEAD", install: false, direnv: false, hooks: false })
      const child = join(worktreePath, "vendor/sub")
      const primary = join(mainRepo, "vendor/sub")
      await $`git -C ${child} switch -q -c task/issue`.quiet()
      writeFileSync(join(child, "file.txt"), "clean off target child\n")
      await commitAll(child, "child off target")
      const childHead = (await $`git -C ${child} rev-parse HEAD`.text()).trim()
      await $`git -C ${primary} fetch -q ${child} ${childHead}`.quiet()
      await $`git -C ${primary} update-ref refs/heads/unrelated ${childHead}`.quiet()
      const rootHead = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      const result = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async (repositories) => {
          expect(repositories.map((repo) => [repo.path, repo.needsPreserve])).toEqual([
            [".", true],
            ["vendor/sub", true],
          ])
          return new Map([
            [
              ".",
              {
                kind: "branch",
                ref: `refs/heads/${slot}`,
                remote: "origin",
                expectedLocal: rootHead,
                expectedRemote: null,
              },
            ],
            [
              "vendor/sub",
              {
                kind: "branch",
                ref: "refs/heads/task/issue",
                remote: "origin",
                expectedLocal: null,
                expectedRemote: null,
              },
            ],
          ])
        },
      })
      expect(result.submodules[0]).toMatchObject({ path: "vendor/sub", ref: "refs/heads/task/issue", sha: childHead })
      expect(await $`git -C ${join(sandbox, "origin.git")} ls-tree refs/heads/${slot} vendor/sub`.text()).toContain(
        childHead,
      )
      expect((await $`git -C ${join(sandbox, "sub")} rev-parse refs/heads/task/issue`.text()).trim()).toBe(childHead)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: a clean no-op skips caller authority checks or accepts a target changed during selection.
   * hh #43515 (@cto ba71413e): a fast-forward is now accepted and named, so the change here diverges (no parent).
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected clean no-op still calls policy and refuses a diverged default target", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const refsBefore = await $`git -C ${mainRepo} show-ref`.text()
      let called = false
      const newer = (
        await $`git -C ${mainRepo} -c user.name=t -c user.email=t@t commit-tree HEAD^{tree} -m diverged`.text()
      ).trim()
      await expect(
        preserveSlotState(worktreePath, slot, mainRepo, {
          quiet: true,
          selectDestinations: async (repositories) => {
            called = true
            expect(repositories).toMatchObject([{ path: ".", needsPreserve: false }])
            await $`git -C ${mainRepo} update-ref refs/remotes/origin/main ${newer}`.quiet()
            return new Map()
          },
        }),
      ).rejects.toThrow(/default target.*changed/u)
      expect(called).toBe(true)
      expect(await $`git -C ${mainRepo} show-ref`.text()).not.toBe(refsBefore)
      expect(await archiveRefs(mainRepo)).toEqual([])
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)
  /**
   * @failure 29073: the `preserve` CLI verb is the ONE preserve across a process boundary — the way
   *          yrd's `env close --preserve` reaches it without a workspace dependency (a workspace dep
   *          on bearly from yrd's own workspace stopped the whole queue). It must speak a machine
   *          receipt on stdout and exit NON-ZERO when it preserves nothing, so a caller never reads a
   *          no-op as success; a caller reads the receipt, not the exit code.
   * @level l2 @consumer yrd env close --preserve (subprocess) @testonly none
   */
  test("the preserve CLI verb emits a JSON receipt and exits non-zero when there is nothing to preserve (29073)", async () => {
    const mainRepo = await buildMain()
    const destination = join(sandbox, "candidate")
    // #42593: preserve keeps work on the tree's own issue branch, so the tree is attached to one.
    const branch = "task/candidate"
    await $`git -C ${mainRepo} worktree add -q -b ${branch} ${destination} HEAD`.quiet()
    const headBefore = (await $`git -C ${destination} rev-parse HEAD`.text()).trim()
    const originBefore = await allRefs(join(sandbox, "origin.git"))
    const cli = fileURLToPath(new URL("../tools/worktree.ts", import.meta.url))

    const clean = spawnSync("bun", [cli, "preserve", destination, "--json"], {
      cwd: mainRepo,
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(clean.status, `${clean.stdout}\n${clean.stderr}`).toBe(3)
    expect(JSON.parse(clean.stdout.trim())).toMatchObject({
      schema: "bearly-worktree-preserve/1",
      preserved: false,
      ref: null,
      sha: null,
      submodules: [],
    })
    expect(clean.stderr).toContain("nothing preserved")
    expect(await branchTip(mainRepo, branch)).toBe(headBefore)

    // A path staged at A, then edited to B in the working tree: the receipt must carry the
    // staged-index commit additively (cto plan pin 3) and BOTH versions stay recoverable —
    // B at <branch>:dirt.txt, A at <branch>^2:dirt.txt.
    writeFileSync(join(destination, "dirt.txt"), "preserved across the CLI boundary\n")
    await $`git -C ${destination} add dirt.txt`.quiet()
    writeFileSync(join(destination, "dirt.txt"), "the working-tree version\n")
    // A failed log append warns without making the saved branch unusable or corrupting its receipt (#43504).
    mkdirSync(preserveLog(mainRepo), { recursive: true })
    const dirty = spawnSync("bun", [cli, "preserve", destination, "--json"], {
      cwd: mainRepo,
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(dirty.status, `${dirty.stdout}\n${dirty.stderr}`).toBe(0)
    const receipt = JSON.parse(dirty.stdout.trim()) as { ref: string; sha: string; index?: string }
    expect(dirty.stderr).toContain("preserve: could not append durable log line")
    expect(receipt).toMatchObject({
      schema: "bearly-worktree-preserve/1",
      preserved: true,
      reason: "dirty",
      ref: `refs/heads/${branch}`,
      submodules: [],
    })
    expect(receipt.index, "the receipt carries the staged-index commit additively (cto plan pin 3)").toMatch(
      /^[0-9a-f]{40}$/u,
    )
    expect(await branchTip(mainRepo, branch)).toBe(receipt.sha)
    expect((await $`git -C ${mainRepo} rev-parse ${`${branch}^`}`.text()).trim()).toBe(headBefore)
    expect((await $`git -C ${mainRepo} show ${`${branch}:dirt.txt`}`.text()).trim()).toBe("the working-tree version")
    expect((await $`git -C ${mainRepo} show ${`${branch}^2:dirt.txt`}`.text()).trim()).toBe(
      "preserved across the CLI boundary",
    )
    await expectNoArchive(mainRepo, join(sandbox, "origin.git"))
    expect(await allRefs(join(sandbox, "origin.git"))).toBe(originBefore)
  })

  /** @failure 30715: a slot whose only change is a STAGED gitlink read as clean (the staged check ran only under a
   *   declared exclusion), so `env close --preserve` went on to a removal that refused that same change
   * @level l2 @consumer yrd env close --preserve, through the preserve CLI @testonly none */
  test("the preserve CLI preserves a slot whose only change is a staged gitlink (30715)", async () => {
    const mainRepo = await buildSubmoduleMain()
    const destination = join(sandbox, "candidate")
    const branch = "task/candidate"
    await $`git -C ${mainRepo} worktree add -q -b ${branch} ${destination} HEAD`.quiet()
    await $`git -C ${destination} -c protocol.file.allow=always submodule update --init vendor/sub`.quiet()
    const component = join(sandbox, "sub")
    writeFileSync(join(component, "file.txt"), "next fixture pin\n")
    await commitAll(component, "next fixture pin")
    const pin = (await $`git -C ${component} rev-parse HEAD`.text()).trim()
    // The pin is published and already in the primary store, so the child itself holds nothing unique.
    await $`git -C ${join(mainRepo, "vendor/sub")} fetch -q origin`.quiet()
    await $`git -C ${join(destination, "vendor/sub")} fetch -q origin`.quiet()
    await $`git -C ${join(destination, "vendor/sub")} checkout -q --detach ${pin}`.quiet()
    await $`git -C ${destination} add vendor/sub`.quiet()
    expect((await $`git -C ${destination} status --porcelain`.text()).trim()).toBe("M  vendor/sub")
    const cli = fileURLToPath(new URL("../tools/worktree.ts", import.meta.url))

    const run = spawnSync("bun", [cli, "preserve", destination, "--json"], {
      cwd: mainRepo,
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0)
    const receipt = JSON.parse(run.stdout.trim()) as { preserved: boolean; ref: string; sha: string }
    expect(receipt).toMatchObject({
      schema: "bearly-worktree-preserve/1",
      preserved: true,
      reason: "dirty",
      ref: `refs/heads/${branch}`,
    })
    expect(await branchTip(mainRepo, branch)).toBe(receipt.sha)
    expect(await $`git -C ${mainRepo} ls-tree ${branch} -- vendor/sub`.text()).toContain(pin)
    await expectNoArchive(mainRepo, join(mainRepo, "vendor/sub"))
  })

  /** @failure reset forwards exclusions to removal but reopens the private reference or initializes its replacement (27058 AC3/AC5)
   * @level l2 @consumer Bearly reset recreation @testonly none */
  test("reset recreation leaves the excluded checkout empty and its common store unchanged", async () => {
    const mainRepo = await buildSubmoduleMain()
    const destination = join(sandbox, "candidate")
    const privateStore = join(mainRepo, ".git/modules/vendor/sub")
    const head = readFileSync(join(privateStore, "HEAD"))
    const config = readFileSync(join(privateStore, "config"))
    const created = spawnSync(
      "bun",
      [
        fileURLToPath(new URL("../tools/worktree.ts", import.meta.url)),
        "create",
        "wt5",
        "--base",
        "HEAD",
        "--destination",
        destination,
        "--no-install",
        "--no-direnv",
        "--no-hooks",
        "--exclude-submodule",
        "vendor/sub",
      ],
      { cwd: mainRepo, encoding: "utf8", timeout: 20_000 },
    )
    expect(created.status, `${created.stdout}\n${created.stderr}`).toBe(0)
    expect(created.stdout).toContain("vendor/sub: skipped by declaration")
    expect(existsSync(join(destination, "vendor/sub/.git"))).toBe(false)
    expect(readFileSync(join(privateStore, "HEAD"))).toEqual(head)
    expect(readFileSync(join(privateStore, "config"))).toEqual(config)
    expect(await $`git -C ${destination} ls-tree HEAD -- vendor/sub`.text()).toBe(
      await $`git -C ${mainRepo} ls-tree HEAD -- vendor/sub`.text(),
    )
    const mainHead = (await $`git -C ${mainRepo} rev-parse HEAD`.text()).trim()
    const previousCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await resetWorktree("wt5", {
        destination,
        force: true,
        install: false,
        direnv: false,
        hooks: false,
        excludedSubmodules: ["vendor/sub"],
      })
      expect(existsSync(destination)).toBe(true)
      expect(existsSync(join(destination, "vendor/sub/.git"))).toBe(false)
      expect((await $`git -C ${destination} rev-parse HEAD`.text()).trim()).toBe(mainHead)
      expect(readFileSync(join(privateStore, "HEAD"))).toEqual(head)
      expect(readFileSync(join(privateStore, "config"))).toEqual(config)
      expect(consoleLogSpy.mock.calls.flat().join("\n")).toContain("skipped by declaration")
    } finally {
      process.chdir(previousCwd)
    }
  })

  /** @failure selected preservation probes a private checkout or loses its staged parent gitlink metadata (27058 AC3/AC5)
   * @level l2 @consumer Bearly preservation snapshots @testonly none */
  test("preserves staged private gitlink metadata while skipping the empty checkout", async () => {
    const mainRepo = await buildSubmoduleMain()
    const destination = join(sandbox, "candidate")
    // #42593: preserve keeps work on the tree's own issue branch, so the tree is attached to one.
    const branch = "task/candidate"
    await $`git -C ${mainRepo} worktree add -q -b ${branch} ${destination} HEAD`.quiet()
    const headBefore = (await $`git -C ${destination} rev-parse HEAD`.text()).trim()
    const component = join(sandbox, "sub")
    writeFileSync(join(component, "file.txt"), "next fixture pin\n")
    await commitAll(component, "next fixture pin")
    const pin = (await $`git -C ${component} rev-parse HEAD`.text()).trim()
    await $`git -C ${destination} update-index --cacheinfo ${`160000,${pin},vendor/sub`}`.quiet()
    writeFileSync(join(destination, "README.md"), "preserved root dirt\n")
    const privateStore = join(mainRepo, ".git/modules/vendor/sub")
    const head = readFileSync(join(privateStore, "HEAD"))
    const config = readFileSync(join(privateStore, "config"))
    const index = readFileSync(join(mainRepo, ".git/worktrees/candidate/index"))
    const result = await preserveSlotState(destination, "wt5", mainRepo, {
      label: "private-parent-metadata",
      includeAhead: false,
      excludedSubmodules: ["vendor/sub"],
    })
    expect(result.preserved).toBe(true)
    expect(result.submodules).toEqual([])
    expect(result.notCompared).toContainEqual(
      expect.objectContaining({
        path: "vendor/sub",
        reason: "excluded",
        message: expect.stringContaining("nothing to preserve in the checkout"),
        exclusion: expect.objectContaining({ classification: "declared", checkout: "empty" }),
      }),
    )
    expect(JSON.stringify(result)).toContain("vendor/sub")
    expect(consoleLogSpy.mock.calls.flat().join("\n")).toContain("skipped by declaration")
    expect(result.ref).toBe(`refs/heads/${branch}`)
    expect(await branchTip(mainRepo, branch)).toBe(result.sha)
    expect((await $`git -C ${mainRepo} rev-parse ${`${branch}^`}`.text()).trim()).toBe(headBefore)
    expect((await $`git -C ${mainRepo} show ${`${branch}:README.md`}`.text()).trim()).toBe("preserved root dirt")
    expect(await $`git -C ${mainRepo} ls-tree ${branch} -- vendor/sub`.text()).toContain(pin)
    await expectNoArchive(mainRepo, privateStore)
    expect(readFileSync(join(mainRepo, ".git/worktrees/candidate/index"))).toEqual(index)
    expect(readFileSync(join(privateStore, "HEAD"))).toEqual(head)
    expect(readFileSync(join(privateStore, "config"))).toEqual(config)
    expect(existsSync(join(destination, "vendor/sub/.git"))).toBe(false)
  })

  /** @failure blanket uninitialized admission rejects a declared empty private checkout (27058 AC3/AC5)
   * @level l2 @consumer Bearly removal admission @testonly none */
  test("admits an excluded empty checkout without changing its common store or registration", async () => {
    const mainRepo = await buildSubmoduleMain()
    const destination = join(sandbox, "candidate")
    await $`git -C ${mainRepo} worktree add --detach ${destination} HEAD`.quiet()
    const privateStore = join(mainRepo, ".git/modules/vendor/sub")
    const head = readFileSync(join(privateStore, "HEAD"))
    const config = readFileSync(join(privateStore, "config"))
    const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()
    const refs = await $`git -C ${mainRepo} show-ref`.text()
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      // An empty uninitialized checkout holds nothing, so it is admitted even without the
      // exclusion and named as such (30563); the store and registration still stay untouched.
      await expect(removeWorktree(destination, { force: true, admitOnly: true })).resolves.toBeUndefined()
      expect(consoleLogSpy.mock.calls.flat().join("\n")).toContain(
        "vendor/sub: uninitialized and holds nothing; nothing to classify",
      )
      const selected = {
        force: true,
        admitOnly: true,
        excludedSubmodules: ["vendor/sub"],
      }
      await expect(removeWorktree(destination, selected)).resolves.toBeUndefined()
      // Library and pure-parser checks do not prove the native CLI resolves the same mechanics owner.
      const cli = spawnSync(
        "bun",
        [
          fileURLToPath(new URL("../tools/worktree.ts", import.meta.url)),
          "remove",
          destination,
          "--admit",
          "--force",
          "--exclude-submodule",
          "vendor/sub",
        ],
        { cwd: mainRepo, encoding: "utf8", timeout: 20_000 },
      )
      expect(cli.status, `${cli.stdout}\n${cli.stderr}`).toBe(0)
      expect(cli.stdout).toContain("skipped by declaration")
      expect(cli.stdout).toContain("vendor/sub")
      expect(readFileSync(join(privateStore, "HEAD"))).toEqual(head)
      expect(readFileSync(join(privateStore, "config"))).toEqual(config)
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      expect(existsSync(destination)).toBe(true)
    } finally {
      process.chdir(originalCwd)
    }
  })

  /** @failure removal admission accepts incomplete or unfamiliar inspection reasons (27058 AC3/AC5)
   * @level l2 @consumer Bearly removal admission @testonly none */
  test.each(["removed", "unreadable", "inconsistent", "future-reason"])(
    "refuses %s inspection before classifying repositories",
    async (reason) => {
      const mainRepo = await buildMain()
      const destination = join(sandbox, "candidate")
      await $`git -C ${mainRepo} worktree add --detach ${destination} HEAD`.quiet()
      const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()
      const refs = await $`git -C ${mainRepo} show-ref`.text()
      const mechanics = worktreeMechanics.createLocalGitWorktreeStore({ repo: mainRepo })
      const factory = vi.spyOn(worktreeMechanics, "createLocalGitWorktreeStore").mockReturnValue({
        ...mechanics,
        inspectRemoval: vi.fn().mockResolvedValue({
          notCompared: [{ path: "vendor/private", reason, message: "parent identity is unresolved" }],
          // If admission continues, either later classification produces the wrong refusal.
          consultedRepositories: [{ path: ".", root: join(destination, "must-not-be-probed") }],
          uninitializedSubmodules: ["included/missing"],
        }),
      })
      const originalCwd = process.cwd()
      try {
        process.chdir(mainRepo)
        await expect(
          removeWorktree(destination, { force: true, admitOnly: true, excludedSubmodules: ["vendor/private"] }),
        ).rejects.toThrow(`incomplete removal inspection: vendor/private (${reason}): parent identity is unresolved`)
        expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
        expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
        expect(existsSync(destination)).toBe(true)
      } finally {
        process.chdir(originalCwd)
        factory.mockRestore()
      }
    },
  )

  /** @failure a later transfer failure hides its cause or the recovery refs already saved, or removes the source
   * @level l2 @consumer #27037 partial preservation failure @testonly none
   * #42593: the custody write is a local update-ref of the tree's issue branch in each primary store, leaf first.
   * "before" fails the parent's write before it lands; "after" fails it after it lands. The archive-only phases
   * (a write into the source store, a publication push, its remote readback) no longer exist. */
  test.each(["before", "after"] as const)(
    "a recovery write failing %s names the failure and retained recovery",
    async (phase) => {
      const mainRepo = await buildSubmoduleMain(true)
      const originalCwd = process.cwd()
      const originalPath = process.env.PATH
      const worktreePath = join(sandbox, "main-wt5")
      const primaryParent = join(mainRepo, "vendor/sub")
      const primaryLeaf = join(primaryParent, "apps/maddoc")
      const branch = "wt5"
      const branchRef = `refs/heads/${branch}`
      try {
        process.chdir(mainRepo)
        await createWorktree("wt5", undefined, { base: "HEAD", install: false, direnv: false, hooks: false })
        expect(await attachedBranch(worktreePath)).toBe(branch)
        const rootTip = await branchTip(mainRepo, branch)
        const sourceLeaf = join(worktreePath, "vendor/sub/apps/maddoc")
        writeFileSync(join(sourceLeaf, "file.txt"), "leaf saved before parent failure\n")
        if (phase === "before") {
          const parentCommon = (
            await $`git -C ${primaryParent} rev-parse --path-format=absolute --git-common-dir`.text()
          ).trim()
          const hook = join(parentCommon, "hooks/reference-transaction")
          mkdirSync(dirname(hook), { recursive: true })
          writeFileSync(
            hook,
            `#!/usr/bin/env bun\nif (process.argv[2] === "prepared" && (await Bun.stdin.text()).includes(${JSON.stringify(branchRef)})) process.exit(1)\n`,
          )
          chmodSync(hook, 0o755)
        } else {
          const git = Bun.which("git")
          if (!git) throw new Error("partial-transfer fixture requires git on PATH")
          const bin = join(sandbox, "partial-transfer-bin")
          mkdirSync(bin)
          const wrapper = join(bin, "git")
          writeFileSync(
            wrapper,
            `#!/usr/bin/env bun
const args = process.argv.slice(2)
const result = Bun.spawnSync([${JSON.stringify(git)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
if (result.exitCode === 0 && args[1] === ${JSON.stringify(primaryParent)} && args.includes("update-ref") && args.includes(${JSON.stringify(branchRef)})) {
  process.stderr.write("fixture failure after ref write\\n"); process.exit(1)
}
process.exit(result.exitCode)
`,
          )
          chmodSync(wrapper, 0o755)
          process.env.PATH = bin + ":" + originalPath
        }
        const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()
        let failure: unknown
        try {
          await removeWorktree("wt5", { force: true })
        } catch (cause) {
          failure = cause
        }
        expect(failure).toBeInstanceOf(Error)
        const message = (failure as Error).message
        expect(message).toContain("update-ref")
        expect(message).toContain(primaryParent)
        // The leaf's write landed first and is named, on the issue branch in the leaf's primary store.
        const leafTip = await branchTip(primaryLeaf, branch)
        expect(leafTip).not.toBeNull()
        expect(await $`git -C ${primaryLeaf} show ${`${branchRef}:file.txt`}`.text()).toBe(
          "leaf saved before parent failure\n",
        )
        expect(message).toContain(`${primaryLeaf}:${branchRef}@${leafTip}`)
        const parentTip = await branchTip(primaryParent, branch)
        if (phase === "after") {
          // Git reported failure after its atomic write: the landed ref is named, never hidden.
          expect(parentTip).not.toBeNull()
          expect((await $`git -C ${primaryParent} rev-parse ${`${branchRef}:apps/maddoc`}`.text()).trim()).toBe(leafTip)
          expect(message).toContain(`${primaryParent}:${branchRef}@${parentTip}`)
        } else {
          expect(parentTip).toBeNull()
          expect(message).not.toContain(`${primaryParent}:${branchRef}`)
        }
        // The root's branch was never reached: it still points where the tree left it.
        expect(await branchTip(mainRepo, branch)).toBe(rootTip)
        await expectNoArchive(mainRepo, primaryParent, primaryLeaf)
        expect(readFileSync(join(sourceLeaf, "file.txt"), "utf8")).toBe("leaf saved before parent failure\n")
        expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
        const log = readFileSync(preserveLog(mainRepo), "utf8")
        expect(log).toContain("status=failed")
        expect(log).toContain(`${primaryLeaf}:${branchRef}@${leafTip}`)
        expect(log).toContain("update-ref")
      } finally {
        process.env.PATH = originalPath
        process.chdir(originalCwd)
      }
    },
    60_000,
  )

  /** Nested-submodule fixture for the child-custody rows below: private work in vendor/sub or its nested leaf. */
  async function childWorkFixture(operation: string, shape: "clean-child-ahead" | "nested-dirty" | "nested-ahead") {
    const mainRepo = await buildSubmoduleMain(true)
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const relativeTarget = shape === "clean-child-ahead" ? "vendor/sub" : "vendor/sub/apps/maddoc"
    const source = join(worktreePath, relativeTarget)
    const primary = join(mainRepo, relativeTarget)
    const childPrimary = join(mainRepo, "vendor/sub")
    const bytes = `${operation} ${shape} private work\n`
    // The caller restores its cwd; createWorktree resolves the repository from it.
    process.chdir(mainRepo)
    await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
    expect(await attachedBranch(worktreePath)).toBe(slot)
    writeFileSync(join(source, "file.txt"), bytes)
    let privateTip: string | undefined
    if (shape !== "nested-dirty") {
      await $`git -C ${source} config user.email t@t`.quiet()
      await $`git -C ${source} config user.name t`.quiet()
      await commitAll(source, "private-child-work")
      privateTip = (await $`git -C ${source} rev-parse HEAD`.text()).trim()
      expect((await $`git -C ${source} status --porcelain`.text()).trim()).toBe("")
    }
    const origins = [join(sandbox, "origin.git"), join(sandbox, "sub"), join(sandbox, "leaf")]
    const originRefs = await Promise.all(origins.map(allRefs))
    const stores = [mainRepo, childPrimary, join(childPrimary, "apps/maddoc")]
    return {
      mainRepo,
      slot,
      worktreePath,
      relativeTarget,
      source,
      primary,
      childPrimary,
      bytes,
      privateTip,
      rootTip: await branchTip(mainRepo, slot),
      registration: await $`git -C ${mainRepo} worktree list --porcelain`.text(),
      /** Nothing pushed to any origin, and no refs/archive in any store or origin (#42593). */
      async expectNothingPublished() {
        expect(await Promise.all(origins.map(allRefs))).toEqual(originRefs)
        await expectNoArchive(...stores, ...origins)
      },
    }
  }

  /** @failure remove/reset loses clean child commits or nested dirty/ahead work from the durable child store
   * @level l2 @consumer #27037 worktree cleanup recovery @testonly none
   * #42593: a removal that keeps the branch saves the work on the tree's issue branch, by the same name, in each
   * primary store: the child's work in the child's store, its parent's gitlink threaded to it, local only. */
  test.each(["clean-child-ahead", "nested-dirty", "nested-ahead"] as const)(
    "remove-keep-branch keeps %s on the issue branch in the primary submodule store",
    async (shape) => {
      const originalCwd = process.cwd()
      try {
        const fx = await childWorkFixture("remove-keep-branch", shape)
        const { mainRepo, slot, primary, childPrimary, bytes, privateTip, relativeTarget } = fx

        await removeWorktree(slot, { force: true, deleteBranch: false })
        expect(existsSync(fx.worktreePath)).toBe(false)

        // A recreated path or root gitlink alone does not retain child objects: the child's own branch does.
        const leafTip = await branchTip(primary, slot)
        expect(leafTip).not.toBeNull()
        expect(await $`git -C ${primary} show ${`refs/heads/${slot}:file.txt`}`.text()).toBe(bytes)
        if (privateTip !== undefined) {
          expect((await $`git -C ${primary} cat-file -t ${privateTip}`.text()).trim()).toBe("commit")
          await $`git -C ${primary} merge-base --is-ancestor ${privateTip} ${`refs/heads/${slot}`}`.quiet()
        }
        const childTip = await branchTip(childPrimary, slot)
        expect(childTip).not.toBeNull()
        const rootTip = await branchTip(mainRepo, slot)
        expect(rootTip).not.toBe(fx.rootTip)
        // The root's snapshot extends the tree's branch and threads its gitlink to the child's custody commit.
        await $`git -C ${mainRepo} merge-base --is-ancestor ${fx.rootTip!} ${rootTip!}`.quiet()
        expect((await $`git -C ${mainRepo} rev-parse ${`refs/heads/${slot}:vendor/sub`}`.text()).trim()).toBe(childTip)
        expect((await $`git -C ${mainRepo} log -1 --format=%s ${`refs/heads/${slot}`}`.text()).trim()).toMatch(
          new RegExp(`^snapshot of unsaved work: ${slot} from `, "u"),
        )
        if (shape !== "clean-child-ahead") {
          expect((await $`git -C ${childPrimary} rev-parse ${`refs/heads/${slot}:apps/maddoc`}`.text()).trim()).toBe(
            leafTip,
          )
        }
        expect(loggedBranch(slot)).toBe(true)
        const log = readFileSync(preserveLog(mainRepo), "utf8")
        expect(log).toContain(`ref=refs/heads/${slot}`)
        expect(log).toContain(relativeTarget + "@")
        await fx.expectNothingPublished()
      } finally {
        process.chdir(originalCwd)
      }
    },
    60_000,
  )

  /** @failure remove/reset loses clean child commits or nested dirty/ahead work from the durable child store
   * @level l2 @consumer #27037 worktree cleanup recovery @testonly none
   * #42593: a step that deletes the tree's issue branch (remove --delete-branch, reset --force) cannot keep the work
   * there, so it refuses before any ref write and leaves the tree, and its child work, in place. */
  test.each([
    ["remove", "clean-child-ahead"],
    ["reset", "clean-child-ahead"],
    ["remove", "nested-dirty"],
    ["reset", "nested-dirty"],
    ["remove", "nested-ahead"],
    ["reset", "nested-ahead"],
  ] as const)(
    "%s with branch deletion refuses %s and keeps the tree and its child work in place",
    async (operation, shape) => {
      const originalCwd = process.cwd()
      try {
        const fx = await childWorkFixture(operation, shape)
        const { mainRepo, slot, source, primary, childPrimary, bytes, privateTip } = fx

        const attempt =
          operation === "remove"
            ? removeWorktree(slot, { force: true, deleteBranch: true })
            : resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })
        await expect(attempt).rejects.toThrow(DELETES_BRANCH_REFUSAL)

        expect(existsSync(fx.worktreePath)).toBe(true)
        expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(fx.registration)
        expect(readFileSync(join(source, "file.txt"), "utf8")).toBe(bytes)
        if (privateTip !== undefined) {
          expect((await $`git -C ${source} rev-parse HEAD`.text()).trim()).toBe(privateTip)
        }
        expect(await attachedBranch(fx.worktreePath)).toBe(slot)
        expect(await branchTip(mainRepo, slot)).toBe(fx.rootTip)
        expect(await branchTip(childPrimary, slot)).toBeNull()
        expect(await branchTip(primary, slot)).toBeNull()
        await fx.expectNothingPublished()
      } finally {
        process.chdir(originalCwd)
      }
    },
    60_000,
  )

  /** @failure ignored dependency output is discarded without selected regeneration, or blocks a regenerating reset
   * @level l2 @consumer #26139 reset setup @testonly none */
  test.each(["lockfile", "workspace-only", "unnamed-workspace"] as const)(
    "reset classifies ignored %s output using the checkout’s setup",
    async (setup) => {
      const mainRepo = await buildMain()
      writeFileSync(join(mainRepo, ".gitignore"), "node_modules/\ndist/\n")
      writeFileSync(join(mainRepo, "package.json"), JSON.stringify({ name: "fixture", workspaces: ["packages/*"] }))
      mkdirSync(join(mainRepo, "packages/local"), { recursive: true })
      writeFileSync(
        join(mainRepo, "packages/local/package.json"),
        JSON.stringify({
          ...(setup === "unnamed-workspace" ? {} : { name: "local-fixture" }),
          version: "1.0.0",
          exports: "./dist/index.js",
          scripts: { build: "bun build.ts" },
        }),
      )
      writeFileSync(
        join(mainRepo, "packages/local/build.ts"),
        'await Bun.write("dist/index.js", "export default 42\\n")\n',
      )
      if (setup === "lockfile") await $`cd ${mainRepo} && bun install`.quiet()
      await commitAll(mainRepo, "dependency setup")
      await $`cd ${mainRepo} && git push -q origin main`.quiet()
      const destination = join(sandbox, "wt-@dev5")
      const origCwd = process.cwd()
      try {
        process.chdir(mainRepo)
        await createWorktree("wt5", undefined, { destination, install: true, direnv: false, hooks: false })
        const oldOutput = join(destination, "node_modules/previous.txt")
        mkdirSync(dirname(oldOutput), { recursive: true })
        writeFileSync(oldOutput, "old generated output\n")
        writeFileSync(join(destination, "packages/local/dist/index.js"), "old generated build\n")
        await expect(
          resetWorktree("wt5", { destination, force: true, install: false, direnv: false, hooks: false }),
        ).rejects.toThrow("ignored")
        expect(readFileSync(oldOutput, "utf8")).toBe("old generated output\n")
        if (setup === "unnamed-workspace") {
          // Symlink setup skips packages without a name. Their presence cannot
          // qualify an unrelated ignored node_modules payload for deletion.
          const refsBefore = await $`git -C ${mainRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()
          await expect(
            resetWorktree("wt5", { destination, force: true, install: true, direnv: false, hooks: false }),
          ).rejects.toThrow("ignored")
          expect(readFileSync(oldOutput, "utf8")).toBe("old generated output\n")
          expect(await $`git -C ${mainRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(
            refsBefore,
          )
          return
        }
        await resetWorktree("wt5", { destination, force: true, install: true, direnv: false, hooks: false })
        expect(existsSync(oldOutput)).toBe(false)
        expect(readFileSync(join(destination, "packages/local/dist/index.js"), "utf8")).toBe("export default 42\n")
        expect(await Bun.file(join(destination, "node_modules/local-fixture/package.json")).json()).toMatchObject({
          name: "local-fixture",
        })
        if (setup === "workspace-only") {
          // 29302: this checkout’s own setup makes its output disposable,
          // even when the refreshed recreate base no longer has that workspace.
          const publisher = join(sandbox, "publisher")
          await $`git clone -q ${join(sandbox, "origin.git")} ${publisher}`.quiet()
          await $`git -C ${publisher} config user.email t@t`.quiet()
          await $`git -C ${publisher} config user.name t`.quiet()
          writeFileSync(join(publisher, "package.json"), JSON.stringify({ name: "fixture", workspaces: [] }))
          await commitAll(publisher, "stop generating workspace output")
          await $`git -C ${publisher} push -q origin main`.quiet()
          writeFileSync(oldOutput, "keep until regeneration is proven\n")
          const refsBefore = await archiveRefs(mainRepo)
          await resetWorktree("wt5", { destination, force: true, install: true, direnv: false, hooks: false })
          expect(existsSync(oldOutput)).toBe(false)
          expect(consoleLogSpy.mock.calls.flat().join("\n")).toContain("disposable: node_modules")
          expect(await archiveRefs(mainRepo)).toEqual(refsBefore)
        }
      } finally {
        process.chdir(origCwd)
      }
    },
    60_000,
  )

  /** @failure forced removal or reset silently drops ignored payload or writes preservation refs before refusing
   * @level l2 @consumer #26139 removal admission @testonly none */
  test.each([
    ["reset", "root"],
    ["reset", "submodule"],
    ["reset", "uninitialized"],
    ["reset", "changed-submodule-setup"],
    ["reset", "changed-submodule-output"],
    ["remove", "root"],
    ["remove", "submodule"],
    ["remove", "uninitialized"],
    ["remove-admit", "root"],
    ["remove-admit", "submodule"],
    ["remove-admit", "uninitialized"],
  ] as const)(
    "%s classifies ignored %s payload without losing authored work",
    async (operation, location) => {
      const mainRepo = await buildMain()
      let source = mainRepo
      if (location !== "root") {
        source = join(sandbox, "sub-source")
        await initRepo(source)
        writeFileSync(join(source, "file.txt"), "submodule\n")
      }
      const disposableOutput = location === "changed-submodule-output"
      const changedSetup = location === "changed-submodule-setup" || disposableOutput
      const payload = changedSetup
        ? join("packages/local", ...(disposableOutput ? ["dist"] : []), "private notes\n.env")
        : "private notes\n.env"
      writeFileSync(join(source, ".gitignore"), "*.env\n")
      if (changedSetup) {
        mkdirSync(join(source, "packages/local"), { recursive: true })
        writeFileSync(
          join(source, "packages/local/package.json"),
          JSON.stringify({ name: "local-fixture", exports: "./src/index.ts" }),
        )
        writeFileSync(
          join(source, "packages/local/build.ts"),
          'await Bun.write("dist/index.js", "export default 42\\n")\n',
        )
        writeFileSync(
          join(mainRepo, "package.json"),
          JSON.stringify({ name: "fixture", workspaces: ["vendor/sub/packages/*"] }),
        )
        writeFileSync(join(mainRepo, ".gitignore"), "node_modules/\n")
      }
      await commitAll(source, "ignore private files")
      if (location !== "root") {
        await $`cd ${mainRepo} && git -c protocol.file.allow=always submodule add -q ${source} vendor/sub`.quiet()
        await commitAll(mainRepo, "add submodule")
      }
      await $`cd ${mainRepo} && git push -q origin main`.quiet()
      const destination = join(sandbox, "wt-@dev5")
      const origCwd = process.cwd()
      try {
        process.chdir(mainRepo)
        await createWorktree("wt5", undefined, { destination, install: false, direnv: false, hooks: false })
        const repository = location === "root" ? destination : join(destination, "vendor/sub")
        if (changedSetup) {
          // Only the current submodule declares this output. Its selected base
          // has source exports, so recreation will not generate dist.
          writeFileSync(
            join(repository, "packages/local/package.json"),
            JSON.stringify({ name: "local-fixture", exports: "./dist/index.js", scripts: { build: "bun build.ts" } }),
          )
        }
        mkdirSync(dirname(join(repository, payload)), { recursive: true })
        writeFileSync(join(repository, payload), "precious ignored bytes\n")
        // A refused admission must not create a wip ref for this dirt.
        // An admitted reset must preserve it before disposing of setup output.
        writeFileSync(join(destination, "README.md"), "tracked dirt before admission\n")
        if (location === "uninitialized") rmSync(join(repository, ".git"))
        const refs = await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()
        const subRefs =
          location === "uninitialized"
            ? undefined
            : await $`cd ${repository} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()
        if (disposableOutput) {
          const authoredPackage = readFileSync(join(repository, "packages/local/package.json"), "utf8")
          // #42593: reset --force recreates (deletes) the tree's own branch, the only place its unsaved work may be
          // kept, so it refuses before disposing of any output or writing any ref.
          await expect(
            resetWorktree("wt5", { destination, force: true, install: true, direnv: false, hooks: false }),
          ).rejects.toThrow(DELETES_BRANCH_REFUSAL)
          expect(readFileSync(join(repository, payload), "utf8")).toBe("precious ignored bytes\n")
          expect(readFileSync(join(repository, "packages/local/package.json"), "utf8")).toBe(authoredPackage)
          expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("tracked dirt before admission\n")
          expect(await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(refs)
          expect(await $`cd ${repository} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(
            subRefs,
          )
          await expectNoArchive(mainRepo, join(mainRepo, "vendor/sub"), join(sandbox, "origin.git"))
          return
        }
        const attempt =
          operation !== "reset"
            ? removeWorktree(destination, {
                force: true,
                deleteBranch: true,
                preserveLabel: "wt5-remove-refused",
                admitOnly: operation === "remove-admit",
              })
            : resetWorktree("wt5", {
                destination,
                force: true,
                install: changedSetup,
                direnv: false,
                hooks: false,
              })
        await expect(attempt).rejects.toThrow(location === "uninitialized" ? "uninitialized" : "ignored")
        await expect(attempt).rejects.toThrow(repository)
        if (location !== "uninitialized") {
          // Native Git groups this fully ignored subtree as a directory.
          await expect(attempt).rejects.toThrow(JSON.stringify(payload))
        }
        expect(readFileSync(join(repository, payload), "utf8")).toBe("precious ignored bytes\n")
        expect(await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(refs)
        if (subRefs !== undefined) {
          expect(await $`cd ${repository} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(
            subRefs,
          )
        }
      } finally {
        process.chdir(origCwd)
      }
    },
    60_000,
  )

  /** @failure remove admission mutates generated outputs, refs or processes, or ordinary removal drops recoverable dirt
   * @level l2 @consumer #26139 direct removal @testonly none */
  test("direct removal admits declared dependency, build and direnv outputs while preserving tracked dirt", async () => {
    const mainRepo = await buildMain()
    writeFileSync(join(mainRepo, ".gitignore"), "node_modules/\ndist/\n.direnv/\n")
    writeFileSync(join(mainRepo, ".envrc"), "use flake\n")
    writeFileSync(join(mainRepo, "package.json"), JSON.stringify({ name: "fixture", workspaces: ["packages/*"] }))
    mkdirSync(join(mainRepo, "packages/local"), { recursive: true })
    writeFileSync(
      join(mainRepo, "packages/local/package.json"),
      JSON.stringify({ name: "local-fixture", exports: "./dist/index.js", scripts: { build: "bun build.ts" } }),
    )
    await commitAll(mainRepo, "declare generated outputs")
    await $`git -C ${mainRepo} push -q origin main`.quiet()
    const destination = join(sandbox, "wt-@dev5")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { destination, install: false, direnv: false, hooks: false })
      for (const output of ["node_modules/previous.txt", "packages/local/dist/index.js", ".direnv/cache"]) {
        mkdirSync(dirname(join(destination, output)), { recursive: true })
        writeFileSync(join(destination, output), "generated checkout output\n")
      }
      writeFileSync(join(destination, "README.md"), "tracked dirt to preserve\n")
      // Root must admit remove before retiring Hab. Ordinary removal alone
      // cannot prove that this CLI mode leaves the dirty checkout untouched.
      const runRemove = (...args: string[]) =>
        spawnSync(
          process.execPath,
          [fileURLToPath(new URL("../tools/worktree.ts", import.meta.url)), "remove", ...args],
          {
            cwd: mainRepo,
            encoding: "utf8",
            env: { ...process.env },
          },
        )
      const refs = await $`git -C ${mainRepo} show-ref`.text()
      const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()
      const head = await $`git -C ${destination} rev-parse HEAD`.text()
      // A real resident matches the teardown selector, including its cwd.
      // A forgotten admission return would reach dolt shutdown and kill it.
      const resident = Bun.spawn(
        [process.execPath, "-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)', "dolt", "sql-server"],
        { cwd: join(destination, "node_modules"), stdout: "pipe", stderr: "pipe" },
      )
      try {
        const ready = await resident.stdout.getReader().read()
        expect(new TextDecoder().decode(ready.value)).toBe("ready")
        const candidate = spawnSync("lsof", ["-p", String(resident.pid), "-a", "-d", "cwd"], { encoding: "utf8" })
        expect(candidate.status, candidate.stderr).toBe(0)
        expect(candidate.stdout).toContain(`${destination}/`)
        // No --delete-branch: with tracked dirt it refuses at admission (#42593), asserted below via removeWorktree.
        const admitted = runRemove("--force", destination, "--admit", "--preserve-label", "wt5-generated-output")
        expect(admitted.status, admitted.stderr).toBe(0)
        expect(() => process.kill(resident.pid, 0)).not.toThrow()
      } finally {
        resident.kill()
        await resident.exited
      }
      expect(await $`git -C ${destination} rev-parse HEAD`.text()).toBe(head)
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("tracked dirt to preserve\n")
      for (const output of ["node_modules/previous.txt", "packages/local/dist/index.js", ".direnv/cache"]) {
        expect(readFileSync(join(destination, output), "utf8")).toBe("generated checkout output\n")
      }
      const dirty = runRemove(destination, "--admit")
      expect(dirty.status).toBe(2)
      expect(dirty.stderr).toContain("uncommitted changes")
      const invalidLabel = runRemove(destination, "--force", "--admit", "--preserve-label", "foo//bar")
      expect(invalidLabel.status).toBe(2)
      expect(invalidLabel.stderr).toContain("foo//bar")
      const missing = runRemove(join(sandbox, "absent"), "--admit")
      expect(missing.status).toBe(2)
      expect(missing.stderr).toContain(join(sandbox, "absent"))
      expect(runRemove("--admit").status).toBe(2)
      // Generic remove's admission has never required membership in the
      // caller's registry. GitSuper still owns the later removal refusal.
      const unregistered = join(sandbox, "unregistered")
      await initRepo(unregistered)
      writeFileSync(join(unregistered, "README.md"), "foreign path stays intact\n")
      await commitAll(unregistered, "foreign seed")
      expect(runRemove(unregistered, "--admit").status).toBe(0)
      const unregisteredRemove = runRemove(unregistered)
      expect(unregisteredRemove.status).toBe(1)
      expect(unregisteredRemove.stderr).toContain("Failed to remove worktree")
      expect(readFileSync(join(unregistered, "README.md"), "utf8")).toBe("foreign path stays intact\n")
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      // #42593: deleting the branch would delete the only place the dirt may be kept, so that removal refuses first.
      const branch = await attachedBranch(destination)
      const branchBefore = await branchTip(mainRepo, branch)
      await expect(
        removeWorktree(destination, { force: true, deleteBranch: true, preserveLabel: "wt5-generated-output" }),
      ).rejects.toThrow(DELETES_BRANCH_REFUSAL)
      expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("tracked dirt to preserve\n")
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      // Ordinary removal keeps the branch, saves the dirt on it, and only then removes the tree.
      await removeWorktree(destination, { force: true, preserveLabel: "wt5-generated-output" })
      expect(existsSync(destination)).toBe(false)
      const saved = await branchTip(mainRepo, branch)
      expect(saved).not.toBe(branchBefore)
      expect((await $`git -C ${mainRepo} rev-parse ${`${branch}^`}`.text()).trim()).toBe(branchBefore)
      expect(await $`git -C ${mainRepo} show ${`${branch}:README.md`}`.text()).toBe("tracked dirt to preserve\n")
      await expectNoArchive(mainRepo, join(sandbox, "origin.git"))
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure cleanup mutates a source recovery ref before noticing its primary child destination is missing
   * @level l2 @consumer #27037 preservation preflight @testonly none */
  test.each(["remove", "reset"] as const)(
    "%s refuses an uninitialized primary child before mutation",
    async (operation) => {
      const mainRepo = await buildSubmoduleMain()
      const originalCwd = process.cwd()
      const worktreePath = join(sandbox, "main-wt5")
      const source = join(worktreePath, "vendor/sub")
      try {
        process.chdir(mainRepo)
        await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
        writeFileSync(join(source, "file.txt"), "must stay in source\n")
        // Deinit changes shared submodule activation and would refuse at admission,
        // before this preservation preflight can observe the missing destination.
        rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
        mkdirSync(join(mainRepo, "vendor/sub"))
        const sourceRefs = await $`git -C ${source} show-ref`.text()
        const rootRefs = await $`git -C ${mainRepo} show-ref`.text()
        const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()
        const attempt =
          operation === "remove"
            ? removeWorktree("wt5", { force: true })
            : resetWorktree("wt5", { force: true, install: false, direnv: false, hooks: false })
        await expect(attempt).rejects.toThrow("primary submodule store")
        expect(readFileSync(join(source, "file.txt"), "utf8")).toBe("must stay in source\n")
        expect(await $`git -C ${source} show-ref`.text()).toBe(sourceRefs)
        expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(rootRefs)
        expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      } finally {
        process.chdir(originalCwd)
      }
    },
    60_000,
  )

  /** @failure preserve refuses a slot whose child has NOTHING to preserve only because shared main lost the child's primary
   * store (brain8 left the code repository), so a dirty environment can never close with --preserve (29392)
   * @level l2 @consumer #29392 yrd env close --preserve @testonly none */
  test("29392: a child clean on its recorded pin with no primary store is skipped and named; the root dirt is still preserved", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "root dirt to preserve\n")
      const childHead = (await $`git -C ${child} rev-parse HEAD`.text()).trim()
      const childRefs = await $`git -C ${child} show-ref`.text()
      // The primary store leaves shared main; the child is clean and on the pin its parent records.
      rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      // includeAhead: false — a standalone preserve deletes no branch itself; with the default (true) #42593 refuses
      // any root custody as "this step would delete that branch" (see the 29073 CLI row).
      const result = await preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true, includeAhead: false })
      expect(result.preserved).toBe(true)
      expect(result.reason).toBe("dirty")
      expect(result.skipped).toEqual([expect.objectContaining({ path: "vendor/sub", head: childHead })])
      expect(result.skipped?.[0]?.reason).toContain("no primary store")
      expect(result.submodules).toEqual([])
      expect(result.ref).toBe("refs/heads/wt5")
      expect(await branchTip(mainRepo, "wt5")).toBe(result.sha)
      expect(await $`git -C ${mainRepo} show ${"wt5:README.md"}`.text()).toBe("root dirt to preserve\n")
      await expectNoArchive(mainRepo)
      expect(await $`git -C ${child} show-ref`.text()).toBe(childRefs)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure preserve skips a storeless child that carries a commit its parent does not record, losing it with the slot (29392)
   * @level l2 @consumer #29392 yrd env close --preserve @testonly none */
  test("29392: a child off its recorded pin with no primary store still refuses by name", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(child, "ahead.txt"), "a commit the parent does not record\n")
      await commitAll(child, "child-ahead")
      const childRefs = await $`git -C ${child} show-ref`.text()
      rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      const attempt = preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true })
      await expect(attempt).rejects.toThrow("vendor/sub")
      await expect(attempt).rejects.toThrow("recorded pin")
      expect(await $`git -C ${child} show-ref`.text()).toBe(childRefs)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure preserve skips a storeless child that is clean on its pin but carries a commit on a local ref — a branch,
   * tag or stash in a store that dies with the slot, which neither its recorded pin nor a remote reaches (29392, @cto 9c3e7f17)
   * @level l2 @consumer #29392 yrd env close --preserve @testonly none */
  test("29392: a storeless child clean on its pin with a local branch carrying a commit still refuses by name", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      // A commit on a local branch only: HEAD stays on the recorded pin and the working tree stays clean.
      const carried = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m carried`.text()).trim()
      await $`git -C ${child} update-ref refs/heads/carried ${carried}`.quiet()
      const childRefs = await $`git -C ${child} show-ref`.text()
      rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      const attempt = preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true })
      await expect(attempt).rejects.toThrow("vendor/sub")
      await expect(attempt).rejects.toThrow("local refs")
      expect(await $`git -C ${child} show-ref`.text()).toBe(childRefs)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure preserve refuses a storeless child whose only commits past its pin sit on gitomic's fetched copy of its
   * origin (refs/gitomic/fetched/**): a copy of what somebody else publishes, like refs/remotes/** (git-super
   * retention-custody, @cto 37792), so nothing dies with the slot. Measured #42702: three /hh/var/wt slots with
   * vendor/terminfo.dev, after Terminfo left the code repository, held 211-217 such commits and could not be removed.
   * @level l2 @consumer #42702 bun worktree remove @testonly none */
  test("42702: a storeless child clean on its pin whose extra commits are on gitomic's fetched origin copy is skipped and named", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "root dirt to preserve\n")
      const childHead = (await $`git -C ${child} rev-parse HEAD`.text()).trim()
      const fetched = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m fetched`.text()).trim()
      await $`git -C ${child} update-ref refs/gitomic/fetched/origin/heads/main ${fetched}`.quiet()
      const childRefs = await $`git -C ${child} show-ref`.text()
      rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      const result = await preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true, includeAhead: false })
      expect(result.preserved).toBe(true)
      expect(result.skipped).toEqual([expect.objectContaining({ path: "vendor/sub", head: childHead })])
      expect(result.skipped?.[0]?.reason).toContain("no primary store")
      expect(await $`git -C ${child} show-ref`.text()).toBe(childRefs)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** Child fixture for hh #43334: a merge landed on the fetched origin copy, and a Yrd preview ref holding a commit with
   * the given tree and the landed merge's parents (a different message, so a different sha). */
  async function previewBesideLandedMerge(
    child: string,
    previewTree: string,
  ): Promise<{ landed: string; preview: string; ref: string }> {
    const side = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m side`.text()).trim()
    const landed = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -p ${side} -m landed`.text()).trim()
    await $`git -C ${child} update-ref refs/gitomic/fetched/origin/heads/main ${landed}`.quiet()
    const preview = (await $`git -C ${child} commit-tree ${previewTree} -p HEAD -p ${side} -m preview`.text()).trim()
    const ref = `refs/yrd/preview/4c98534/feat%2Fx/${preview}`
    await $`git -C ${child} update-ref ${ref} ${preview}`.quiet()
    return { landed, preview, ref }
  }

  /** @failure preserve refuses a storeless child whose only commit no remote reaches is Yrd's own merge preview of a
   * change that has since landed: same parents and tree as the merge on main, only the timestamp differs. Nothing in it
   * is unique, and no seat may delete a Yrd ref. Measured hh #43334: /hh/var/wt/dev15-40970 (vendor/terminfo.dev
   * 19b5acf62a8b, a duplicate of de59eb8a8) could not be removed.
   * @level l2 @consumer #43334 bun worktree remove @testonly none */
  test("43334: a storeless child whose only unreached commit is a Yrd preview duplicating a landed merge is skipped, naming the preview", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "root dirt to preserve\n")
      const childHead = (await $`git -C ${child} rev-parse HEAD`.text()).trim()
      const tree = (await $`git -C ${child} rev-parse HEAD^{tree}`.text()).trim()
      const { landed, preview, ref } = await previewBesideLandedMerge(child, tree)
      const childRefs = await $`git -C ${child} show-ref`.text()
      rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      const result = await preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true, includeAhead: false })
      expect(result.preserved).toBe(true)
      expect(result.skipped).toEqual([expect.objectContaining({ path: "vendor/sub", head: childHead })])
      expect(result.skipped?.[0]?.reason).toContain(ref)
      expect(result.skipped?.[0]?.reason).toContain(preview.slice(0, 12))
      expect(result.skipped?.[0]?.reason).toContain(landed.slice(0, 12))
      expect(await $`git -C ${child} show-ref`.text()).toBe(childRefs)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure a Yrd preview whose tree matches no landed merge is a result nobody else holds: preserve must still
   * refuse it, and name it, rather than skip every refs/yrd/preview/** ref (hh #43334).
   * @level l2 @consumer #43334 bun worktree remove @testonly none */
  test("43334: a Yrd preview whose tree differs from every landed merge still refuses, by name", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "root dirt to preserve\n")
      const emptyTree = (await $`git -C ${child} mktree < /dev/null`.text()).trim()
      const { ref } = await previewBesideLandedMerge(child, emptyTree)
      rmSync(join(mainRepo, "vendor/sub"), { recursive: true, force: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      await expect(
        preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true, includeAhead: false }),
      ).rejects.toThrow(ref)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** hh #39109: make the slot's child a worktree of shared main's module store — the measured dev15-40970 topology,
   * where the slot-side gitdir dies with the slot but the common dir (refs, objects, pins) survives. The primary
   * checkout stays an empty directory, as it does when the component has left the code repository. */
  async function shareSubmoduleStore(worktreePath: string, mainRepo: string): Promise<string> {
    const child = join(worktreePath, "vendor/sub")
    const store = join(mainRepo, ".git/modules/vendor/sub")
    const head = (await $`git -C ${child} rev-parse HEAD`.text()).trim()
    safeRemoveSync(child, { within: sandbox, allowMissing: true })
    safeRemoveSync(join(mainRepo, "vendor/sub"), { within: sandbox, allowMissing: true })
    mkdirSync(join(mainRepo, "vendor/sub"))
    await $`git -C ${store} worktree add --detach ${child} ${head}`.quiet()
    return child
  }

  /** @failure preserve refuses a storeless child whose only commit past its recorded pin is durable through a
   * git-super pin in the surviving shared module store; it must count that pin, and name store, pin and tip
   * (hh #39109, @cto dd7ceb81).
   * @level l2 @consumer #39109 bun worktree remove @testonly none */
  test("39109: a residual commit held by a git-super pin in the surviving module store is skipped, naming store, pin and tip", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "root dirt to preserve\n")
      const child = await shareSubmoduleStore(worktreePath, mainRepo)
      const store = realpathSync(join(mainRepo, ".git/modules/vendor/sub"))
      const carried = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m pinned`.text()).trim()
      const pin = `refs/git-super/pins/${carried}`
      await $`git -C ${child} update-ref ${pin} ${carried}`.quiet()
      // The pin is in the surviving store, not in the slot's own store.
      expect(await $`git -C ${store} for-each-ref --format=${"%(refname)"} refs/git-super/pins`.text()).toContain(pin)
      const childRefs = await $`git -C ${child} show-ref`.text()
      const result = await preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true, includeAhead: false })
      expect(result.preserved).toBe(true)
      expect(result.skipped).toEqual([expect.objectContaining({ path: "vendor/sub" })])
      expect(result.skipped?.[0]?.reason).toContain("no primary store")
      expect(result.skipped?.[0]?.reason).toContain(store)
      expect(result.skipped?.[0]?.reason).toContain(pin)
      expect(result.skipped?.[0]?.reason).toContain(carried.slice(0, 12))
      expect(await $`git -C ${child} show-ref`.text()).toBe(childRefs)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure a pin in the slot's own store dies with the slot: counting it would drop the only copy. Preserve must keep
   * the refusal and name the missing evidence (hh #39109, @cto dd7ceb81).
   * @level l2 @consumer #39109 bun worktree remove @testonly none */
  test("39109: a git-super pin in the slot's own store still refuses, naming why it proves nothing", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    const child = join(worktreePath, "vendor/sub")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      const carried = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m pinned`.text()).trim()
      await $`git -C ${child} update-ref refs/git-super/pins/${carried} ${carried}`.quiet()
      safeRemoveSync(join(mainRepo, "vendor/sub"), { within: sandbox, allowMissing: true })
      mkdirSync(join(mainRepo, "vendor/sub"))
      const attempt = preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true })
      await expect(attempt).rejects.toThrow("vendor/sub")
      await expect(attempt).rejects.toThrow(carried.slice(0, 12))
      await expect(attempt).rejects.toThrow("custody through a surviving module store is not proven")
      await expect(attempt).rejects.toThrow("is not the module store")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure a shared pin does not cover an independent unreached ref: preserve must still refuse and name the
   * uncovered commit (hh #39109, @cto dd7ceb81).
   * @level l2 @consumer #39109 bun worktree remove @testonly none */
  test("39109: a shared pin does not cover an independent local ref — refusal names the uncovered commit", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      const child = await shareSubmoduleStore(worktreePath, mainRepo)
      const pinned = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m pinned`.text()).trim()
      await $`git -C ${child} update-ref refs/git-super/pins/${pinned} ${pinned}`.quiet()
      const independent = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m independent`.text()).trim()
      await $`git -C ${child} update-ref refs/heads/carried ${independent}`.quiet()
      // A still-declared submodule's empty primary checkout is judged by the primary-inventory guard first: it counts
      // the pin as survival and names the independent commit as outside remotes and pins. Nothing is dropped, and the
      // storeless predicate's own "local refs" refusal is the dying-store control above.
      const attempt = preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true })
      await expect(attempt).rejects.toThrow("vendor/sub")
      await expect(attempt).rejects.toThrow(
        "holds 1 commit(s) outside its remote default branch, archive refs, available tags and matching GitSuper pins",
      )
      await expect(attempt).rejects.toThrow("re-attach it")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure proven shared roots must apply to yrdPreviewsOnly's residual sets too: a pin-covered commit beside a Yrd
   * preview of a landed merge still closes, naming both (hh #39109, @cto dd7ceb81).
   * @level l2 @consumer #39109 bun worktree remove @testonly none */
  test("39109: a shared pin beside a landed Yrd preview is skipped, naming the preview, the store, the pin and tip", async () => {
    const mainRepo = await buildSubmoduleMain()
    const originalCwd = process.cwd()
    const worktreePath = join(sandbox, "main-wt5")
    try {
      process.chdir(mainRepo)
      await createWorktree("wt5", undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "root dirt to preserve\n")
      const child = await shareSubmoduleStore(worktreePath, mainRepo)
      const store = realpathSync(join(mainRepo, ".git/modules/vendor/sub"))
      const pinned = (await $`git -C ${child} commit-tree HEAD^{tree} -p HEAD -m pinned`.text()).trim()
      const pin = `refs/git-super/pins/${pinned}`
      await $`git -C ${child} update-ref ${pin} ${pinned}`.quiet()
      const tree = (await $`git -C ${child} rev-parse HEAD^{tree}`.text()).trim()
      const { landed, preview, ref } = await previewBesideLandedMerge(child, tree)
      const result = await preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true, includeAhead: false })
      expect(result.preserved).toBe(true)
      expect(result.skipped).toEqual([expect.objectContaining({ path: "vendor/sub" })])
      expect(result.skipped?.[0]?.reason).toContain(ref)
      expect(result.skipped?.[0]?.reason).toContain(preview.slice(0, 12))
      expect(result.skipped?.[0]?.reason).toContain(landed.slice(0, 12))
      expect(result.skipped?.[0]?.reason).toContain(store)
      expect(result.skipped?.[0]?.reason).toContain(pin)
      expect(result.skipped?.[0]?.reason).toContain(pinned.slice(0, 12))
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  // #42593: reset --force recreates (deletes) the tree's own branch, the only place its unsaved work may be kept, so
  // it refuses over that work instead of saving a refs/archive copy. The work stays exactly where it was.
  test("reset --force REFUSES over uncommitted work and keeps the slot, its dirt and its branch (does not discard)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const origin = join(sandbox, "origin.git")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

      // Uncommitted work in the slot (tracked-modified + untracked-new).
      writeFileSync(join(worktreePath, "README.md"), "main\ndirty-edit\n")
      writeFileSync(join(worktreePath, "scratch.txt"), "precious-uncommitted\n")
      const tipBefore = await branchTip(mainRepo, slot)
      const originBefore = await allRefs(origin)

      await expect(resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })).rejects.toThrow(
        DELETES_BRANCH_REFUSAL,
      )

      // Nothing was discarded and nothing was written: the slot, its dirt and its branch are as they were.
      expect(existsSync(worktreePath)).toBe(true)
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("main\ndirty-edit\n")
      expect(readFileSync(join(worktreePath, "scratch.txt"), "utf8")).toBe("precious-uncommitted\n")
      expect(await attachedBranch(worktreePath)).toBe(slot)
      expect(await branchTip(mainRepo, slot)).toBe(tipBefore)
      await expectNoArchive(mainRepo, origin)
      expect(await allRefs(origin)).toBe(originBefore)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure the preserve snapshot keeps only the working-tree version of a path, so a staged version that differs
   *          from it has no durable ref and is lost when the worktree's index is removed (29101, from @dev/4's 29073
   *          finding)
   * @level l2 @consumer @i/16-work-lifecycle/29101-bearly-preserve-loses-a-divergent-index-version @testonly none */
  test("removeWorktree --force PRESERVES a divergent staged version alongside the working-tree version (29101)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt6"
    const worktreePath = join(sandbox, "main-wt6")
    const remote = join(sandbox, "origin.git")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      expect(await attachedBranch(worktreePath)).toBe(slot)

      // Stage version A, then edit the working tree to version B: the index and the working tree diverge.
      writeFileSync(join(worktreePath, "README.md"), "main\nstaged-A\n")
      await $`cd ${worktreePath} && git add README.md`.quiet()
      const stagedBlob = (await $`cd ${worktreePath} && git rev-parse :README.md`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "main\nworking-B\n")
      const workingBlob = (await $`cd ${worktreePath} && git hash-object README.md`.text()).trim()
      expect(stagedBlob).not.toBe(workingBlob)
      writeFileSync(join(worktreePath, "untracked.txt"), "untracked-C\n")
      const legacyTip = (await $`git -C ${mainRepo} rev-parse HEAD`.text()).trim()
      await $`git -C ${mainRepo} update-ref refs/heads/wip/legacy-save ${legacyTip}`.quiet()
      const tipBefore = await branchTip(mainRepo, slot)
      const remoteBefore = await allRefs(remote)

      // Force-remove must preserve and continue; the worktree and its index are gone afterwards.
      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)
      expect((await $`git -C ${mainRepo} rev-parse refs/heads/wip/legacy-save`.text()).trim()).toBe(legacyTip)

      // The slot's own branch now ends in the snapshot; the working-tree version is its tree, as before.
      const ref = `refs/heads/${slot}`
      const saved = await branchTip(mainRepo, slot)
      expect(saved).not.toBe(tipBefore)
      expect((await $`git -C ${mainRepo} log -1 --format=%s ${ref}`.text()).trim()).toBe(
        `snapshot of unsaved work: ${slot} from ${worktreePath} (.)`,
      )
      expect(await $`cd ${mainRepo} && git show ${ref}:README.md`.text()).toBe("main\nworking-B\n")
      expect(await $`git -C ${mainRepo} show ${ref + ":untracked.txt"}`.text()).toBe("untracked-C\n")

      // BOTH versions are reachable from the durable ref: the staged blob too, not only the working-tree blob.
      const reachable = (await $`cd ${mainRepo} && git rev-list --objects ${ref}`.text())
        .split("\n")
        .map((line) => line.split(" ")[0])
      expect(reachable, "the working-tree blob is reachable from the slot branch").toContain(workingBlob)
      expect(reachable, "the staged blob is reachable from the slot branch").toContain(stagedBlob)
      // The staged version is the ref's second parent, parented at HEAD like the snapshot commit itself.
      expect(await $`cd ${mainRepo} && git show ${ref}^2:README.md`.text()).toBe("main\nstaged-A\n")
      const parents = (await $`cd ${mainRepo} && git rev-list --parents -n 1 ${ref}`.text()).trim().split(" ")
      expect(parents).toHaveLength(3)
      expect(parents[1]).toBe(tipBefore)
      expect((await $`cd ${mainRepo} && git rev-parse ${ref}^2^`.text()).trim()).toBe(parents[1])
      // Local only: nothing was pushed, and no refs/archive anywhere.
      expect(await allRefs(remote)).toBe(remoteBefore)
      await expectNoArchive(mainRepo, remote)
      // Loud: the branch and the staged read were printed to the operator.
      expect(loggedBranch(slot)).toBe(true)
      expect(
        consoleLogSpy.mock.calls.some((call: unknown[]) =>
          call
            .map((a) => String(a))
            .join(" ")
            .includes(`git show ${ref}^2:<path>`),
        ),
      ).toBe(true)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure a submodule's divergent staged version is lost although the superproject's is kept (29101)
   * @level l2 @consumer @i/16-work-lifecycle/29101-bearly-preserve-loses-a-divergent-index-version @testonly none */
  test("removeWorktree --force PRESERVES a submodule's divergent staged version into the MAIN submodule store (29101)", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "sub-staged"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const origins = [join(sandbox, "origin.git"), join(sandbox, "sub")]
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false, base: "HEAD" })
      const branch = await attachedBranch(worktreePath)
      const worktreeSub = join(worktreePath, "vendor/sub")
      writeFileSync(join(worktreeSub, "file.txt"), "staged-A\n")
      await $`cd ${worktreeSub} && git add file.txt`.quiet()
      const stagedBlob = (await $`cd ${worktreeSub} && git rev-parse :file.txt`.text()).trim()
      writeFileSync(join(worktreeSub, "file.txt"), "working-B\n")
      const originsBefore = await Promise.all(origins.map(allRefs))

      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      // The submodule's work lives on a branch of the same name in the MAIN submodule store.
      const mainSub = join(mainRepo, "vendor/sub")
      const subTip = await branchTip(mainSub, branch)
      expect(subTip).not.toBeNull()
      expect(await $`cd ${mainSub} && git show ${branch}:file.txt`.text()).toBe("working-B\n")
      expect(await $`cd ${mainSub} && git show ${branch}^2:file.txt`.text()).toBe("staged-A\n")
      const reachable = (await $`cd ${mainSub} && git rev-list --objects ${branch}`.text())
        .split("\n")
        .map((line) => line.split(" ")[0])
      expect(reachable).toContain(stagedBlob)
      // The superproject's branch threads its gitlink to the sub snapshot commit.
      const gitlink = (await $`cd ${mainRepo} && git ls-tree ${branch} vendor/sub`.text()).trim()
      expect(gitlink).toContain(subTip!)
      expect(await Promise.all(origins.map(allRefs))).toEqual(originsBefore)
      await expectNoArchive(mainRepo, mainSub, ...origins)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure an ordinary preserve grows a second parent it does not need, changing every recovery ref's shape (29101)
   * @level l2 @consumer @i/16-work-lifecycle/29101-bearly-preserve-loses-a-divergent-index-version @testonly none */
  test("a preserve whose index equals the working tree or HEAD keeps the single-parent commit it always had (29101)", async () => {
    const mainRepo = await buildMain()
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      // One slot per shape: a preserve advances the slot's own branch, so a second preserve in the same slot would
      // start from a different HEAD.
      for (const [slot, stage] of [
        ["wt7", false], // unstaged edit: the index equals HEAD
        ["wt8", true], // staged edit equal to the working tree: the index equals the working-tree snapshot
      ] as const) {
        const worktreePath = join(sandbox, `main-${slot}`)
        await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
        const tipBefore = await branchTip(mainRepo, slot)
        writeFileSync(join(worktreePath, "README.md"), "main\ndirty-edit\n")
        if (stage) await $`cd ${worktreePath} && git add README.md`.quiet()
        const result = await preserveSlotState(worktreePath, slot, mainRepo, {
          includeAhead: false,
          label: `${slot}-${stage ? "staged" : "unstaged"}`,
        })
        expect(result.preserved, slot).toBe(true)
        expect(result.ref).toBe(`refs/heads/${slot}`)
        expect(result.index).toBeUndefined()
        expect(await branchTip(mainRepo, slot)).toBe(result.sha)
        const parents = (await $`cd ${mainRepo} && git rev-list --parents -n 1 ${result.sha}`.text()).trim().split(" ")
        expect(parents, slot).toHaveLength(2)
        expect(parents[1]).toBe(tipBefore)
        expect(await $`cd ${mainRepo} && git show ${result.sha}:README.md`.text()).toBe("main\ndirty-edit\n")
      }
      await expectNoArchive(mainRepo)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure an unmerged index makes the preserve refuse, and a preserve that refuses is a removal that cannot happen (29101)
   * @level l2 @consumer @i/16-work-lifecycle/29101-bearly-preserve-loses-a-divergent-index-version @testonly none */
  test("removeWorktree --force still PRESERVES a slot with an unmerged index and names the conflicted path (29101)", async () => {
    const mainRepo = await buildMain()
    await $`cd ${mainRepo} && git switch -q -c other`.quiet()
    writeFileSync(join(mainRepo, "README.md"), "main\nright\n")
    // A second conflict whose path holds a tab: `ls-files --unmerged -z` separates metadata from the path with the
    // FIRST tab only, so the whole path must survive (@dev/4's 46e28275 probe).
    const tabbed = "conflict\tname.txt"
    writeFileSync(join(mainRepo, tabbed), "right\n")
    await commitAll(mainRepo, "right")
    const rightBlob = (await $`cd ${mainRepo} && git rev-parse other:README.md`.text()).trim()
    const rightTabbedBlob = (await $`cd ${mainRepo} && git rev-parse ${`other:${tabbed}`}`.text()).trim()
    await $`cd ${mainRepo} && git switch -q main`.quiet()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "README.md"), "main\nleft\n")
      writeFileSync(join(worktreePath, tabbed), "left\n")
      await commitAll(worktreePath, "left")
      const tipBefore = await branchTip(mainRepo, slot)
      const merge = await $`cd ${worktreePath} && git merge other`.nothrow().quiet()
      expect(merge.exitCode).not.toBe(0)
      expect((await $`cd ${worktreePath} && git ls-files --unmerged`.text()).trim()).not.toBe("")

      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      const ref = `refs/heads/${slot}`
      expect(await branchTip(mainRepo, slot)).not.toBe(tipBefore)
      // The branch's snapshot holds the working tree as it was, conflict markers included; the index resolved to
      // stage 2, which here equals HEAD's version, so no second parent.
      expect(await $`cd ${mainRepo} && git show ${ref}:README.md`.text()).toContain("<<<<<<<")
      const parents = (await $`cd ${mainRepo} && git rev-list --parents -n 1 ${ref}`.text()).trim().split(" ")
      expect(parents).toHaveLength(2)
      expect(parents[1]).toBe(tipBefore)
      expect(
        existsSync(join(mainRepo, ".git", "worktree-preserve.log")),
        "never written into the git dir (#44468)",
      ).toBe(false)
      const log = readFileSync(preserveLog(mainRepo), "utf8")
      const line = log.split("\n").find((entry) => entry.includes(`ref=${ref} `))
      expect(line, log).toBeDefined()
      expect(line).toContain("unmerged=README.md:")
      expect(line).toContain(`/${rightBlob}`)
      // The tabbed path survives whole, with no stage 1 (add/add) and the other side's blob as stage 3.
      expect(line).toContain(`${tabbed}:-/${rightTabbedBlob}`)
      expect(await $`cd ${mainRepo} && git show ${`${ref}:${tabbed}`}`.text()).toContain("<<<<<<<")
      await expectNoArchive(mainRepo)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  // #42593: reset --force recreates (deletes) the tree's own branch, which holds the ahead commits, so it refuses
  // rather than saving a refs/archive copy. The commits stay on the branch and in the slot.
  test("reset --force REFUSES over ahead-of-origin/main commits and keeps them on the slot's branch", async () => {
    const mainRepo = await buildMain()
    const slot = "wt6"
    const worktreePath = join(sandbox, "main-wt6")
    const origin = join(sandbox, "origin.git")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

      writeFileSync(join(worktreePath, "feature.txt"), "shipped\n")
      await $`cd ${worktreePath} && git add feature.txt && git commit -qm "ahead work"`.quiet()
      const aheadTip = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()
      const originBefore = await allRefs(origin)

      await expect(resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })).rejects.toThrow(
        DELETES_BRANCH_REFUSAL,
      )

      expect(existsSync(worktreePath)).toBe(true)
      expect(await branchTip(mainRepo, slot)).toBe(aheadTip)
      expect((await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()).toBe(aheadTip)
      expect(readFileSync(join(worktreePath, "feature.txt"), "utf8")).toBe("shipped\n")
      expect((await $`cd ${worktreePath} && git status --porcelain`.text()).trim()).toBe("")
      await expectNoArchive(mainRepo, origin)
      expect(await allRefs(origin)).toBe(originBefore)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure reset/remove writes a refs/archive copy of ahead commits whose patches main already holds, and on hab1
   * the copy's publication is refused, so the removal fails and leaves the forbidden ref behind (#42528)
   * @level l2 @consumer #42528 worktree remove on hab1 @testonly none */
  test("reset --force writes no archive ref when every ahead commit has a patch-equivalent on origin/main (#42528)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt6m"
    const worktreePath = join(sandbox, "main-wt6m")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

      writeFileSync(join(worktreePath, "feature.txt"), "shipped\n")
      await $`cd ${worktreePath} && git add feature.txt && git commit -qm "ahead work"`.quiet()
      const aheadTip = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()
      // The same patch lands on main as a different commit (a queue recut), then main moves on.
      await $`cd ${mainRepo} && git cherry-pick -x ${aheadTip}`.quiet()
      writeFileSync(join(mainRepo, "later.txt"), "later\n")
      await commitAll(mainRepo, "later on main")
      await $`cd ${mainRepo} && git push -q origin main && git fetch -q origin`.quiet()

      await resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })

      await expectNoArchive(mainRepo, join(sandbox, "origin.git"))
      const aheadAfter = (await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim()
      expect(aheadAfter).toBe("0")
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure under `yrd env close --preserve` the remote branch readback ran git with the seat's environment, so the
   * seat's GIT_CONFIG_GLOBAL rewrote the remote to the refused scheme and the preserve died ("remote helper
   * 'github-refused-use-yrd-or-hallo-app' aborted"), although Yrd's launcher had set the hosted policy
   * (GIT_SUPER_AUTH_POLICY) that every git-super child honours. Measured hh #43474, dev15-40044, 02:28 PST.
   * @level l2 @consumer #43474 yrd env close --preserve @testonly none */
  test("the preserve remote readback honours the hosted auth policy over a seat's refused rewrite (#43474)", async () => {
    const mainRepo = await buildMain()
    const origin = join(sandbox, "origin.git")
    const seatConfig = join(sandbox, "seat-gitconfig")
    writeFileSync(seatConfig, `[url "github-refused-use-yrd-or-hallo-app://"]\n\tinsteadOf = ${origin}\n`)
    const tip = (await $`git -C ${mainRepo} rev-parse HEAD`.text()).trim()
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, policy: process.env.GIT_SUPER_AUTH_POLICY }
    try {
      process.env.GIT_CONFIG_GLOBAL = seatConfig
      delete process.env.GIT_SUPER_AUTH_POLICY
      // Without the policy the seat's refusal applies, as it must for a direct seat run.
      await expect(preserveRemoteRef(mainRepo, origin, "refs/heads/main")).rejects.toThrow(
        "github-refused-use-yrd-or-hallo-app",
      )
      process.env.GIT_SUPER_AUTH_POLICY = JSON.stringify({
        version: 1,
        mode: "refuse",
        helper: "!f() { printf 'quit=1\\n\\n'; }; f",
      })
      expect(await preserveRemoteRef(mainRepo, origin, "refs/heads/main")).toBe(tip)
    } finally {
      if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = saved.global
      if (saved.policy === undefined) delete process.env.GIT_SUPER_AUTH_POLICY
      else process.env.GIT_SUPER_AUTH_POLICY = saved.policy
    }
  }, 60_000)

  /** @failure preserve dies on `git cherry` when the target's new commits came in through a blob:none promisor fetch
   * and lazy fetching is off: where both sides touch a path, the patch-id proof must read the target side's blobs, so the slot could be neither
   * preserved nor closed. Measured hh #43341: yrd environment dev15-40044 (missing blob 03b0b105).
   * @level l2 @consumer #43341 yrd env close --preserve @testonly none */
  test("preserve keeps ahead work when the patch-id proof needs a blob a promisor fetch never brought (#43341)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt6p"
    const worktreePath = join(sandbox, "main-wt6p")
    const origin = join(sandbox, "origin.git")
    const origCwd = process.cwd()
    const lazy = process.env.GIT_NO_LAZY_FETCH
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "feature.txt"), "only here\n")
      await $`cd ${worktreePath} && git add feature.txt && git commit -qm "ahead work"`.quiet()
      const aheadTip = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()
      // Main moves on elsewhere; this clone fetches it as a promisor, without blobs.
      const elsewhere = join(sandbox, "elsewhere")
      await $`git clone -q ${origin} ${elsewhere}`.quiet()
      writeFileSync(join(elsewhere, "feature.txt"), "landed elsewhere\n")
      await commitAll(elsewhere, "upstream change")
      await $`cd ${elsewhere} && git push -q origin main`.quiet()
      await $`git -C ${origin} config uploadpack.allowFilter true`.quiet()
      await $`cd ${mainRepo} && git config remote.origin.promisor true && git config remote.origin.partialclonefilter blob:none`.quiet()
      await $`cd ${mainRepo} && git fetch -q --filter=blob:none origin`.quiet()
      process.env.GIT_NO_LAZY_FETCH = "1"

      const stdout = vi.spyOn(console, "log")
      const result = await preserveSlotState(worktreePath, slot, mainRepo, { quiet: true, includeAhead: true })
      // #43474: the warning goes to stderr; `preserve --json` owns stdout for its receipt.
      expect(stdout.mock.calls.flat().join("\n")).not.toContain("promisor")
      stdout.mockRestore()

      expect(result.preserved).toBe(true)
      expect(
        (await $`git -C ${mainRepo} for-each-ref --contains ${aheadTip} ${"--format=%(refname)"}`.text()).trim(),
      ).not.toBe("")
    } finally {
      if (lazy === undefined) delete process.env.GIT_NO_LAZY_FETCH
      else process.env.GIT_NO_LAZY_FETCH = lazy
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure an ahead commit whose change main lacks is treated as merged and dropped without being kept
   * @level l2 @consumer #42528 patch-id proof keeps unmerged work; #42593 keeps it on the branch @testonly none */
  test("reset --force REFUSES and keeps the branch when one ahead commit has no patch-equivalent on main (#42528, #42593)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt6n"
    const worktreePath = join(sandbox, "main-wt6n")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

      writeFileSync(join(worktreePath, "feature.txt"), "shipped\n")
      await $`cd ${worktreePath} && git add feature.txt && git commit -qm "landed part"`.quiet()
      const landed = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "unlanded.txt"), "only here\n")
      await $`cd ${worktreePath} && git add unlanded.txt && git commit -qm "unlanded part"`.quiet()
      const aheadTip = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()
      const branch = await attachedBranch(worktreePath)
      await $`cd ${mainRepo} && git cherry-pick -x ${landed} && git push -q origin main && git fetch -q origin`.quiet()

      await expect(resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })).rejects.toThrow(
        DELETES_BRANCH_REFUSAL,
      )

      expect(await branchTip(mainRepo, branch)).toBe(aheadTip)
      expect(existsSync(join(worktreePath, "unlanded.txt"))).toBe(true)
      await expectNoArchive(mainRepo, join(sandbox, "origin.git"))
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure admission either ignores submodule dirt or writes recovery refs before actual removal
   * @level l2 @consumer #26139 remove admission and submodule recovery @testonly none */
  test("removeWorktree --force PRESERVES submodule-only dirt into the MAIN submodule store", async () => {
    // The 21102 loss class: dirt lived only inside a submodule. The superproject
    // snapshot records the gitlink, but the submodule's dirty FILE content lives
    // in the per-worktree isolated object store that removeWorktree tears down.
    // Preservation must transfer it into the durable MAIN submodule store first.
    const mainRepo = await buildSubmoduleMain()

    const slot = "sub-dirt"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      // This hermetic repository deliberately has no remote; make its local
      // seed commit the explicit branch base instead of testing network policy.
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false, base: "HEAD" })
      expect(existsSync(worktreePath)).toBe(true)

      // Dirty ONLY inside the submodule (tracked-modified + untracked-new).
      writeFileSync(join(worktreePath, "vendor/sub/file.txt"), "modified-in-worktree\n")
      writeFileSync(join(worktreePath, "vendor/sub/extra.txt"), "untracked-precious\n")

      const mainSub = join(mainRepo, "vendor/sub")
      const worktreeSub = join(worktreePath, "vendor/sub")
      const refsBefore = await $`git -C ${mainRepo} show-ref`.text()
      const subRefsBefore = await $`git -C ${mainSub} show-ref`.text()
      const worktreeSubRefsBefore = await $`git -C ${worktreeSub} show-ref`.text()
      const registrationBefore = await $`git -C ${mainRepo} worktree list --porcelain`.text()
      const admit = (...args: string[]) =>
        spawnSync(
          process.execPath,
          [fileURLToPath(new URL("../tools/worktree.ts", import.meta.url)), "remove", slot, "--admit", ...args],
          {
            cwd: mainRepo,
            encoding: "utf8",
            env: { ...process.env },
          },
        )
      const refused = admit()
      expect(refused.status, refused.stderr).toBe(2)
      expect(refused.stderr).toContain("uncommitted changes")
      const admitted = admit("--force")
      expect(admitted.status, admitted.stderr).toBe(0)
      // --admit names each classified component and nothing else (30529).
      expect(admitted.stdout).toBe(
        "\x1b[34m→\x1b[0m vendor/sub: initialized; contents classified for ignored payload\n",
      )
      expect(readFileSync(join(worktreeSub, "file.txt"), "utf8")).toBe("modified-in-worktree\n")
      expect(readFileSync(join(worktreeSub, "extra.txt"), "utf8")).toBe("untracked-precious\n")
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refsBefore)
      expect(await $`git -C ${mainSub} show-ref`.text()).toBe(subRefsBefore)
      expect(await $`git -C ${worktreeSub} show-ref`.text()).toBe(worktreeSubRefsBefore)
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registrationBefore)

      // Force-remove — must preserve before destroying the isolated sub store.
      const branch = await attachedBranch(worktreePath)
      const origins = [join(sandbox, "origin.git"), join(sandbox, "sub")]
      const originsBefore = await Promise.all(origins.map(allRefs))
      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      // The submodule's work lives durably in the MAIN submodule store, on a branch named like the tree's own.
      const subTip = await branchTip(mainSub, branch)
      expect(subTip).not.toBeNull()
      const filetxt = await $`cd ${mainSub} && git show ${branch}:file.txt`.text()
      expect(filetxt).toBe("modified-in-worktree\n")
      const extratxt = await $`cd ${mainSub} && git show ${branch}:extra.txt`.text()
      expect(extratxt).toBe("untracked-precious\n")

      // The superproject's branch threads its gitlink to the sub snapshot commit.
      const gitlink = (await $`cd ${mainRepo} && git ls-tree ${branch} vendor/sub`.text()).trim()
      expect(gitlink).toContain(subTip!)
      // Local only: nothing pushed, no refs/archive anywhere.
      expect(await Promise.all(origins.map(allRefs))).toEqual(originsBefore)
      await expectNoArchive(mainRepo, mainSub, ...origins)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure Bearly destroys lender module objects before GitSuper can preserve a live borrower
   * @level l2 @consumer #26139 worktree removal @testonly none */
  test("remove preserves a borrower reading a unique packed lender commit", async () => {
    const mainRepo = await buildSubmoduleMain()
    const lender = join(sandbox, "main-lender")
    const borrower = join(sandbox, "main-borrower")
    const lenderSub = join(lender, "vendor/sub")
    const borrowerSub = join(borrower, "vendor/sub")
    const mainSub = join(mainRepo, "vendor/sub")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      const setup = { install: false, direnv: false, hooks: false, base: "HEAD" }
      await createWorktree("lender", undefined, setup)
      await $`git -C ${lenderSub} config user.email t@t`.quiet()
      await $`git -C ${lenderSub} config user.name t`.quiet()
      writeFileSync(join(lenderSub, "private.txt"), "unique lender object\n")
      await commitAll(lenderSub, "unique lender commit")
      const commit = (await $`git -C ${lenderSub} rev-parse HEAD`.text()).trim()
      await commitAll(lender, "record lender gitlink")
      await $`git -C ${lenderSub} repack -a -d`.quiet()
      await createWorktree("borrower", undefined, setup)
      const lenderObjects = (
        await $`git -C ${lenderSub} rev-parse --path-format=absolute --git-path objects`.text()
      ).trim()
      const mainObjects = (await $`git -C ${mainSub} rev-parse --path-format=absolute --git-path objects`.text()).trim()
      const alternates = (
        await $`git -C ${borrowerSub} rev-parse --path-format=absolute --git-path objects/info/alternates`.text()
      ).trim()
      writeFileSync(alternates, `${lenderObjects}\n${mainObjects}\n`)
      await $`git -C ${borrowerSub} update-ref refs/heads/borrowed ${commit}`.quiet()
      await $`git -C ${borrowerSub} symbolic-ref HEAD refs/heads/borrowed`.quiet()
      expect((await $`git -C ${mainSub} cat-file -e ${commit}`.nothrow().quiet()).exitCode).not.toBe(0)
      expect(await $`git -C ${borrowerSub} show HEAD:private.txt`.text()).toBe("unique lender object\n")

      await removeWorktree(lender, { force: true })
      expect(existsSync(lender)).toBe(false)
      expect(readFileSync(alternates, "utf8")).not.toContain(lenderObjects)
      expect(await $`git -C ${borrowerSub} show HEAD:private.txt`.text()).toBe("unique lender object\n")
      const fsck = await $`git -C ${borrowerSub} fsck --full`.nothrow().quiet()
      expect(fsck.exitCode).toBe(0)
      expect(fsck.stderr.toString()).toBe("")
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("create refuses an orphan slot with commits absent from the chosen base", async () => {
    // A stale `wtN` branch left ahead of origin/main with no live slot dir: the
    // pool-slot recreate does `git worktree add -B wtN origin/main`, which
    // must refuse before moving the ref; removal's existing preservation is separate.
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "orphan.txt"), "orphan-ahead\n")
      await $`cd ${worktreePath} && git add orphan.txt && git commit -qm "orphan ahead commit"`.quiet()
      const orphanTip = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()

      // Remove the slot dir but KEEP the ahead wt7 branch (do not delete branch).
      await removeWorktree(slot, { force: true })
      const branchSha = (await $`cd ${mainRepo} && git rev-parse refs/heads/${slot}`.text()).trim()
      expect(branchSha).toBe(orphanTip)

      const preservesBefore = await archiveRefs(mainRepo)
      const originalBase = (await $`cd ${mainRepo} && git rev-parse main`.text()).trim()
      const recreate = (base?: string) =>
        createWorktree(slot, undefined, {
          install: false,
          direnv: false,
          hooks: false,
          ...(base === undefined ? {} : { base }),
        })
      await expect(recreate()).rejects.toThrow(/process.exit unexpectedly called with "1"/)
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("wt7"))
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("origin/main"))
      expect(existsSync(worktreePath)).toBe(false)
      expect((await $`cd ${mainRepo} && git rev-parse refs/heads/${slot}`.text()).trim()).toBe(orphanTip)
      expect(await archiveRefs(mainRepo)).toEqual(preservesBefore)

      // Even when origin contains the work, an explicit older base must not
      // overwrite it. The decision belongs to the selected base, not origin/main.
      await $`cd ${mainRepo} && git push -q origin ${orphanTip}:refs/heads/main && git fetch -q origin main`.quiet()
      await expect(recreate(originalBase)).rejects.toThrow(/process.exit unexpectedly called with "1"/)
      expect(existsSync(worktreePath)).toBe(false)
      expect((await $`cd ${mainRepo} && git rev-parse refs/heads/${slot}`.text()).trim()).toBe(orphanTip)

      // A base containing the slot's commits is safe and needs no preservation.
      await recreate()
      expect((await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()).toBe(orphanTip)
      expect(await archiveRefs(mainRepo)).toEqual(preservesBefore)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /**
   * @failure git worktree --force builds refs/heads/wip//absolute/path when the caller passes a path
   * @level l2
   * @consumer vendor/bearly/tools/worktree.ts removeWorktree preserveSlotState — production default label
   * #42593: the custody ref is now the tree's own branch; a path and a bare name must reach the same valid one.
   */
  test("removeWorktree --force with an absolute path keeps the work on the same valid slot branch as the bare name (23216)", async () => {
    const mainRepo = await buildMain()
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      const refsBefore = (await allRefs(mainRepo)).split("\n").filter(Boolean)
      for (const [slot, byPath] of [
        ["wt5", true],
        ["wt6", false],
      ] as const) {
        const worktreePath = join(sandbox, `main-${slot}`)
        await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
        expect(await attachedBranch(worktreePath)).toBe(slot)
        const tipBefore = await branchTip(mainRepo, slot)
        writeFileSync(join(worktreePath, "scratch.txt"), `${slot} precious\n`)

        await removeWorktree(byPath ? worktreePath : slot, { force: true })
        expect(existsSync(worktreePath)).toBe(false)

        expect((await $`git -C ${mainRepo} rev-parse ${`${slot}^`}`.text()).trim()).toBe(tipBefore)
        expect(await $`git -C ${mainRepo} show ${`${slot}:scratch.txt`}`.text()).toBe(`${slot} precious\n`)
        expect(loggedBranch(slot)).toBe(true)
      }
      // Each removal wrote only its slot branch: no new ref, no path-shaped name, no archive.
      const names = (await allRefs(mainRepo))
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" ")[0]!)
      expect(names.filter((name) => !refsBefore.some((line) => line.startsWith(`${name} `)))).toEqual([
        "refs/heads/wt5",
        "refs/heads/wt6",
      ])
      expect(names.some((name) => name.includes("//") || name.includes(sandbox))).toBe(false)
      await expectNoArchive(mainRepo, join(sandbox, "origin.git"))
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /**
   * @failure an invalid --preserve-label still snapshots or removes before git refuses the ref
   * @level l2
   * @consumer vendor/bearly/tools/worktree.ts removeWorktree — validate recovery ref before any git registration
   */
  test("removeWorktree --force rejects an invalid preserve label before changing the checkout (23216)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "scratch.txt"), "must-not-be-discarded\n")
      const refsBefore = await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()

      const attempt = removeWorktree(slot, { force: true, preserveLabel: "foo//bar" })
      await expect(attempt).rejects.toThrow(/invalid recovery ref/)
      await expect(attempt).rejects.toThrow(mainRepo)
      await expect(attempt).rejects.toThrow(/foo\/\/bar/)

      expect(existsSync(worktreePath)).toBe(true)
      expect(readFileSync(join(worktreePath, "scratch.txt"), "utf8")).toBe("must-not-be-discarded\n")
      expect(await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(refsBefore)
      expect(await archiveRefs(mainRepo)).toEqual([])
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)
})

/**
 * #42593 (@chief 44f97b6e): retiring a clean tree whose submodule pin exists only in that tree wrote
 * refs/archive/... into every store and pushed it to origin. GitHub refuses that push, so such a tree could never be
 * retired, and the archive ref breaks the one-real-branch-per-issue rule. Whatever remove does with that work,
 * it writes no refs/archive ref in any store and pushes nothing to any origin.
 * @failure remove writes refs/archive refs and pushes them to origin @level l2 @consumer #42593 worktree removal
 * @testonly none
 */
describe("#42593 remove never writes or pushes refs/archive", () => {
  test("a clean tree whose submodule pin exists only in it leaves no refs/archive anywhere and pushes nothing", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "pin-only"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const origCwd = process.cwd()
    const archiveRefs = async (repo: string) =>
      (await $`git -C ${repo} for-each-ref --format=${"%(refname)"} refs/archive`.text()).trim()
    const allRefs = async (repo: string) =>
      await $`git -C ${repo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false, base: "HEAD" })
      const worktreeSub = join(worktreePath, "vendor/sub")
      writeFileSync(join(worktreeSub, "file.txt"), "pinned-only-here\n")
      await $`git -C ${worktreeSub} commit -qam ${"pin only here"}`.quiet()
      await commitAll(worktreePath, "move the pin")
      const subOrigin = join(sandbox, "sub")
      const rootOrigin = join(sandbox, "origin.git")
      const branch = (await $`git -C ${worktreePath} symbolic-ref --short HEAD`.text()).trim()
      const pin = (await $`git -C ${worktreeSub} rev-parse HEAD`.text()).trim()
      const subOriginBefore = await allRefs(subOrigin)
      const rootOriginBefore = await allRefs(rootOrigin)

      await removeWorktree(slot, {})
      expect(existsSync(worktreePath)).toBe(false)
      // The pin is kept on the tree's own issue branch, by the same name, in the main submodule store (@cto ec4d8055).
      expect((await $`git -C ${join(mainRepo, "vendor/sub")} rev-parse refs/heads/${branch}`.text()).trim()).toBe(pin)

      for (const repo of [mainRepo, join(mainRepo, "vendor/sub"), subOrigin, rootOrigin]) {
        expect(await archiveRefs(repo), repo).toBe("")
      }
      expect(await allRefs(subOrigin)).toBe(subOriginBefore)
      expect(await allRefs(rootOrigin)).toBe(rootOriginBefore)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)
})

/**
 * #44384: a detached submodule HEAD is the normal state, not a failed read. A clean detached commit that a surviving
 * named ref reaches needs no publication; a dirty or unreachable one keeps its bytes on a real preserve branch.
 * @failure env close --preserve refuses "custody preflight failed: git symbolic-ref -q HEAD exited 1" @level l2
 * @consumer yrd env close --preserve through the public Bearly preserve function @testonly none
 */
describe("#44384 detached submodules", () => {
  test("a clean detached submodule reached by a surviving ref closes with no new branch", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "detached-clean"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const primarySub = join(mainRepo, "vendor/sub")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const sub = join(worktreePath, "vendor/sub")
      const pinned = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      await $`git -C ${sub} checkout -q --detach ${pinned}`.quiet()
      // Object presence alone is not enough: a surviving named ref must reach it.
      await $`git -C ${primarySub} update-ref refs/remotes/origin/main ${pinned}`.quiet()
      const before = await allRefs(primarySub)
      const result = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async () => new Map(),
      })
      expect(result).toMatchObject({ preserved: false, detached: [{ path: "vendor/sub", head: pinned }] })
      await removeWorktree(slot)
      expect(existsSync(worktreePath)).toBe(false)
      expect(await allRefs(primarySub)).toBe(before)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  test("a dirty detached submodule's bytes land on a real preserve branch and the tree closes", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "detached-dirty"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const primarySub = join(mainRepo, "vendor/sub")
    const subOrigin = join(sandbox, "sub-origin.git")
    const rootOrigin = join(sandbox, "origin.git")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      await $`git init --bare -q ${subOrigin}`.quiet()
      await $`git -C ${primarySub} remote set-url origin ${subOrigin}`.quiet()
      const sub = join(worktreePath, "vendor/sub")
      const pinned = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      // Model a real clone: origin/main is the pin the submodule started from, and the task commit is not on it.
      await $`git -C ${primarySub} update-ref refs/remotes/origin/main ${pinned}`.quiet()
      await $`git -C ${sub} checkout -q --detach ${pinned}`.quiet()
      writeFileSync(join(sub, "file.txt"), "detached work\n")
      await $`git -C ${sub} -c user.email=t@t -c user.name=t commit -qam ${"detached work"}`.quiet()
      writeFileSync(join(sub, "dirty.txt"), "dirty bytes\n")
      const detachedHead = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      const subBranch = `refs/heads/preserve/${slot}/vendor/sub`
      const rootBranch = `refs/heads/${await attachedBranch(worktreePath)}`
      const rootLocal = (await $`git -C ${mainRepo} rev-parse ${rootBranch}`.text()).trim()
      const rootRemoteRead = await $`git -C ${rootOrigin} rev-parse --verify --quiet ${rootBranch}`.nothrow().quiet()
      const rootRemote = rootRemoteRead.exitCode === 0 ? rootRemoteRead.stdout.toString().trim() : null
      // `yrd env close --preserve` runs the preserve verb with the owning queue's policy, then removes the tree.
      const preserved = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async () =>
          new Map([
            [
              ".",
              {
                kind: "branch" as const,
                ref: rootBranch,
                remote: rootOrigin,
                expectedLocal: rootLocal,
                expectedRemote: rootRemote,
              },
            ],
            [
              "vendor/sub",
              {
                kind: "detached" as const,
                head: detachedHead,
                remote: subOrigin,
                branch: subBranch,
                expectedRemote: null,
              },
            ],
          ]),
      })
      expect(preserved).toMatchObject({
        preserved: true,
        submodules: [{ path: "vendor/sub", ref: subBranch }],
      })
      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)
      const saved = (await $`git -C ${subOrigin} rev-parse ${subBranch}`.text()).trim()
      const parents = (await $`git -C ${subOrigin} show -s --format=%P ${saved}`.text()).trim().split(" ")
      expect(parents[0]).toBe(detachedHead)
      expect(await $`git -C ${subOrigin} show ${saved}:dirty.txt`.text()).toBe("dirty bytes\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  test("a clean detached commit only an origin task branch reaches is preserved", async () => {
    // @cto post-merge LOW on #44384: an origin task branch can be deleted unmerged and pruned, and the detached
    // commit would go with it. Only the default branch and the git-super pins are surviving refs.
    const mainRepo = await buildSubmoduleMain()
    const slot = "detached-task-only"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const primarySub = join(mainRepo, "vendor/sub")
    const subOrigin = join(sandbox, "sub-origin.git")
    const rootOrigin = join(sandbox, "origin.git")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      await $`git init --bare -q ${subOrigin}`.quiet()
      await $`git -C ${primarySub} remote set-url origin ${subOrigin}`.quiet()
      const sub = join(worktreePath, "vendor/sub")
      await $`git -C ${sub} checkout -q --detach HEAD`.quiet()
      writeFileSync(join(sub, "file.txt"), "task-only work\n")
      await $`git -C ${sub} -c user.email=t@t -c user.name=t commit -qam ${"task-only work"}`.quiet()
      const detachedHead = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      // The task ref needs the object in the primary store; the slot's store is where the commit was made.
      await $`git -C ${primarySub} fetch -q ${sub} HEAD`.quiet()
      expect((await $`git -C ${primarySub} rev-parse FETCH_HEAD`.text()).trim()).toBe(detachedHead)
      const onMain = await $`git -C ${primarySub} merge-base --is-ancestor ${detachedHead} refs/remotes/origin/main`
        .nothrow()
        .quiet()
      expect(onMain.exitCode, "the commit must not be on origin/main").toBe(1)
      await $`git -C ${primarySub} update-ref refs/remotes/origin/task/parked ${detachedHead}`.quiet()
      const subBranch = `refs/heads/preserve/${slot}/vendor/sub`
      const rootBranch = `refs/heads/${await attachedBranch(worktreePath)}`
      const rootLocal = (await $`git -C ${mainRepo} rev-parse ${rootBranch}`.text()).trim()
      const rootRemoteRead = await $`git -C ${rootOrigin} rev-parse --verify --quiet ${rootBranch}`.nothrow().quiet()
      const rootRemote = rootRemoteRead.exitCode === 0 ? rootRemoteRead.stdout.toString().trim() : null
      const preserved = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async () =>
          new Map([
            [
              ".",
              {
                kind: "branch" as const,
                ref: rootBranch,
                remote: rootOrigin,
                expectedLocal: rootLocal,
                expectedRemote: rootRemote,
              },
            ],
            [
              "vendor/sub",
              {
                kind: "detached" as const,
                head: detachedHead,
                remote: subOrigin,
                branch: subBranch,
                expectedRemote: null,
              },
            ],
          ]),
      })
      expect(preserved).toMatchObject({
        preserved: true,
        submodules: [{ path: "vendor/sub", ref: subBranch, sha: detachedHead }],
      })
      expect((await $`git -C ${subOrigin} rev-parse ${subBranch}`.text()).trim()).toBe(detachedHead)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  test("a dirty detached submodule at a reachable commit names the branch that kept its bytes", async () => {
    // @cto post-merge LOW on #44384: the old print said "no publication needed" while the same run published the
    // working-tree changes to a preserve branch.
    const mainRepo = await buildSubmoduleMain()
    const slot = "detached-dirty-reachable"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const primarySub = join(mainRepo, "vendor/sub")
    const subOrigin = join(sandbox, "sub-origin.git")
    const rootOrigin = join(sandbox, "origin.git")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      await $`git init --bare -q ${subOrigin}`.quiet()
      await $`git -C ${primarySub} remote set-url origin ${subOrigin}`.quiet()
      const sub = join(worktreePath, "vendor/sub")
      const pinned = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      await $`git -C ${sub} checkout -q --detach ${pinned}`.quiet()
      writeFileSync(join(sub, "dirty.txt"), "dirty bytes\n")
      const subBranch = `refs/heads/preserve/${slot}/vendor/sub`
      const rootBranch = `refs/heads/${await attachedBranch(worktreePath)}`
      const rootLocal = (await $`git -C ${mainRepo} rev-parse ${rootBranch}`.text()).trim()
      const rootRemoteRead = await $`git -C ${rootOrigin} rev-parse --verify --quiet ${rootBranch}`.nothrow().quiet()
      const rootRemote = rootRemoteRead.exitCode === 0 ? rootRemoteRead.stdout.toString().trim() : null
      const preserved = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: async () =>
          new Map([
            [
              ".",
              {
                kind: "branch" as const,
                ref: rootBranch,
                remote: rootOrigin,
                expectedLocal: rootLocal,
                expectedRemote: rootRemote,
              },
            ],
            [
              "vendor/sub",
              {
                kind: "detached" as const,
                head: pinned,
                remote: subOrigin,
                branch: subBranch,
                expectedRemote: null,
              },
            ],
          ]),
      })
      expect(preserved).toMatchObject({ preserved: true })
      const saved = (await $`git -C ${subOrigin} rev-parse ${subBranch}`.text()).trim()
      const lines = consoleErrorSpy.mock.calls.map((call: unknown[]) => call.map(String).join(" "))
      expect(
        lines.some(
          (line: string) =>
            line.includes(`vendor/sub: detached HEAD ${pinned} is reachable from`) &&
            line.includes(`preserved to preserve/${slot}/vendor/sub ${saved}`),
        ),
        lines.join("\n"),
      ).toBe(true)
      expect(lines.some((line: string) => line.includes("vendor/sub") && line.includes("no publication needed"))).toBe(
        false,
      )
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  test("#44942: a clean detached submodule reached by gitomic fetched main closes with no branch written (while gitomic task refs still preserve)", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "detached-gitomic-main"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const primarySub = join(mainRepo, "vendor/sub")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const sub = join(worktreePath, "vendor/sub")
      const pinned = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      // Keep origin/main stale at the initial pin, and commit a newer commit that only gitomic fetched refs reach.
      await $`git -C ${primarySub} update-ref refs/remotes/origin/main ${pinned}`.quiet()
      await $`git -C ${sub} checkout -q --detach ${pinned}`.quiet()
      writeFileSync(join(sub, "file.txt"), "gitomic-fetched\n")
      await $`git -C ${sub} -c user.email=t@t -c user.name=t commit -qam ${"gitomic-fetched"}`.quiet()
      const newer = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      await commitAll(worktreePath, "advance sub gitlink")
      await $`git -C ${primarySub} fetch -q ${sub} HEAD`.quiet()
      // 1. A gitomic-fetched task branch is NOT a surviving default branch: preserve still needs it.
      await $`git -C ${primarySub} update-ref refs/gitomic/fetched/url-test/heads/task/parked ${newer}`.quiet()
      const taskCheck = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        includeAhead: false,
        validateOnly: true,
      })
      expect(taskCheck).toMatchObject({ checked: true, reason: "ahead" })
      // 2. Once gitomic's fetched default branch (heads/main) reaches it, no preserve branch is written.
      await $`git -C ${primarySub} update-ref refs/gitomic/fetched/url-test/heads/main ${newer}`.quiet()
      const before = await allRefs(primarySub)
      const mainResult = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        includeAhead: false,
      })
      expect(mainResult).toMatchObject({
        preserved: false,
        detached: [
          {
            path: "vendor/sub",
            head: newer,
            reachableFrom: "refs/gitomic/fetched/url-test/heads/main",
          },
        ],
      })
      await removeWorktree(slot)
      expect(existsSync(worktreePath)).toBe(false)
      expect(await allRefs(primarySub)).toBe(before)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  test("#44942: a clean detached submodule at the primary superproject origin/main gitlink rooted by primary HEAD closes with no branch written", async () => {
    const mainRepo = await buildSubmoduleMain()
    const slot = "detached-parent-gitlink"
    const worktreePath = join(dirname(mainRepo), `main-${slot}`)
    const primarySub = join(mainRepo, "vendor/sub")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const sub = join(worktreePath, "vendor/sub")
      const pinned = (await $`git -C ${sub} rev-parse HEAD`.text()).trim()
      await $`git -C ${sub} checkout -q --detach ${pinned}`.quiet()
      // Simulate shared-main where submodule origin/main, git-super pins, and gitomic fetched main are absent/stale,
      // while mainRepo's refs/remotes/origin/main pins vendor/sub at `pinned` and primarySub's HEAD is `pinned`.
      await $`git -C ${primarySub} update-ref -d refs/remotes/origin/main`.nothrow().quiet()
      await $`git -C ${primarySub} symbolic-ref -d refs/remotes/origin/HEAD`.nothrow().quiet()
      const before = await allRefs(primarySub)
      const result = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        includeAhead: false,
      })
      expect(result).toMatchObject({
        preserved: false,
        detached: [
          {
            path: "vendor/sub",
            head: pinned,
            reachableFrom: "refs/remotes/origin/main:vendor/sub (primary HEAD)",
          },
        ],
      })
      await removeWorktree(slot)
      expect(existsSync(worktreePath)).toBe(false)
      expect(await allRefs(primarySub)).toBe(before)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)
})

describe("preserve's captured default target (hh #43515)", () => {
  /** @failure hh #43515: shared main's updater fast-forwards refs/remotes/origin/main after every merge, and a preserve
   * of a Yrd environment (whose store is shared main's) takes minutes, so the captured-target guard refused nearly
   * every real close ("default target for . changed from captured"). A fast-forward only widens what reads as ahead.
   * @level l2 @consumer yrd env close --preserve through the public Bearly preserve function @testonly none */
  test("a target that fast-forwards mid-preserve is accepted and named; a rewind still refuses", async () => {
    const mainRepo = await buildMain()
    const slot = "wt43515"
    const worktreePath = join(sandbox, `main-${slot}`)
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "working\n")
      const captured = (await $`git -C ${mainRepo} rev-parse refs/remotes/origin/main`.text()).trim()
      const tree = (await $`git -C ${mainRepo} rev-parse ${`${captured}^{tree}`}`.text()).trim()
      const moveTo = (parents: string[]) => async () => {
        const next = (
          await $`git -C ${mainRepo} commit-tree ${tree} ${parents.flatMap((p) => ["-p", p])} -m moved`.text()
        ).trim()
        await $`git -C ${mainRepo} update-ref refs/remotes/origin/main ${next}`.quiet()
        return next
      }
      const select = (move: () => Promise<string>, out: string[]) => async () => {
        out.push(await move())
        return new Map([
          [
            ".",
            {
              kind: "branch" as const,
              ref: `refs/heads/${slot}`,
              remote: "origin",
              expectedLocal: head,
              expectedRemote: null,
            },
          ],
        ])
      }

      // A rewind (here: a commit that does not contain the captured target) still refuses, writing nothing.
      const rewound: string[] = []
      const refusal = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: select(moveTo([]), rewound),
      }).then(
        () => "no refusal",
        (error: unknown) => String(error),
      )
      expect(refusal).toContain(
        `preserve: default target for . changed from captured ${captured} to ${rewound[0]}; no refs written`,
      )
      await $`git -C ${mainRepo} update-ref refs/remotes/origin/main ${captured}`.quiet()

      const moved: string[] = []
      const result = await preserveSlotState(worktreePath, slot, mainRepo, {
        quiet: true,
        selectDestinations: select(moveTo([captured]), moved),
      })
      expect(result).toMatchObject({ preserved: true, ref: `refs/heads/${slot}` })
      const named = `preserve: default target for . moved by fast-forward ${captured} -> ${moved[0]}; judged against ${captured}`
      expect(consoleErrorSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toContainEqual(
        expect.stringContaining(named),
      )
      const log = readFileSync(preserveLog(mainRepo), "utf8")
      expect(log).toContain(`target-moved=.:${captured}->${moved[0]}`)
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)
})
