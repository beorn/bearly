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
 * state. Before removing/force-resetting a slot the tooling AUTO-preserves to a
 * durable `refs/archive/<date>/worktree/<label>-<snapshot>` ref (built from a temporary index —
 * never `git stash`), prints it loudly, and continues (exit 0, zero prompts).
 * Fresh creation refuses an orphan slot ref with commits absent from its base;
 * choosing an exact destination does not authorize replacing that ref.
 * Submodule dirt is preserved into the MAIN submodule store so it survives the
 * per-worktree isolated-store teardown.
 *
 * Marked .slow because it shells out to git and does real filesystem work;
 * included in test:vendor / test:all but excluded from test:fast.
 * @reach fs-walk <fixture-only: buildMain and worktrees use the mkdtempSync sandbox>
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest"
import { $ } from "bun"
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync } from "fs"
import { join, dirname } from "path"
import { tmpdir } from "os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import * as worktreeMechanics from "git-super/worktree"

import { createWorktree, removeWorktree, resetWorktree, preserveSlotState } from "../tools/worktree.ts"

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

/** All preserve refs for a slot, in a repo (main or submodule). */
async function preserveRefs(repo: string, slot: string): Promise<string[]> {
  // Interpolate the pattern + format as JS strings so Bun's shell escapes them
  // (no local glob expansion; git receives the literal `*` pattern).
  const pattern = `refs/archive/*/worktree/${slot}-preserve-*`
  const fmt = "%(refname)"
  const res = await $`cd ${repo} && git for-each-ref --format=${fmt} ${pattern}`.nothrow().quiet()
  return res.stdout.toString().trim().split("\n").filter(Boolean)
}

