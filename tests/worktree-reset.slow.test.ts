/**
 * Round-trip test for `bun worktree reset <name>`.
 *
 * Scenario:
 *   1. Build a superproject repo.
 *   2. Create a worktree via createWorktree().
 *   3. Make uncommitted modifications in the worktree.
 *   4. Add a local commit ahead of origin/main in the worktree.
 *   5. Call resetWorktree(name, { force: true }).
 *   6. #42593: reset --force recreates the slot's own branch, the only place its unsaved work may be kept, so over
 *      that work it refuses before any ref write; a slot with nothing unsaved resets clean to origin/main.
 *
 * Marked .slow because it shells out to git and does real filesystem work.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest"
import { $ } from "bun"
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdirSync,
  symlinkSync,
  readlinkSync,
  renameSync,
} from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { createWorktree, removeWorktree, resetWorktree } from "../tools/worktree.ts"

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

/** Push one commit ahead of origin/main to origin/<branch> from a separate clone (another agent's stale push). */
async function publishStaleCommit(upstream: string, branch: string, file: string, body: string): Promise<void> {
  const publisher = join(sandbox, `publisher-${branch.replaceAll("/", "-")}`)
  await $`git clone -q ${upstream} ${publisher}`.quiet()
  await $`git -C ${publisher} config user.email t@t`.quiet()
  await $`git -C ${publisher} config user.name t`.quiet()
  writeFileSync(join(publisher, file), body)
  await commitAll(publisher, "stale prior-agent commit")
  await $`git -C ${publisher} push -q origin ${`HEAD:refs/heads/${branch}`}`.quiet()
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "wt-reset-"))
  consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {})
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  consoleLogSpy.mockRestore()
  consoleErrorSpy.mockRestore()
  if (sandbox && existsSync(sandbox)) {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

describe("worktree reset round-trip", () => {
  /** @failure a generated file changes into a directory after admission and its notes are removed
   * @level l2 @consumer #44851 reset and remove @testonly none */
  test.each(["reset", "remove"] as const)("%s keeps payload substituted after admission", async (verb) => {
    const mainRepo = join(sandbox, "main")
    const destination = join(sandbox, "main-wt3")
    const pointer = join(destination, ".hab-root")
    const note = join(pointer, "notes.txt")
    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, ".gitignore"), ".hab-root\n")
    await commitAll(mainRepo, "seed")
    const upstream = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstream}`.quiet()
    await $`git -C ${mainRepo} remote add origin ${upstream}`.quiet()
    await $`git -C ${mainRepo} push -q origin main`.quiet()

    const originalCwd = process.cwd()
    const failOnExit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`worktree command exited ${String(code)}`)
    })
    try {
      process.chdir(mainRepo)
      const options = {
        destination,
        install: false,
        direnv: false,
        hooks: false,
        regenerates: [{ path: ".hab-root", kind: "file" }],
      } as const
      await createWorktree("wt3", undefined, options)
      writeFileSync(pointer, "generated pointer\n")
      const run = (admitOnly: boolean) =>
        verb === "reset"
          ? resetWorktree("wt3", { ...options, force: true, admitOnly })
          : removeWorktree(destination, { regenerates: options.regenerates, admitOnly })
      await run(true)
      const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()

      // Bearly emits this after its final ignored-content check and before handing the checkout to Git Super.
      let substituted = false
      consoleLogSpy.mockImplementation((line: unknown) => {
        if (!String(line).includes("Removing worktree...")) return
        renameSync(pointer, join(sandbox, "original-pointer"))
        mkdirSync(pointer)
        writeFileSync(note, "authored after admission\n")
        substituted = true
      })
      const outcome = await run(false).catch((error: unknown) => error)
      expect(substituted).toBe(true)
      expect(readFileSync(note, "utf8")).toBe("authored after admission\n")
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      expect(outcome).toBeInstanceOf(Error)
      expect(
        consoleLogSpy.mock.calls.some(([line]: unknown[]) =>
          String(line).includes('regenerated output ".hab-root" changed kind'),
        ),
      ).toBe(true)
    } finally {
      failOnExit.mockRestore()
      process.chdir(originalCwd)
    }
  })

  /** @failure admission mutates, drops caller outputs, or misses a payload arriving before reset
   * @level l2 @consumer #26139 root admission before Hab retirement @testonly none */
  test("caller-regenerated metadata admits without writes; reset rechecks new payload and remove shares admission", async () => {
    const mainRepo = join(sandbox, "main")
    const destination = join(sandbox, "wt-@dev3")
    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, ".gitignore"), ".hab-root\npm\nbuild-info.gen.json\n.cache\nderived\nprecious.bin\n")
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    writeFileSync(join(mainRepo, "package.json"), '{"name":"admit-fixture","version":"1.0.0"}\n')
    await commitAll(mainRepo, "seed")
    const upstream = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstream}`.quiet()
    await $`git -C ${mainRepo} remote add origin ${upstream}`.quiet()
    await $`git -C ${mainRepo} push -q origin main`.quiet()
    const originalCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      const options = {
        destination,
        force: true,
        install: false,
        direnv: false,
        hooks: false,
        regenerates: [
          { path: ".hab-root", kind: "file" },
          { path: "pm", kind: "symlink" },
          { path: "build-info.gen.json", kind: "file" },
          { path: ".cache/build-id", kind: "file" },
          { path: "absent", kind: "file" },
          "derived",
        ],
      } as const
      await createWorktree("wt3", undefined, options)
      writeFileSync(join(destination, ".hab-root"), "owned habitat\n")
      symlinkSync(sandbox, join(destination, "pm"))
      writeFileSync(join(destination, "build-info.gen.json"), "{}\n")
      mkdirSync(join(destination, "derived"))
      writeFileSync(join(destination, "derived", "output"), "generated\n")
      const refs = await $`git -C ${mainRepo} show-ref`.text()
      const registration = await $`git -C ${mainRepo} worktree list --porcelain`.text()
      await resetWorktree("wt3", { ...options, admitOnly: true })
      for (const path of ["", ".", "..", "../outside", sandbox]) {
        await expect(resetWorktree("wt3", { ...options, admitOnly: true, regenerates: [path] })).rejects.toThrow(
          "regenerated path",
        )
      }
      // Caller outputs remain provable even if changed inputs invalidate vendor setup outputs.
      writeFileSync(join(destination, "package.json"), '{"name":"admit-fixture","version":"2.0.0"}\n')
      await resetWorktree("wt3", { ...options, install: true, admitOnly: true })
      const cli = (preparedBase?: string) =>
        spawnSync(
          process.execPath,
          [
            fileURLToPath(new URL("../tools/worktree.ts", import.meta.url)),
            "reset",
            "wt3",
            "--destination",
            destination,
            "--force",
            "--no-install",
            "--no-direnv",
            "--no-hooks",
            "--admit",
            "--regenerates",
            JSON.stringify(options.regenerates),
          ],
          {
            cwd: mainRepo,
            encoding: "utf8",
            env: {
              ...process.env,
              ...(preparedBase === undefined ? {} : { BEARLY_WORKTREE_PREPARED_BASE_SHA: preparedBase }),
            },
          },
        )
      const invalidBase = cli("refs/heads/admission-missing-base")
      expect(invalidBase.status).toBe(2)
      expect(invalidBase.stderr).toContain("refs/heads/admission-missing-base")
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      expect(readFileSync(join(destination, "package.json"), "utf8")).toBe(
        '{"name":"admit-fixture","version":"2.0.0"}\n',
      )
      expect(cli().status).toBe(0)
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      expect(await $`git -C ${mainRepo} worktree list --porcelain`.text()).toBe(registration)
      expect(readFileSync(join(destination, ".hab-root"), "utf8")).toBe("owned habitat\n")
      expect(readlinkSync(join(destination, "pm"))).toBe(sandbox)
      for (const path of [".hab-root", "pm", "build-info.gen.json"]) {
        const target = join(destination, path)
        const original = join(sandbox, `${path}.original`)
        renameSync(target, original)
        mkdirSync(target)
        writeFileSync(join(target, "notes.txt"), "authored payload\n")
        const refused = cli()
        expect(refused.status).toBe(2)
        expect(refused.stderr).toContain(path)
        await expect(
          removeWorktree(destination, {
            force: true,
            admitOnly: true,
            regenerates: [...options.regenerates, `./${path}`],
          }),
        ).rejects.toThrow(path)
        expect(readFileSync(join(target, "notes.txt"), "utf8")).toBe("authored payload\n")
        renameSync(target, join(sandbox, `${path}.payload`))
        renameSync(original, target)
      }
      symlinkSync(sandbox, join(destination, ".cache"))
      const wrongParent = cli()
      expect(wrongParent.status).toBe(2)
      expect(wrongParent.stderr).toContain(".cache/build-id")
      renameSync(join(destination, ".cache"), join(sandbox, "cache-link"))
      writeFileSync(join(destination, "precious.bin"), "arrived after admission\n")
      const refused = cli()
      expect(refused.status).toBe(2)
      expect(refused.stderr).toContain("precious.bin")
      await expect(resetWorktree("wt3", options)).rejects.toThrow("precious.bin")
      expect(readFileSync(join(destination, "precious.bin"), "utf8")).toBe("arrived after admission\n")
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refs)
      rmSync(join(destination, "precious.bin"))
      await expect(removeWorktree(destination, { force: true })).rejects.toThrow(".hab-root")
      await removeWorktree(destination, {
        force: true,
        preserveLabel: "declared-remove",
        regenerates: options.regenerates,
      })
      expect(existsSync(destination)).toBe(false)
      expect(existsSync(join(mainRepo, "README.md"))).toBe(true)
      const missingRefs = await $`git -C ${mainRepo} show-ref`.text()
      await resetWorktree("wt3", { ...options, admitOnly: true })
      expect(existsSync(destination)).toBe(false)
      expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(missingRefs)
    } finally {
      process.chdir(originalCwd)
    }
  })

  /** @failure an explicit reset path reaches preservation/removal without safe registration
   * @level l2 @consumer #26139 root worktree reset composition @testonly none */
  test.each(["relative", "main", "caller", "unregistered", "ambiguous"] as const)(
    "reset refuses %s destination before changing bytes or refs",
    async (kind) => {
      const mainRepo = join(sandbox, "main")
      await initRepo(mainRepo)
      writeFileSync(join(mainRepo, "README.md"), "main\n")
      await commitAll(mainRepo, "main-init")
      const upstreamRepo = join(sandbox, "origin.git")
      await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
      await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()
      const worktreePath = join(sandbox, "wt-@dev3")
      const origCwd = process.cwd()
      try {
        process.chdir(mainRepo)
        await createWorktree("wt3", undefined, {
          destination: worktreePath,
          install: false,
          direnv: false,
          hooks: false,
        })
        writeFileSync(join(worktreePath, "payload.txt"), "keep these exact bytes\n")
        let destination = worktreePath
        if (kind === "relative") destination = "wt-@dev3"
        if (kind === "main") destination = mainRepo
        if (kind === "caller") process.chdir(worktreePath)
        if (kind === "unregistered") {
          destination = join(sandbox, "other-repository")
          await initRepo(destination)
          writeFileSync(join(destination, "README.md"), "foreign\n")
          await commitAll(destination, "foreign-init")
        }
        if (kind === "ambiguous") {
          const duplicate = join(sandbox, "duplicate")
          await $`cd ${mainRepo} && git worktree add -q -b duplicate ${duplicate}`.quiet()
          const gitdir = readFileSync(join(duplicate, ".git"), "utf8")
            .trim()
            .replace(/^gitdir: /, "")
          writeFileSync(join(gitdir, "gitdir"), join(worktreePath, ".git") + "\n")
          const registry = await $`cd ${mainRepo} && git worktree list --porcelain`.text()
          expect(registry.split("\n").filter((line) => line === `worktree ${worktreePath}`)).toHaveLength(2)
        }
        const before = await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()
        await expect(
          resetWorktree("wt3", { destination, force: true, install: false, direnv: false, hooks: false }),
        ).rejects.toThrow(/absolute|inside|main repo|not registered|ambiguous/i)
        expect(readFileSync(join(worktreePath, "payload.txt"), "utf8")).toBe("keep these exact bytes\n")
        expect(await $`cd ${mainRepo} && git for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(before)
        expect(existsSync(join(worktreePath, ".git"))).toBe(true)
      } finally {
        process.chdir(origCwd)
      }
    },
    60_000,
  )

  // #26139: the same recovery contract must hold at the exact registered path;
  // legacy-only round trips miss a reset recreating a differently named folder.
  // #42593 (@cto ec4d8055): unsaved work is kept only on the tree's own issue branch, never a refs/archive copy, and
  // reset --force recreates (deletes) that branch, so over uncommitted + ahead work it refuses before any ref write.
  test.each(["legacy", "relocated"] as const)(
    "reset --force at %s path REFUSES over uncommitted + ahead work and keeps the slot, its dirt and its branch",
    async (location) => {
      const mainRepo = join(sandbox, "main")

      // Build the upstream repo and push origin/main
      await initRepo(mainRepo)
      writeFileSync(join(mainRepo, "README.md"), "main\n")
      await commitAll(mainRepo, "main-init")
      // Set up a fake remote so the worktree can have an origin/main to compare against.
      const upstreamRepo = join(sandbox, "origin.git")
      await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
      await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

      const worktreeName = location === "relocated" ? "wt3" : "wt-test"
      const worktreePath = location === "relocated" ? join(sandbox, "wt-@dev3") : join(sandbox, "main-wt-test")
      const destination = location === "relocated" ? worktreePath : undefined
      const origCwd = process.cwd()
      try {
        process.chdir(mainRepo)

        // Create the worktree
        await createWorktree(worktreeName, undefined, { install: false, direnv: false, hooks: false, destination })
        expect(existsSync(worktreePath)).toBe(true)

        // Pollute the worktree: uncommitted file + a local-only commit
        writeFileSync(join(worktreePath, "uncommitted.txt"), "dirt\n")
        writeFileSync(join(worktreePath, "ahead.txt"), "ahead\n")
        await $`cd ${worktreePath} && git add ahead.txt && git commit -qm "local-only commit"`.quiet()
        writeFileSync(join(worktreePath, "uncommitted.txt"), "dirt-after-commit\n")
        const aheadTip = (await $`git -C ${worktreePath} rev-parse HEAD`.text()).trim()
        const branch = (await $`git -C ${worktreePath} symbolic-ref --short HEAD`.text()).trim()

        // Sanity-check pollution
        const dirtyBefore = await $`cd ${worktreePath} && git status --short`.text()
        expect(dirtyBefore.length).toBeGreaterThan(0)
        const aheadBefore = parseInt(
          (await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim(),
          10,
        )
        expect(aheadBefore).toBe(1)

        // Reset
        const resetOptions = { force: true, install: false, direnv: false, hooks: false, destination }
        // Admission must not preserve or recreate even when forced dirt is admissible.
        const refsBeforeAdmit = await $`git -C ${mainRepo} show-ref`.text()
        await resetWorktree(worktreeName, { ...resetOptions, admitOnly: true })
        expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refsBeforeAdmit)
        expect(readFileSync(join(worktreePath, "uncommitted.txt"), "utf8")).toBe("dirt-after-commit\n")
        const originBefore = await $`git -C ${upstreamRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()
        await expect(resetWorktree(worktreeName, resetOptions)).rejects.toThrow(
          "this step would delete that branch; no refs written",
        )

        // The work is NOT gone and nothing was written (L5: no destructive step discards): the slot still holds the
        // exact uncommitted content and the ahead commit, on its own branch.
        expect(existsSync(worktreePath)).toBe(true)
        if (location === "relocated") expect(existsSync(join(sandbox, "main-wt3"))).toBe(false)
        expect(readFileSync(join(worktreePath, "uncommitted.txt"), "utf8")).toBe("dirt-after-commit\n")
        expect(readFileSync(join(worktreePath, "ahead.txt"), "utf8")).toBe("ahead\n")
        expect((await $`git -C ${worktreePath} symbolic-ref --short HEAD`.text()).trim()).toBe(branch)
        expect((await $`git -C ${mainRepo} rev-parse ${`refs/heads/${branch}`}`.text()).trim()).toBe(aheadTip)
        expect(await $`git -C ${mainRepo} show-ref`.text()).toBe(refsBeforeAdmit)
        expect(await $`git -C ${upstreamRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(
          originBefore,
        )
        expect((await $`git -C ${mainRepo} for-each-ref --format=${"%(refname)"} refs/archive`.text()).trim()).toBe("")
      } finally {
        process.chdir(origCwd)
      }
    },
    60_000,
  )

  test("a pool slot left on a task/<id> branch resets to current origin/main, not a stale wtN ref (@km/inbox/19363)", async () => {
    const mainRepo = join(sandbox, "main")
    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    await commitAll(mainRepo, "main-init")
    const upstreamRepo = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
    await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

    const slot = "wt0" // a REAL pool-slot name (matches /^wt\d+$/), unlike "wt-test"
    const worktreePath = join(sandbox, "main-wt0")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)
      await createWorktree(slot, undefined, { install: false, direnv: false, hooks: false })
      expect(existsSync(worktreePath)).toBe(true)

      // The slot moves onto a task/<id> branch (the post-15493 model). The `wt0`
      // pet branch is now stale — it stays pinned at the original origin/main SHA.
      await $`cd ${worktreePath} && git checkout -q -b task/foo`.quiet()

      // origin/main advances (other beads land) → the stale wt0 ref falls behind.
      writeFileSync(join(mainRepo, "moved.txt"), "moved\n")
      await commitAll(mainRepo, "main-moves")
      await $`cd ${mainRepo} && git push -q origin main`.quiet()

      // Reset. removeWorktree deletes the worktree's branch (task/foo); the stale
      // `wt0` ref survives. Pre-19363 the recreate reused it → slot landed 1 behind.
      await resetWorktree(slot, { force: true, install: false, direnv: false, hooks: false })

      expect(existsSync(worktreePath)).toBe(true)
      const ahead = parseInt((await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim(), 10)
      const behind = parseInt((await $`cd ${worktreePath} && git rev-list --count HEAD..origin/main`.text()).trim(), 10)
      expect(ahead).toBe(0)
      expect(behind).toBe(0) // the 19363 bug landed the slot 1 behind on the stale wt0 ref
      const slotBranch = (await $`cd ${worktreePath} && git rev-parse --abbrev-ref HEAD`.text()).trim()
      expect(slotBranch).toBe("wt0")
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("reset without --force refuses when worktree has uncommitted changes", async () => {
    const mainRepo = join(sandbox, "main")

    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    await commitAll(mainRepo, "main-init")
    const upstreamRepo = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
    await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

    const worktreeName = "wt-refuse"
    const worktreePath = join(sandbox, "main-wt-refuse")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)

      await createWorktree(worktreeName, undefined, { install: false, direnv: false, hooks: false })
      writeFileSync(join(worktreePath, "uncommitted.txt"), "dirt\n")

      // Without --force, should refuse and throw (or exit) — capture by expecting it to throw.
      // Since the tool calls process.exit, we catch the SystemExit via try/catch on a Promise rejection,
      // OR by checking that the file still exists after the call.
      // For testability, resetWorktree should THROW instead of process.exit when refusing.
      await expect(
        resetWorktree(worktreeName, { force: false, install: false, direnv: false, hooks: false }),
      ).rejects.toThrow(/uncommitted|dirty/i)

      // Uncommitted file still there — refusal preserved state
      expect(existsSync(join(worktreePath, "uncommitted.txt"))).toBe(true)
    } finally {
      process.chdir(origCwd)
    }
  }, 30_000)

  // #42593 (@cto ec4d8055): --save-ahead-as only labels the preserve; ahead commits are kept only on the tree's own
  // branch, which reset --force recreates, so it refuses instead of publishing an archive and discarding.
  test("reset --save-ahead-as <slug> REFUSES over ahead commits instead of archiving them, and keeps them", async () => {
    const mainRepo = join(sandbox, "main")

    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    await commitAll(mainRepo, "main-init")
    const upstreamRepo = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
    await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

    const worktreeName = "wt-save"
    const worktreePath = join(sandbox, "main-wt-save")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)

      await createWorktree(worktreeName, undefined, { install: false, direnv: false, hooks: false })

      // Add 2 ahead commits in the worktree
      writeFileSync(join(worktreePath, "ahead1.txt"), "first\n")
      await $`cd ${worktreePath} && git add ahead1.txt && git commit -qm "ahead-commit-1"`.quiet()
      writeFileSync(join(worktreePath, "ahead2.txt"), "second\n")
      await $`cd ${worktreePath} && git add ahead2.txt && git commit -qm "ahead-commit-2"`.quiet()

      const aheadTipSha = (await $`cd ${worktreePath} && git rev-parse HEAD`.text()).trim()
      expect(aheadTipSha.length).toBe(40)
      const branch = (await $`git -C ${worktreePath} symbolic-ref --short HEAD`.text()).trim()
      const refsBefore = await $`git -C ${mainRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()
      const originBefore = await $`git -C ${upstreamRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()

      await expect(
        resetWorktree(worktreeName, {
          force: true,
          saveAheadAs: "demo",
          install: false,
          direnv: false,
          hooks: false,
        }),
      ).rejects.toThrow("this step would delete that branch; no refs written")

      // No archive and no wip/<slug> branch anywhere; nothing pushed; no ref moved.
      expect((await $`git -C ${mainRepo} for-each-ref --format=${"%(refname)"} refs/archive`.text()).trim()).toBe("")
      expect((await $`git -C ${upstreamRepo} for-each-ref --format=${"%(refname)"} refs/archive`.text()).trim()).toBe(
        "",
      )
      expect(await $`git -C ${mainRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(refsBefore)
      expect(await $`git -C ${upstreamRepo} for-each-ref --format=${"%(refname) %(objectname)"}`.text()).toBe(
        originBefore,
      )

      // Both ahead commits are still on the slot's branch and in the slot.
      expect((await $`git -C ${mainRepo} rev-parse ${`refs/heads/${branch}`}`.text()).trim()).toBe(aheadTipSha)
      const log = await $`git -C ${mainRepo} log ${`refs/heads/${branch}`} --format=%s -3`.text()
      expect(log).toContain("ahead-commit-1")
      expect(log).toContain("ahead-commit-2")
      expect(existsSync(join(worktreePath, "ahead1.txt"))).toBe(true)
      expect(existsSync(join(worktreePath, "ahead2.txt"))).toBe(true)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("reset --retarget-origin force-pushes origin/<name> back to origin/main before recreate", async () => {
    const mainRepo = join(sandbox, "main")

    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    await commitAll(mainRepo, "main-init")
    const upstreamRepo = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
    await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

    const worktreeName = "wt-retarget"
    const worktreePath = join(sandbox, "main-wt-retarget")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)

      await createWorktree(worktreeName, undefined, { install: false, direnv: false, hooks: false })

      // Publish a stale ahead commit to origin/<name> so origin has divergent
      // history. This is the scenario --retarget-origin is designed to resolve.
      // #42593: it is published from a separate clone, so the slot itself holds
      // no unsaved work (reset --force recreates the slot's branch and refuses
      // over unsaved work); only origin/<name> diverges.
      // The actual branch name depends on createWorktree's policy — pool slots
      // (wtN) get a plain name, other names get `feat/<name>`. Read it back.
      const branchName = (await $`cd ${worktreePath} && git rev-parse --abbrev-ref HEAD`.text()).trim()
      await publishStaleCommit(upstreamRepo, branchName, "ahead.txt", "stale\n")
      await $`git -C ${mainRepo} fetch -q origin`.quiet()

      // Verify origin/<branch> is ahead of origin/main before reset
      const aheadBefore = parseInt(
        (await $`cd ${mainRepo} && git rev-list --count origin/main..origin/${branchName}`.text()).trim(),
        10,
      )
      expect(aheadBefore).toBe(1)

      // Reset with --retarget-origin
      await resetWorktree(worktreeName, {
        force: true,
        retargetOrigin: true,
        install: false,
        direnv: false,
        hooks: false,
      })

      // origin/<branch> now matches origin/main (zero ahead)
      const aheadAfter = parseInt(
        (await $`cd ${mainRepo} && git rev-list --count origin/main..origin/${branchName}`.text()).trim(),
        10,
      )
      expect(aheadAfter).toBe(0)

      // Worktree is fresh (no stale ahead)
      const wtAhead = parseInt(
        (await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim(),
        10,
      )
      expect(wtAhead).toBe(0)
      expect(existsSync(join(worktreePath, "ahead.txt"))).toBe(false)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("reset --force on a slot-pattern name (wtN) lands at origin/main even when origin/wtN is ahead", async () => {
    // Pins @km/all/bun-worktree-reset-silent-no-op. Earlier behavior: when
    // origin/wtN had stale commits ahead of origin/main (left over from a
    // prior agent's push), `bun worktree reset wtN --force` silently
    // inherited that state on recreate — the slot stayed at the pre-reset
    // SHA despite the success banner. The createWorktree branch-resolution
    // fell into the "Tracking remote branch" path because refs/remotes/
    // origin/wtN existed.
    //
    // Slot-pattern names (wt0..wt9) are anonymous pool resources, not
    // stable shared branches. A reset must always land at origin/main
    // regardless of origin/wtN tracking state. --retarget-origin is the
    // explicit knob for force-pushing origin/wtN back; this test is the
    // default-path invariant.
    //
    // Cross-link: @agent/1's wt1 reset 2026-05-12 hit this same root cause
    // (origin/wt1 carried stale state); chief recreated manually after the
    // tooling failed silently.
    const mainRepo = join(sandbox, "main")

    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    await commitAll(mainRepo, "main-init")
    const upstreamRepo = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
    await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

    const worktreeName = "wt3" // /^wt\d+$/ — slot pattern triggers the bug
    const worktreePath = join(sandbox, "main-wt3")
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)

      // Create slot wt3 once and pollute origin/wt3 with an ahead commit,
      // simulating a prior agent that pushed slot WIP. This is what causes
      // the silent-no-op on a future reset. #42593: the prior agent's commit
      // comes from its own clone, so this slot holds no unsaved work for
      // reset --force (which recreates the slot's branch) to refuse over.
      await createWorktree(worktreeName, undefined, { install: false, direnv: false, hooks: false })
      await publishStaleCommit(upstreamRepo, worktreeName, "stale.txt", "ahead-from-prior-agent\n")
      await $`git -C ${mainRepo} fetch -q origin`.quiet()

      // Confirm the stale state on origin/wt3 (one commit ahead of origin/main).
      const originAhead = parseInt(
        (await $`cd ${mainRepo} && git rev-list --count origin/main..origin/${worktreeName}`.text()).trim(),
        10,
      )
      expect(originAhead).toBe(1)

      // Reset --force WITHOUT --retarget-origin. The slot pattern alone
      // should force the recreate to start from origin/main; the user has
      // not asked us to mutate origin/wt3.
      await resetWorktree(worktreeName, { force: true, install: false, direnv: false, hooks: false })

      // Slot is at origin/main (zero ahead) — NOT inheriting origin/wt3.
      const wtAhead = parseInt(
        (await $`cd ${worktreePath} && git rev-list --count origin/main..HEAD`.text()).trim(),
        10,
      )
      expect(wtAhead, "slot wt3 should land at origin/main, not origin/wt3").toBe(0)

      // The stale ahead file from the prior agent's push is gone.
      expect(existsSync(join(worktreePath, "stale.txt"))).toBe(false)

      // origin/wt3 is left untouched — the test pins the recreate-side
      // invariant. `--retarget-origin` is still the opt-in for force-
      // pushing origin/wt3 back to origin/main (covered by the test above).
      const originAheadAfter = parseInt(
        (await $`cd ${mainRepo} && git rev-list --count origin/main..origin/${worktreeName}`.text()).trim(),
        10,
      )
      expect(originAheadAfter).toBe(1)
    } finally {
      process.chdir(origCwd)
    }
  }, 60_000)

  test("reset --save-ahead-as on a clean worktree is a no-op for the save branch", async () => {
    const mainRepo = join(sandbox, "main")

    await initRepo(mainRepo)
    writeFileSync(join(mainRepo, "README.md"), "main\n")
    await commitAll(mainRepo, "main-init")
    const upstreamRepo = join(sandbox, "origin.git")
    await $`git init --bare -q -b main ${upstreamRepo}`.quiet()
    await $`cd ${mainRepo} && git remote add origin ${upstreamRepo} && git push -q origin main`.quiet()

    const worktreeName = "wt-clean-save"
    const origCwd = process.cwd()
    try {
      process.chdir(mainRepo)

      await createWorktree(worktreeName, undefined, { install: false, direnv: false, hooks: false })

      // No ahead commits, no dirt. Reset with --save-ahead-as should NOT create wip/clean.
      await resetWorktree(worktreeName, {
        force: true,
        saveAheadAs: "clean",
        install: false,
        direnv: false,
        hooks: false,
      })

      // Save branch should NOT exist — nothing was ahead, so nothing to save
      const exists = await $`cd ${mainRepo} && git show-ref --verify refs/heads/wip/clean`.nothrow().quiet()
      expect(exists.exitCode).not.toBe(0)
    } finally {
      process.chdir(origCwd)
    }
  }, 30_000)
})