/** Did any console.log line mention the preserve ref? (loud-print proof) */
function loggedRef(): string | undefined {
  for (const call of consoleLogSpy.mock.calls) {
    const line = call.map((a: unknown) => String(a)).join(" ")
    const m = /refs\/archive\/\S*preserve-\S+/.exec(line)
    if (m) return m[0]
  }
  return undefined
}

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
            [".", { ref: `refs/heads/${slot}`, remote: "origin", expectedLocal: head, expectedRemote: null }],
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
      expect(await preserveRefs(mainRepo, slot)).toEqual([])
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
          log: existsSync(join(mainRepo, ".git", "worktree-preserve.log")),
        })
      const destination = (ref: string) => async () =>
        new Map([[".", { ref, remote: "origin", expectedLocal: head, expectedRemote: null }]])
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
                { ref: `refs/heads/${slot}`, remote: "origin", expectedLocal: rootHead, expectedRemote: unrelated },
              ],
              [
                "vendor/sub",
                { ref: "refs/heads/task/issue", remote: "origin", expectedLocal: null, expectedRemote: null },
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
            [".", { ref: `refs/heads/${slot}`, remote: "origin", expectedLocal: rootHead, expectedRemote: null }],
            [
              "vendor/sub",
              { ref: "refs/heads/task/issue", remote: "origin", expectedLocal: null, expectedRemote: null },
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
      expect(await preserveRefs(mainRepo, slot)).toEqual([])
      expect(await preserveRefs(join(mainRepo, "vendor/sub"), slot)).toEqual([])
      expect(readFileSync(join(child, "file.txt"), "utf8")).toBe("child working\n")
    } finally {
      process.chdir(originalCwd)
    }
  }, 60_000)

  /** @failure 30814: remote acceptance followed by a local CAS failure can hide saved bytes and claim success.
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected branch keeps remote custody and source when local CAS refuses", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      const head = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
      writeFileSync(join(worktreePath, "README.md"), "working survives CAS refusal\n")
      const common = (await $`git -C ${mainRepo} rev-parse --path-format=absolute --git-common-dir`.text()).trim()
      const hook = join(common, "hooks/reference-transaction")
      writeFileSync(
        hook,
        '#!/usr/bin/env bun\nif (process.argv[2] === "prepared" && (await Bun.stdin.text()).includes("refs/heads/wt7")) process.exit(1)\n',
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
                  ref: `refs/heads/${slot}`,
                  remote: "origin",
                  expectedLocal: head,
                  expectedRemote: null,
                },
              ],
            ]),
        }),
      ).rejects.toThrow(/update-ref.*refs\/heads\/wt7/u)
      expect((await $`git -C ${mainRepo} rev-parse refs/heads/${slot}`.text()).trim()).toBe(head)
      const remote = join(sandbox, "origin.git")
      expect(await $`git -C ${remote} show refs/heads/${slot}:README.md`.text()).toBe("working survives CAS refusal\n")
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("working survives CAS refusal\n")
      expect(await preserveRefs(mainRepo, slot)).toEqual([])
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
            [".", { ref: `refs/heads/${slot}`, remote: "origin", expectedLocal: rootHead, expectedRemote: null }],
            [
              "vendor/sub",
              { ref: "refs/heads/task/issue", remote: "origin", expectedLocal: null, expectedRemote: null },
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
   * @level l2 @consumer yrd env close through the public Bearly preserve function @testonly none */
  test("selected clean no-op still calls policy and refuses a changed default target", async () => {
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
        await $`git -C ${mainRepo} -c user.name=t -c user.email=t@t commit-tree HEAD^{tree} -p HEAD -m newer`.text()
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
      expect(await preserveRefs(mainRepo, slot)).toEqual([])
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
    await $`git -C ${mainRepo} worktree add --detach ${destination} HEAD`.quiet()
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

    // A path staged at A, then edited to B in the working tree: the receipt must carry the
    // staged-index commit additively (cto plan pin 3) and BOTH versions stay recoverable —
    // B at <ref>:dirt.txt, A at <ref>^2:dirt.txt.
    writeFileSync(join(destination, "dirt.txt"), "preserved across the CLI boundary\n")
    await $`git -C ${destination} add dirt.txt`.quiet()
    writeFileSync(join(destination, "dirt.txt"), "the working-tree version\n")
    const dirty = spawnSync("bun", [cli, "preserve", destination, "--json"], {
      cwd: mainRepo,
      encoding: "utf8",
      timeout: 20_000,
    })
    expect(dirty.status, `${dirty.stdout}\n${dirty.stderr}`).toBe(0)
    const receipt = JSON.parse(dirty.stdout.trim()) as { ref: string; sha: string; index?: string }
    expect(receipt).toMatchObject({
      schema: "bearly-worktree-preserve/1",
      preserved: true,
      reason: "dirty",
      submodules: [],
    })
    expect(receipt.ref).toMatch(/^refs\/archive\/\d{4}-\d{2}-\d{2}\/worktree\//u)
    expect(receipt.index, "the receipt carries the staged-index commit additively (cto plan pin 3)").toMatch(
      /^[0-9a-f]{40}$/u,
    )
    expect((await $`git -C ${mainRepo} show ${`${receipt.ref}:dirt.txt`}`.text()).trim()).toBe(
      "the working-tree version",
    )
    expect((await $`git -C ${mainRepo} show ${`${receipt.ref}^2:dirt.txt`}`.text()).trim()).toBe(
      "preserved across the CLI boundary",
    )
  })

  /** @failure 30715: a slot whose only change is a STAGED gitlink read as clean (the staged check ran only under a
   *   declared exclusion), so `env close --preserve` went on to a removal that refused that same change
   * @level l2 @consumer yrd env close --preserve, through the preserve CLI @testonly none */
  test("the preserve CLI preserves a slot whose only change is a staged gitlink (30715)", async () => {
    const mainRepo = await buildSubmoduleMain()
    const destination = join(sandbox, "candidate")
    await $`git -C ${mainRepo} worktree add --detach ${destination} HEAD`.quiet()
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
    const receipt = JSON.parse(run.stdout.trim()) as { preserved: boolean; ref: string }
    expect(receipt).toMatchObject({ schema: "bearly-worktree-preserve/1", preserved: true, reason: "dirty" })
    expect(await $`git -C ${mainRepo} ls-tree ${receipt.ref} -- vendor/sub`.text()).toContain(pin)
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
    await $`git -C ${mainRepo} worktree add --detach ${destination} HEAD`.quiet()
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
    expect((await $`git -C ${mainRepo} show ${`${result.sha}:README.md`}`.text()).trim()).toBe("preserved root dirt")
    expect(await $`git -C ${mainRepo} ls-tree ${result.sha!} -- vendor/sub`.text()).toContain(pin)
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
   * @level l2 @consumer #27037 partial preservation failure @testonly none */
  test.each(["before", "after", "source", "publication", "readback"] as const)(
    "a recovery write failing %s names the failure and retained recovery",
    async (phase) => {
      const mainRepo = await buildSubmoduleMain(true)
      const originalCwd = process.cwd()
      const originalPath = process.env.PATH
      const worktreePath = join(sandbox, "main-wt5")
      const primaryParent = join(mainRepo, "vendor/sub")
      const primaryLeaf = join(primaryParent, "apps/maddoc")
      try {
        process.chdir(mainRepo)
        await createWorktree("wt5", undefined, { base: "HEAD", install: false, direnv: false, hooks: false })
        const sourceLeaf = join(worktreePath, "vendor/sub/apps/maddoc")
        writeFileSync(join(sourceLeaf, "file.txt"), "leaf saved before parent failure\n")
        if (phase === "publication") {
          const destination = (await $`git -C ${primaryParent} remote get-url origin`.text()).trim()
          const common = (
            await $`git -C ${destination} rev-parse --path-format=absolute --git-common-dir`.text()
          ).trim()
          const hook = join(common, "hooks/pre-receive")
          mkdirSync(dirname(hook), { recursive: true })
          writeFileSync(
            hook,
            '#!/usr/bin/env bun\nprocess.stderr.write("fixture rejects archive publication\\n"); process.exit(1)\n',
          )
          chmodSync(hook, 0o755)
        } else if (phase === "before") {
          const parentCommon = (
            await $`git -C ${primaryParent} rev-parse --path-format=absolute --git-common-dir`.text()
          ).trim()
          const hook = join(parentCommon, "hooks/reference-transaction")
          mkdirSync(dirname(hook), { recursive: true })
          writeFileSync(
            hook,
            '#!/usr/bin/env bun\nif (process.argv[2] === "prepared" && (await Bun.stdin.text()).includes("refs/archive/")) process.exit(1)\n',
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
const marker = ${JSON.stringify(join(sandbox, "parent-archive-published"))}
if (${JSON.stringify(phase)} === "readback" && args[1] === ${JSON.stringify(primaryParent)} && args.includes("fetch") && args.includes("--dry-run") && args.some(a => a.startsWith("+refs/archive/")) && await Bun.file(marker).exists()) {
  process.stderr.write("fixture cannot read archive after publication\\n"); process.exit(74)
}
const result = Bun.spawnSync([${JSON.stringify(git)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
if (${JSON.stringify(phase)} === "readback") {
  if (result.exitCode === 0 && args[1] === ${JSON.stringify(primaryParent)} && args.includes("push") && args.some(a => a.includes(":refs/archive/"))) await Bun.write(marker, "published")
} else if (result.exitCode === 0 && args[1] === ${JSON.stringify(phase === "source" ? sourceLeaf : primaryParent)} && args.includes("update-ref") && args.some(a => a.startsWith("refs/archive/"))) {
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
        const operation =
          phase === "publication" || phase === "readback" ? "archive publication/readback" : "update-ref"
        const recoveryStore = phase === "source" ? sourceLeaf : primaryLeaf
        expect((failure as Error).message).toContain(operation)
        expect((failure as Error).message).toContain(phase === "source" ? sourceLeaf : primaryParent)
        const refs = await preserveRefs(recoveryStore, "wt5")
        expect(refs).toHaveLength(1)
        expect(await $`git -C ${recoveryStore} show ${refs[0]! + ":file.txt"}`.text()).toBe(
          "leaf saved before parent failure\n",
        )
        expect((failure as Error).message).toContain(recoveryStore + ":" + refs[0]!)
        if (phase === "after" || phase === "publication" || phase === "readback") {
          const parentRefs = await preserveRefs(primaryParent, "wt5")
          expect(parentRefs).toHaveLength(1)
          expect((failure as Error).message).toContain(primaryParent + ":" + parentRefs[0]!)
        }
        expect(readFileSync(join(sourceLeaf, "file.txt"), "utf8")).toBe("leaf saved before parent failure\n")
        expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
        const rootCommon = (await $`git -C ${mainRepo} rev-parse --path-format=absolute --git-common-dir`.text()).trim()
        const log = readFileSync(join(rootCommon, "worktree-preserve.log"), "utf8")
        expect(log).toContain("status=failed")
        expect(log).toContain(recoveryStore + ":" + refs[0]!)
        expect(log).toContain(operation)
      } finally {
        process.env.PATH = originalPath
        process.chdir(originalCwd)
      }
    },
    60_000,
  )

  /** @failure remove/reset loses clean child commits or nested dirty/ahead work from the durable child store
   * @level l2 @consumer #27037 worktree cleanup recovery @testonly none */
  test.each([
    ["remove", "clean-child-ahead"],
    ["reset", "clean-child-ahead"],
    ["remove", "nested-dirty"],
    ["reset", "nested-dirty"],
    ["remove", "nested-ahead"],
    ["reset", "nested-ahead"],
    ["remove-keep-branch", "clean-child-ahead"],
  ] as const)(
    "%s preserves %s in the primary submodule store",
    async (operation, shape) => {
      const mainRepo = await buildSubmoduleMain(true)
      const originalCwd = process.cwd()
      const slot = "wt5"
      const worktreePath = join(sandbox, "main-wt5")
      const relativeTarget = shape === "clean-child-ahead" ? "vendor/sub" : "vendor/sub/apps/maddoc"
      const source = join(worktreePath, relativeTarget)
      const primary = join(mainRepo, relativeTarget)
      const bytes = `${operation} ${shape} private work\n`
      let privateTip: string | undefined
      try {
        process.chdir(mainRepo)
        await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
        writeFileSync(join(source, "file.txt"), bytes)
        if (shape !== "nested-dirty") {
          await $`git -C ${source} config user.email t@t`.quiet()
          await $`git -C ${source} config user.name t`.quiet()
          await commitAll(source, "private-child-work")
          privateTip = (await $`git -C ${source} rev-parse HEAD`.text()).trim()
          expect((await $`git -C ${source} status --porcelain`.text()).trim()).toBe("")
        }

        if (operation.startsWith("remove")) {
          await removeWorktree(slot, { force: true, deleteBranch: operation === "remove" })
        } else await resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })

        // A recreated path or root gitlink alone does not retain child objects.
        const refs = await preserveRefs(primary, slot)
        expect(refs).toHaveLength(1)
        const ref = refs[0]!
        expect(await $`git -C ${primary} show ${ref + ":file.txt"}`.text()).toBe(bytes)
        const destination = (await $`git -C ${primary} remote get-url origin`.text()).trim()
        expect((await $`git -C ${destination} rev-parse ${ref}`.text()).trim()).toBe(
          (await $`git -C ${primary} rev-parse ${ref}`.text()).trim(),
        )
        expect(await $`git -C ${destination} show ${ref + ":file.txt"}`.text()).toBe(bytes)
        if (privateTip !== undefined) {
          expect((await $`git -C ${primary} cat-file -t ${privateTip}`.text()).trim()).toBe("commit")
          await $`git -C ${primary} merge-base --is-ancestor ${privateTip} ${ref}`.quiet()
        }
        const rootRefs = await preserveRefs(mainRepo, slot)
        expect(rootRefs).toHaveLength(1)
        expect((await $`git -C ${join(sandbox, "origin.git")} rev-parse ${rootRefs[0]!}`.text()).trim()).toBe(
          (await $`git -C ${mainRepo} rev-parse ${rootRefs[0]!}`.text()).trim(),
        )
        const childPrimary = join(mainRepo, "vendor/sub")
        const childRefs = await preserveRefs(childPrimary, slot)
        expect(childRefs).toHaveLength(1)
        const childTip = (await $`git -C ${childPrimary} rev-parse ${childRefs[0]!}`.text()).trim()
        expect((await $`git -C ${mainRepo} rev-parse ${rootRefs[0]! + ":vendor/sub"}`.text()).trim()).toBe(childTip)
        if (shape !== "clean-child-ahead") {
          const leafTip = (await $`git -C ${primary} rev-parse ${ref}`.text()).trim()
          expect((await $`git -C ${childPrimary} rev-parse ${childRefs[0]! + ":apps/maddoc"}`.text()).trim()).toBe(
            leafTip,
          )
        }
        expect(
          consoleLogSpy.mock.calls.some((args: unknown[]) =>
            args.some((arg: unknown) => String(arg).includes(ref.replace("refs/heads/", ""))),
          ),
        ).toBe(true)
        const common = (await $`git -C ${mainRepo} rev-parse --path-format=absolute --git-common-dir`.text()).trim()
        const log = readFileSync(join(common, "worktree-preserve.log"), "utf8")
        expect(log).toContain(ref.replace("refs/heads/", ""))
        expect(log).toContain(relativeTarget + "@")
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
          const refsBefore = await preserveRefs(mainRepo, "wt5")
          await resetWorktree("wt5", { destination, force: true, install: true, direnv: false, hooks: false })
          expect(existsSync(oldOutput)).toBe(false)
          expect(consoleLogSpy.mock.calls.flat().join("\n")).toContain("disposable: node_modules")
          expect(await preserveRefs(mainRepo, "wt5")).toEqual(refsBefore)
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
          await resetWorktree("wt5", { destination, force: true, install: true, direnv: false, hooks: false })
          expect(existsSync(join(repository, payload))).toBe(false)
          expect(consoleLogSpy.mock.calls.flat().join("\n")).toContain("disposable: vendor/sub/packages/local/dist")
          const rootPreserved = await preserveRefs(mainRepo, "wt5")
          const childPreserved = await preserveRefs(join(mainRepo, "vendor/sub"), "wt5")
          expect(rootPreserved).toHaveLength(1)
          expect(childPreserved).toHaveLength(1)
          expect(await $`git -C ${mainRepo} show ${rootPreserved[0]! + ":README.md"}`.text()).toBe(
            "tracked dirt before admission\n",
          )
          expect(
            await $`git -C ${join(mainRepo, "vendor/sub")} show ${childPreserved[0]! + ":packages/local/package.json"}`.text(),
          ).toBe(authoredPackage)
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
        const admitted = runRemove(
          "--force",
          destination,
          "--admit",
          "--delete-branch",
          "--preserve-label",
          "wt5-generated-output",
        )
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
      await removeWorktree(destination, { force: true, deleteBranch: true, preserveLabel: "wt5-generated-output" })
      expect(existsSync(destination)).toBe(false)
      const saved = (
        await $`git -C ${mainRepo} for-each-ref --format=${"%(refname)"} ${"refs/archive/*/worktree/wt5-generated-output-*"}`.text()
      ).trim()
      expect(saved).toMatch(/^refs\/archive\//u)
      expect(await $`git -C ${mainRepo} show ${saved + ":README.md"}`.text()).toBe("tracked dirt to preserve\n")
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
      const result = await preserveSlotState(worktreePath, "wt5", mainRepo, { quiet: true })
      expect(result.preserved).toBe(true)
      expect(result.reason).toBe("dirty")
      expect(result.skipped).toEqual([expect.objectContaining({ path: "vendor/sub", head: childHead })])
      expect(result.skipped?.[0]?.reason).toContain("no primary store")
      expect(result.submodules).toEqual([])
      expect(await $`git -C ${mainRepo} show ${result.ref ?? ""}:README.md`.text()).toBe("root dirt to preserve\n")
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

  test("reset --force PRESERVES uncommitted work to wip/<slot>-preserve-* (does not discard)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

      // Uncommitted work in the slot (tracked-modified + untracked-new).
      writeFileSync(join(worktreePath, "README.md"), "main\ndirty-edit\n")
      writeFileSync(join(worktreePath, "scratch.txt"), "precious-uncommitted\n")

      // Reset --force must NOT throw / exit — it preserves and continues.
      await resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })

      // Slot is recreated clean at origin/main.
      expect(existsSync(worktreePath)).toBe(true)
      const dirtyAfter = (await $`cd ${worktreePath} && git status --short`.text()).trim()
      expect(dirtyAfter).toBe("")

      // Exactly one preserve ref, and it carries the EXACT dirty content.
      const refs = await preserveRefs(mainRepo, slot)
      expect(refs.length).toBe(1)
      const ref = refs[0]!
      const readme = await $`cd ${mainRepo} && git show ${ref}:README.md`.text()
      expect(readme).toBe("main\ndirty-edit\n")
      const scratch = await $`cd ${mainRepo} && git show ${ref}:scratch.txt`.text()
      expect(scratch).toBe("precious-uncommitted\n")

      // Loud: the ref was printed to the operator.
      expect(loggedRef()).toBeDefined()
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
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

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

      // Force-remove must preserve and continue; the worktree and its index are gone afterwards.
      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)
      expect((await $`git -C ${mainRepo} rev-parse refs/heads/wip/legacy-save`.text()).trim()).toBe(legacyTip)

      // One preserve ref; the working-tree version is its tree, as before.
      const refs = (await $`git -C ${mainRepo} for-each-ref --format=${"%(refname)"} refs/archive/`.text())
        .trim()
        .split("\n")
        .filter(Boolean)
      expect(refs.length).toBe(1)
      const ref = refs[0]!
      expect(ref).toMatch(/^refs\/archive\/\d{4}-\d{2}-\d{2}\/worktree\/wt6-preserve-.*-[0-9a-f]{40}$/u)
      expect(await $`cd ${mainRepo} && git show ${ref}:README.md`.text()).toBe("main\nworking-B\n")
      expect(await $`git -C ${mainRepo} show ${ref + ":untracked.txt"}`.text()).toBe("untracked-C\n")
      const remote = join(sandbox, "origin.git")
      expect((await $`git -C ${remote} rev-parse ${ref}`.text()).trim()).toBe(
        (await $`git -C ${mainRepo} rev-parse ${ref}`.text()).trim(),
      )
      expect(await $`git -C ${remote} show ${ref + ":README.md"}`.text()).toBe("main\nworking-B\n")
      expect(await $`git -C ${remote} show ${ref + "^2:README.md"}`.text()).toBe("main\nstaged-A\n")
      expect(await $`git -C ${remote} show ${ref + ":untracked.txt"}`.text()).toBe("untracked-C\n")

      // BOTH versions are reachable from the durable ref: the staged blob too, not only the working-tree blob.
      const reachable = (await $`cd ${mainRepo} && git rev-list --objects ${ref}`.text())
        .split("\n")
        .map((line) => line.split(" ")[0])
      expect(reachable, "the working-tree blob is reachable from the preserve ref").toContain(workingBlob)
      expect(reachable, "the staged blob is reachable from the preserve ref").toContain(stagedBlob)
      // The staged version is the ref's second parent, parented at HEAD like the preserve commit itself.
      expect(await $`cd ${mainRepo} && git show ${ref}^2:README.md`.text()).toBe("main\nstaged-A\n")
      const parents = (await $`cd ${mainRepo} && git rev-list --parents -n 1 ${ref}`.text()).trim().split(" ")
      expect(parents).toHaveLength(3)
      expect((await $`cd ${mainRepo} && git rev-parse ${ref}^2^`.text()).trim()).toBe(parents[1])
      // Loud: the ref and the staged read were printed to the operator.
      expect(loggedRef()).toBeDefined()
      expect(
        consoleLogSpy.mock.calls.some((call: unknown[]) =>
          call
            .map((a) => String(a))
            .join(" ")
            .includes(`git show ${ref.replace("refs/heads/", "")}^2:<path>`),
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
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false, base: "HEAD" })
      const worktreeSub = join(worktreePath, "vendor/sub")
      writeFileSync(join(worktreeSub, "file.txt"), "staged-A\n")
      await $`cd ${worktreeSub} && git add file.txt`.quiet()
      const stagedBlob = (await $`cd ${worktreeSub} && git rev-parse :file.txt`.text()).trim()
      writeFileSync(join(worktreeSub, "file.txt"), "working-B\n")

      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      const mainSub = join(mainRepo, "vendor/sub")
      const subRefs = await preserveRefs(mainSub, slot)
      expect(subRefs.length).toBe(1)
      const subRef = subRefs[0]!
      expect(await $`cd ${mainSub} && git show ${subRef}:file.txt`.text()).toBe("working-B\n")
      expect(await $`cd ${mainSub} && git show ${subRef}^2:file.txt`.text()).toBe("staged-A\n")
      const reachable = (await $`cd ${mainSub} && git rev-list --objects ${subRef}`.text())
        .split("\n")
        .map((line) => line.split(" ")[0])
      expect(reachable).toContain(stagedBlob)
      // The superproject preserve ref still threads its gitlink to the sub preserve commit.
      const superRefs = await preserveRefs(mainRepo, slot)
      expect(superRefs.length).toBe(1)
      const gitlink = (await $`cd ${mainRepo} && git ls-tree ${superRefs[0]!} vendor/sub`.text()).trim()
      expect(gitlink).toContain((await $`cd ${mainSub} && git rev-parse ${subRef}`.text()).trim())
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure an ordinary preserve grows a second parent it does not need, changing every recovery ref's shape (29101)
   * @level l2 @consumer @i/16-work-lifecycle/29101-bearly-preserve-loses-a-divergent-index-version @testonly none */
  test("a preserve whose index equals the working tree or HEAD keeps the single-parent commit it always had (29101)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt7"
    const worktreePath = join(sandbox, "main-wt7")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      // Unstaged edit: the index equals HEAD.
      writeFileSync(join(worktreePath, "README.md"), "main\ndirty-edit\n")
      const unstaged = await preserveSlotState(worktreePath, slot, mainRepo, {
        includeAhead: false,
        label: `${slot}-unstaged`,
      })
      expect(unstaged.preserved).toBe(true)
      expect(unstaged.index).toBeUndefined()
      expect(
        (await $`cd ${mainRepo} && git rev-list --parents -n 1 ${unstaged.sha}`.text()).trim().split(" "),
      ).toHaveLength(2)
      expect(await $`cd ${mainRepo} && git show ${unstaged.sha}:README.md`.text()).toBe("main\ndirty-edit\n")
      // Staged edit equal to the working tree: the index equals the working-tree snapshot.
      await $`cd ${worktreePath} && git add README.md`.quiet()
      const staged = await preserveSlotState(worktreePath, slot, mainRepo, {
        includeAhead: false,
        label: `${slot}-staged`,
      })
      expect(staged.preserved).toBe(true)
      expect(staged.index).toBeUndefined()
      expect(
        (await $`cd ${mainRepo} && git rev-list --parents -n 1 ${staged.sha}`.text()).trim().split(" "),
      ).toHaveLength(2)
      expect(await $`cd ${mainRepo} && git show ${staged.sha}:README.md`.text()).toBe("main\ndirty-edit\n")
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
      const merge = await $`cd ${worktreePath} && git merge other`.nothrow().quiet()
      expect(merge.exitCode).not.toBe(0)
      expect((await $`cd ${worktreePath} && git ls-files --unmerged`.text()).trim()).not.toBe("")

      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      const refs = await preserveRefs(mainRepo, slot)
      expect(refs.length).toBe(1)
      const ref = refs[0]!
      // The ref's tree holds the working tree as it was, conflict markers included; the index resolved to stage 2,
      // which here equals HEAD's version, so no second parent.
      expect(await $`cd ${mainRepo} && git show ${ref}:README.md`.text()).toContain("<<<<<<<")
      expect((await $`cd ${mainRepo} && git rev-list --parents -n 1 ${ref}`.text()).trim().split(" ")).toHaveLength(2)
      const log = readFileSync(join(mainRepo, ".git", "worktree-preserve.log"), "utf8")
      const line = log.split("\n").find((entry) => entry.includes(`ref=${ref.replace("refs/heads/", "")}`))
      expect(line, log).toBeDefined()
      expect(line).toContain("unmerged=README.md:")
      expect(line).toContain(`/${rightBlob}`)
      // The tabbed path survives whole, with no stage 1 (add/add) and the other side's blob as stage 3.
      expect(line).toContain(`${tabbed}:-/${rightTabbedBlob}`)
      expect(await $`cd ${mainRepo} && git show ${`${ref}:${tabbed}`}`.text()).toContain("<<<<<<<")
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("reset --force PRESERVES ahead-of-origin/main commits", async () => {
    const mainRepo = await buildMain()
    const slot = "wt6"
    const worktreePath = join(sandbox, "main-wt6")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })

      writeFileSync(join(worktreePath, "feature.txt"), "shipped\n")
      await $`cd ${worktreePath} && git add feature.txt && git commit -qm "ahead work"`.quiet()
      const aheadTip = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()

      await resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })

      const refs = await preserveRefs(mainRepo, slot)
      expect(refs.length).toBe(1)
      const ref = refs[0]!
      // Clean-but-ahead → ref points directly at the ahead tip (no snapshot commit).
      const refSha = (await $`cd ${mainRepo} && git rev-parse ${ref}`.text()).trim()
      expect(refSha).toBe(aheadTip)
      const body = await $`cd ${mainRepo} && git show ${ref}:feature.txt`.text()
      expect(body).toBe("shipped\n")

      // Slot recreated at origin/main (0 ahead).
      const aheadAfter = parseInt(
        (await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim(),
        10,
      )
      expect(aheadAfter).toBe(0)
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

      expect(await preserveRefs(mainRepo, slot)).toEqual([])
      const aheadAfter = (await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim()
      expect(aheadAfter).toBe("0")
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /** @failure an ahead commit whose change main lacks is treated as merged and dropped without a recovery ref
   * @level l2 @consumer #42528 patch-id proof keeps unmerged work @testonly none */
  test("reset --force still preserves when one ahead commit has no patch-equivalent on main (#42528)", async () => {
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
      await $`cd ${mainRepo} && git cherry-pick -x ${landed} && git push -q origin main && git fetch -q origin`.quiet()

      await resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })

      const refs = await preserveRefs(mainRepo, slot)
      expect(refs.length).toBe(1)
      expect((await $`cd ${mainRepo} && git rev-parse ${refs[0]!}`.text()).trim()).toBe(aheadTip)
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
      await removeWorktree(slot, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      // The submodule preserve ref lives durably in the MAIN submodule store.
      const subRefs = await preserveRefs(mainSub, slot)
      expect(subRefs.length).toBe(1)
      const subRef = subRefs[0]!
      const filetxt = await $`cd ${mainSub} && git show ${subRef}:file.txt`.text()
      expect(filetxt).toBe("modified-in-worktree\n")
      const extratxt = await $`cd ${mainSub} && git show ${subRef}:extra.txt`.text()
      expect(extratxt).toBe("untracked-precious\n")

      // The superproject preserve ref threads its gitlink to the sub preserve commit.
      const superRefs = await preserveRefs(mainRepo, slot)
      expect(superRefs.length).toBe(1)
      const gitlink = (await $`cd ${mainRepo} && git ls-tree ${superRefs[0]!} vendor/sub`.text()).trim()
      const subTip = (await $`cd ${mainSub} && git rev-parse ${subRef}`.text()).trim()
      expect(gitlink).toContain(subTip)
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

      const preservesBefore = await preserveRefs(mainRepo, slot)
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
      expect(await preserveRefs(mainRepo, slot)).toEqual(preservesBefore)

      // Even when origin contains the work, an explicit older base must not
      // overwrite it. The decision belongs to the selected base, not origin/main.
      await $`cd ${mainRepo} && git push -q origin ${orphanTip}:refs/heads/main && git fetch -q origin main`.quiet()
      await expect(recreate(originalBase)).rejects.toThrow(/process.exit unexpectedly called with "1"/)
      expect(existsSync(worktreePath)).toBe(false)
      expect((await $`cd ${mainRepo} && git rev-parse refs/heads/${slot}`.text()).trim()).toBe(orphanTip)

      // A base containing the slot's commits is safe and needs no preservation.
      await recreate()
      expect((await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()).toBe(orphanTip)
      expect(await preserveRefs(mainRepo, slot)).toEqual(preservesBefore)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  /**
   * @failure git worktree --force builds refs/heads/wip//absolute/path when the caller passes a path
   * @level l2
   * @consumer vendor/bearly/tools/worktree.ts removeWorktree preserveSlotState — production default label
   */
  test("removeWorktree --force with an absolute path preserves to the same valid slot ref as the bare name (23216)", async () => {
    const mainRepo = await buildMain()
    const slot = "wt5"
    const worktreePath = join(sandbox, "main-wt5")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "scratch.txt"), "absolute-path-precious\n")

      await removeWorktree(worktreePath, { force: true })
      expect(existsSync(worktreePath)).toBe(false)

      const refs = await preserveRefs(mainRepo, slot)
      expect(refs).toEqual([expect.stringMatching(/^refs\/archive\/\d{4}-\d{2}-\d{2}\/worktree\/wt5-preserve-/)])
      const scratch = await $`cd ${mainRepo} && git show ${refs[0]!}:scratch.txt`.text()
      expect(scratch).toBe("absolute-path-precious\n")
      expect(refs[0]!.includes("//")).toBe(false)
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
      expect(await preserveRefs(mainRepo, slot)).toEqual([])
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)
})
