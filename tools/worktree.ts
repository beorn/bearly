#!/usr/bin/env bun
/**
 * worktree.ts - Git worktree management with submodule support
 *
 * Creates, removes, and lists git worktrees with proper setup for projects that use:
 * - Git submodules (isolated refs and working trees that borrow local objects)
 * - bun/npm dependencies
 * - direnv
 * - Git hooks
 *
 * Commands:
 *   (default)              - Show worktrees and help
 *   create <name> [branch] - Create worktree at ../<repo>-<name>
 *   remove <name>          - Remove worktree
 *   list                   - Detailed worktree status (with per-submodule HEAD SHAs)
 *
 * Submodule isolation
 * -------------------
 * Each worktree gets an independent submodule gitdir stored at
 * `.git/worktrees/<name>/modules/<path>/`. After `git worktree add`,
 * the materializer populates the working tree and creates that per-worktree
 * module dir while borrowing object history from the matching main checkout.
 * Refs, config, index, and working files stay isolated; repeated history is
 * not downloaded into a private pack first.
 *
 * Note on --recurse-submodules: `git worktree add` does NOT support a
 * `--recurse-submodules` flag (the documentation sometimes suggests
 * otherwise; as of git 2.53 the flag is rejected). The `submodule.recurse`
 * config is respected elsewhere but not for `worktree add`, so the local
 * materializer populates every required gitlink after the worktree is added.
 *
 * On removal, GitSuper rehomes live object borrowers while the lender's
 * module store still exists, then owns checkout and administrative cleanup.
 */

import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs"
import { tmpdir } from "node:os"
import { join, dirname, basename, isAbsolute, relative, resolve, sep } from "path"
import { $ } from "bun"
import { describeModuleStores, worktreeHomeRoot } from "git-super"
import { materializeSubmodulesFromLocalWorktreeParallel } from "git-super/submodules"
import { ensureCommitObject } from "git-super/objects"
import { gitAuthenticationEnvironment } from "git-super/process"
import { createLocalGitWorktreeStore, type WorktreeAdd } from "git-super/worktree"
import { superStatus, type ConsultedRepository } from "git-super/status"
import { remoteContainsCommit, superPush } from "git-super/push"
import { clearedByIdentity, inspectProcessCwds, type ProcessCwdProjection } from "removely"

// ANSI colors
const RESET = "\x1b[0m"
const BOLD = "\x1b[1m"
const DIM = "\x1b[2m"
const RED = "\x1b[31m"
const GREEN = "\x1b[32m"
const YELLOW = "\x1b[33m"
const BLUE = "\x1b[34m"
const CYAN = "\x1b[36m"

const info = (msg: string) => console.log(`${BLUE}→${RESET} ${msg}`)
const success = (msg: string) => console.log(`${GREEN}✓${RESET} ${msg}`)
const warn = (msg: string) => console.error(`${YELLOW}⚠${RESET} ${msg}`)
const error = (msg: string) => console.error(`${RED}✗${RESET} ${msg}`)

/** Internal parent→delegate handoff after the parent has fetched and verified the base. */
export const PREPARED_BASE_SHA_ENV = "BEARLY_WORKTREE_PREPARED_BASE_SHA"

/**
 * `git worktree add` runs the clone-wide post-checkout hook before returning.
 * The creator owns submodule initialization immediately afterward, using the
 * matching main-worktree stores as `--reference` sources. Suppress the hook's
 * generic sync so it cannot perform a full remote clone first.
 */
export function worktreeAddEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...environment, KM_NO_AUTO_SUBMODULE_UPDATE: "1" }
}

/**
 * Transitional pool lifecycle/policy adapter over git-super mechanics.
 * Delete it with the worktree pool when @hab/22614 moves every caller to Hab bays.
 */
function poolWorktreeMechanics(
  gitRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): ReturnType<typeof createLocalGitWorktreeStore> {
  return createLocalGitWorktreeStore({ repo: gitRoot, env: environment })
}

type RemovalInspection = Awaited<ReturnType<ReturnType<typeof poolWorktreeMechanics>["inspectRemoval"]>>

// ============================================
// Core Functions (exported for library use)
// ============================================

/** Find git root from a starting directory */
export function findGitRoot(startDir: string): string | undefined {
  let current = startDir
  while (current !== dirname(current)) {
    if (existsSync(join(current, ".git"))) {
      return current
    }
    current = dirname(current)
  }
  return undefined
}

/** Parse submodule paths from .gitmodules */
export function getSubmodulePaths(repoRoot: string): string[] {
  const gitmodulesPath = join(repoRoot, ".gitmodules")
  if (!existsSync(gitmodulesPath)) return []

  const content = readFileSync(gitmodulesPath, "utf8")
  const paths: string[] = []
  const regex = /path\s*=\s*(.+)/g
  let match
  while ((match = regex.exec(content.toString())) !== null) {
    const path = match[1]
    if (path) paths.push(path.trim())
  }
  return paths
}

/** Safe shell execution - doesn't throw on non-zero exit */
export async function safeExec(
  cmd: ReturnType<typeof $>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const result = await cmd.quiet()
    return {
      stdout: result.stdout.toString(),
      stderr: result.stderr?.toString() ?? "",
      exitCode: result.exitCode,
    }
  } catch (e) {
    const err = e as { exitCode?: number; stdout?: Buffer | string; stderr?: Buffer | string }
    return {
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? "",
      exitCode: err.exitCode ?? 1,
    }
  }
}

function gitCommandError(result: { stdout: string; stderr: string }): string {
  const text = [result.stderr, result.stdout]
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join("\n")
  return text || "(git produced no error text)"
}

/** Prove exact commit reachability from current configured remotes, preserving local refs. */
export async function commitExistsOnRemote(repoPath: string, commit: string): Promise<boolean> {
  const listed = await $`git -C ${repoPath} remote`.quiet()
  const remotes = listed.stdout.toString().trim().split(/\r?\n/u).filter(Boolean)
  if (remotes.length === 0) {
    throw new Error(`Cannot prove publication of ${commit} in ${repoPath}: no configured remotes`)
  }
  const unavailable: Error[] = []
  for (const remote of remotes) {
    try {
      if (await remoteContainsCommit({ repository: repoPath, remote, commit })) return true
    } catch (cause) {
      unavailable.push(
        new Error(`Publication evidence unavailable from ${remote} in ${repoPath} for ${commit}`, { cause }),
      )
    }
  }
  if (unavailable.length > 0) {
    throw new AggregateError(unavailable, `Cannot prove publication of ${commit} in ${repoPath}`)
  }
  return false
}

/** Get list of worktrees */
export async function getWorktrees(
  gitRoot: string,
): Promise<Array<{ path: string; branch: string; isDetached: boolean }>> {
  const result = await $`cd ${gitRoot} && git worktree list --porcelain`.quiet()
  const lines = result.stdout.toString().split("\n")

  const worktrees: Array<{
    path: string
    branch: string
    isDetached: boolean
  }> = []
  let currentPath = ""
  let currentBranch = ""
  let isDetached = false

  for (const line of lines) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice(9)
    } else if (line.startsWith("branch ")) {
      currentBranch = line.slice(7).replace("refs/heads/", "")
    } else if (line === "detached") {
      currentBranch = "(detached)"
      isDetached = true
    } else if (line === "" && currentPath) {
      // Skip internal .git/modules paths (submodule worktrees)
      if (!currentPath.includes("/.git/modules/")) {
        worktrees.push({
          path: currentPath,
          branch: currentBranch,
          isDetached,
        })
      }
      currentPath = ""
      currentBranch = ""
      isDetached = false
    }
  }

  return worktrees
}

/**
 * Find the per-worktree submodule modules directory.
 *
 * Modern git stores per-worktree submodule clones at
 * `<common-git-dir>/worktrees/<name>/modules/<submodule-path>/`. This returns
 * that path for a given worktree (by name). Returns undefined for the main
 * worktree or if the path can't be resolved.
 */
export async function getWorktreeModulesDir(gitRoot: string, worktreeName: string): Promise<string | undefined> {
  const commonDirResult = await safeExec($`cd ${gitRoot} && git rev-parse --git-common-dir`)
  if (commonDirResult.exitCode !== 0) return undefined
  let commonDir = commonDirResult.stdout.trim()
  if (!commonDir) return undefined
  // git may return relative path; make absolute
  if (!commonDir.startsWith("/")) commonDir = join(gitRoot, commonDir)
  return join(commonDir, "worktrees", worktreeName, "modules")
}

/** Get per-submodule HEAD SHAs for a worktree, keyed by submodule path. */
export async function getSubmoduleHeads(worktreePath: string): Promise<Record<string, string>> {
  const heads: Record<string, string> = {}
  const submodules = getSubmodulePaths(worktreePath)
  for (const sub of submodules) {
    const subPath = join(worktreePath, sub)
    if (!existsSync(join(subPath, ".git"))) continue
    const result = await safeExec($`cd ${subPath} && git rev-parse HEAD 2>/dev/null`)
    if (result.exitCode === 0) {
      heads[sub] = result.stdout.trim().slice(0, 12)
    }
  }
  return heads
}

/** Check for uncommitted changes in a worktree */
export async function getWorktreeStatus(
  worktreePath: string,
  options: { excludedSubmodules?: readonly string[] } = {},
): Promise<{ dirty: boolean; changes: string[]; notCompared?: RemovalInspection["notCompared"] }> {
  if (!existsSync(worktreePath)) {
    return { dirty: false, changes: [] }
  }

  if (options.excludedSubmodules !== undefined) {
    const inspection = superStatus({ repo: worktreePath, excludedSubmodules: options.excludedSubmodules })
    if (inspection.submoduleProblems.length > 0) {
      throw new Error(
        `Cannot read selected worktree status in ${worktreePath}: ${inspection.submoduleProblems.map((entry) => entry.reason).join("; ")}`,
      )
    }
    const changes: string[] = []
    for (const repository of inspection.consultedRepositories) {
      const status =
        await $`git -C ${repository.root} --no-optional-locks status --porcelain --untracked-files=all --ignore-submodules=all`.quiet()
      // Cached comparison reads parent index/tree metadata without opening child checkouts.
      const staged =
        await $`git -C ${repository.root} --no-optional-locks diff --cached --name-status --ignore-submodules=dirty`.quiet()
      for (const line of [
        ...status.stdout.toString().trim().split("\n"),
        ...staged.stdout.toString().trim().split("\n"),
      ].filter(Boolean)) {
        changes.push(repository.path === "." ? line : `${repository.path}: ${line}`)
      }
    }
    return { dirty: changes.length > 0, changes: [...new Set(changes)], notCompared: inspection.notCompared }
  }

  const result = await safeExec(
    $`cd ${worktreePath} && git status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null`,
  )

  // Trim the trailing newline only: `trim()` also eats the leading status column of
  // the first porcelain record, so ` D components/nested` became `D components/nested`
  // and no caller could match a record against its path (30563).
  const changes = result.stdout.replace(/\n+$/u, "").split("\n").filter(Boolean)
  return { dirty: changes.length > 0, changes }
}

// ============================================
// Pool root — configurable slot location
// ============================================
//
// The persistent slot pool (`<repo>-wtN`) historically lives as SIBLINGS of
// the repo (`<repoParent>/<repo>-wtN`), which sprawls the parent directory.
// The `worktree.poolRoot` git config key relocates the pool — typically to a
// contained, git-ignored directory inside the repo
// (`<repo>/.worktrees/<repo>-wtN`). km bead 20888-contained-worktree-pool.
//
// The chain — repo `worktree.poolRoot` > `HH_WORKTREE_HOME` >
// `DEFAULT_WORKTREE_HOME` — lives in ONE place, git-super's `worktreeHomeRoot`
// (@i/26-environments/worktree-create-and-in; @cto ebf2cc43), and
// `resolvePoolRoot` is a thin delegate to it so `bun worktree` and every other
// reader cannot disagree about where a slot lives. A path with no `.git` entry
// has no config surface, so it falls to the next tier. A relative declaration
// resolves against the MAIN worktree root; a set-but-empty value is a loud
// error, never a silent fall to another tier.
//
// Existing slots are FOUND in both locations (configured pool first, then the
// legacy sibling), so setting the config never orphans a live slot; creates
// always land at the resolved pool.

export { POOL_ROOT_CONFIG_KEY } from "git-super"

/**
 * Resolve the pool root directory for a repo. Delegates to git-super's one
 * reader (`worktreeHomeRoot`) — see the section comment for the chain.
 */
export function resolvePoolRoot(gitRoot: string): string {
  return worktreeHomeRoot({ repo: gitRoot })
}

/** Slot directory name inside a pool: `<repoName>-<name>`, unless already prefixed. */
export function slotDirName(repoName: string, name: string): string {
  return name.startsWith(`${repoName}-`) ? name : `${repoName}-${name}`
}

/**
 * Inverse of `slotDirName` for a resolved worktree path. Bare `wt5` and
 * `/pool/main-wt5` must share one recovery-ref slug; using the raw CLI
 * argument puts `//` into `refs/heads/wip/…` and `git update-ref` refuses it.
 */
export function slotNameFromResolvedPath(gitRoot: string, resolvedPath: string): string {
  const repoName = basename(gitRoot)
  const base = basename(resolve(resolvedPath))
  const prefix = `${repoName}-`
  if (base.startsWith(prefix) && base !== prefix) return base.slice(prefix.length)
  return base
}

/** Refuse an unusable recovery ref before any checkout or git registration changes. */
export function assertValidPreserveRef(refFull: string, repository: string): void {
  const result = spawnSync("git", ["check-ref-format", refFull], { encoding: "utf8" })
  if (result.status === 0) return
  const detail = [result.stderr, result.stdout]
    .map((part) => (part ?? "").trim())
    .filter((part) => part !== "")
    .join("\n")
  throw new Error(
    `preserve: invalid recovery ref ${refFull} in ${repository}` +
      (detail ? `: ${detail}` : " — git check-ref-format refused it") +
      "; checkout and git registrations were not changed",
  )
}

/**
 * Ordered filesystem candidates for a slot: the configured pool first, then
 * the legacy sibling location (deduped when the pool IS the sibling parent).
 */
export function slotPathCandidates(gitRoot: string, name: string, poolRoot: string): string[] {
  const dir = slotDirName(basename(gitRoot), name)
  const candidates = [join(poolRoot, dir), join(dirname(gitRoot), dir)]
  return candidates.filter((candidate, index) => candidates.indexOf(candidate) === index)
}

/**
 * A worktree name must be non-empty and can never be flag-shaped. Defense in
 * depth for library callers: the CLI planner already refuses to treat a
 * `-`-prefixed token as a name (the `bun worktree reset --help` → `<repo>---help`
 * sprawl incident, km bead 20888), but every verb validates again before any
 * filesystem work.
 */
export function assertValidWorktreeName(name: string): void {
  if (name.trim() === "" || name.startsWith("-")) {
    throw new Error(
      `Invalid worktree name ${JSON.stringify(name)} — a worktree name must be non-empty and cannot start with "-"`,
    )
  }
}

// ============================================
// Agent-clone GC (linked isolation worktrees + preserved legacy clones)
// ============================================

/**
 * Agent-isolation paths live under `<gitRoot>/.claude/worktrees/agent-*`.
 * Current paths are registered linked worktrees; older hosts made independent
 * APFS clones in the same directory. GC may remove only the former, after
 * proving that their checked-out history is landed and their tree is clean.
 * Legacy standalone clones and malformed paths are preserved for recovery.
 *
 * Classification mirrors `.claude/lib/classify-clone.sh` (single algorithm,
 * two language-specific implementations for the hooks vs CLI).
 */
export type AgentCloneClass = "broken" | "dirty" | "unique-work" | "clean"

export interface AgentCloneStatus {
  name: string
  path: string
  class: AgentCloneClass
  uncommitted: number
  ageHours: number
  /**
   * Number of nested clones inside this clone (pre-2026-04-23 isolate.sh
   * bug — clones inherited their source's `.claude/worktrees/`). Modern
   * clones reset to HEAD on creation so cascades don't recur, but legacy
   * preserved clones may still hold them.
   */
  cascadeCount: number
}

/** Count nested agent-* clones inside a given clone path. */
export async function countCascades(clonePath: string): Promise<number> {
  const inner = join(clonePath, ".claude", "worktrees")
  if (!existsSync(inner)) return 0
  const result = await safeExec($`ls -1 ${inner} 2>/dev/null`)
  let n = 0
  for (const name of result.stdout.split("\n")) {
    if (name.startsWith("agent-") && existsSync(join(inner, name))) n++
  }
  return n
}

export async function classifyAgentClone(clonePath: string): Promise<AgentCloneClass> {
  if (!existsSync(join(clonePath, ".git"))) return "broken"

  const status = await safeExec(
    $`git -C ${clonePath} status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null`,
  )
  if (status.exitCode !== 0) return "broken"
  if (status.stdout.trim().length > 0) return "dirty"

  const headResult = await safeExec($`git -C ${clonePath} rev-parse --verify HEAD^{commit} 2>/dev/null`)
  const head = headResult.stdout.trim()
  if (headResult.exitCode !== 0 || !head) return "broken"

  const inMain = await safeExec(
    $`git -C ${clonePath} merge-base --is-ancestor ${head} refs/remotes/origin/main 2>/dev/null`,
  )
  if (inMain.exitCode !== 0) return "unique-work"

  // Any local-only branch with commits not in origin/main and not on any remote?
  const branches = await safeExec(
    $`git -C ${clonePath} for-each-ref --format='%(objectname) %(refname:short)' refs/heads 2>/dev/null`,
  )
  if (branches.exitCode !== 0) return "broken"
  for (const line of branches.stdout.split("\n")) {
    if (!line.trim()) continue
    const sha = line.split(" ")[0]
    if (!sha) continue
    const reachable = await safeExec(
      $`git -C ${clonePath} merge-base --is-ancestor ${sha} refs/remotes/origin/main 2>/dev/null`,
    )
    if (reachable.exitCode === 0) continue
    const onRemote = await commitExistsOnRemote(clonePath, sha)
    if (onRemote) continue
    return "unique-work"
  }

  return "clean"
}

export async function listAgentClones(rootDir: string): Promise<AgentCloneStatus[]> {
  if (!existsSync(rootDir)) return []
  const out: AgentCloneStatus[] = []
  const result = await safeExec($`ls -1 ${rootDir} 2>/dev/null`)
  for (const name of result.stdout.split("\n")) {
    if (!name || !name.startsWith("agent-")) continue
    const path = join(rootDir, name)
    if (!existsSync(path)) continue
    const cls = await classifyAgentClone(path)
    const stat = await safeExec($`stat -f '%m' ${path} 2>/dev/null`)
    const mtime = parseInt(stat.stdout.trim(), 10) * 1000
    const ageHours = isNaN(mtime) ? 0 : (Date.now() - mtime) / 3600000
    const stProb = await getWorktreeStatus(path)
    const cascadeCount = await countCascades(path)
    out.push({ name, path, class: cls, uncommitted: stProb.changes.length, ageHours, cascadeCount })
  }
  return out
}

export interface GcOptions {
  root?: string
  dryRun?: boolean
  minAgeHours?: number
  /** Deprecated compatibility flag. Unique work is always preserved. */
  includeUniqueWork?: boolean
}

interface GcCandidateProof {
  removable: boolean
  reason: string
}

export interface GcDependencies {
  inspectProcessCwds?: () => Promise<ProcessCwdProjection>
}

/** The cwd census as gc reads it: the projection, or why there is none. */
type GcCwdCensus = ProcessCwdProjection | Readonly<{ unavailable: string }>

async function readGcCwdCensus(provider: NonNullable<GcDependencies["inspectProcessCwds"]>): Promise<GcCwdCensus> {
  try {
    return await provider()
  } catch (cause) {
    return { unavailable: cause instanceof Error ? cause.message : String(cause) }
  }
}

function proveNoLiveCwd(candidatePath: string, census: GcCwdCensus): GcCandidateProof {
  if ("unavailable" in census) return { removable: false, reason: `CWD census unavailable: ${census.unavailable}` }
  // A process the census could not read may have its cwd inside the candidate, unless its identity clears it.
  const uncleared = census.unreadable.filter((entry) => clearedByIdentity(entry) === undefined)
  if (uncleared.length > 0) {
    const named = uncleared.map((entry) => `pid ${entry.pid} ${entry.comm ?? "(no comm)"}`).join(", ")
    return { removable: false, reason: `CWD census could not read ${named}, and no identity clears them` }
  }

  let candidate: string
  try {
    candidate = realpathSync(candidatePath)
  } catch {
    return { removable: false, reason: "candidate path proof unavailable" }
  }

  for (const { cwd: cwdPath } of census.rows) {
    if (!isAbsolute(cwdPath)) return { removable: false, reason: "CWD census returned a non-absolute path" }
    const rel = relative(candidate, resolve(cwdPath))
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return { removable: false, reason: `live process CWD inside ${candidatePath}` }
    }
  }
  return { removable: true, reason: "no live process CWD" }
}

function proveNoLiveLease(candidatePath: string): GcCandidateProof {
  const leaseFile = join(candidatePath, ".agent-lease.json")
  if (existsSync(leaseFile)) {
    try {
      const content = readFileSync(leaseFile, "utf8")
      const parsed = JSON.parse(content) as { pid?: number; sessionId?: string }
      if (typeof parsed?.pid === "number" && parsed.pid > 0) {
        let alive = false
        try {
          process.kill(parsed.pid, 0)
          alive = true
        } catch (err) {
          alive = (err as NodeJS.ErrnoException).code === "EPERM"
        }
        if (alive) {
          return {
            removable: false,
            reason: `active agent lease held by pid ${parsed.pid} (${parsed.sessionId ?? "agent"})`,
          }
        }
      }
    } catch {
      return { removable: false, reason: "unreadable .agent-lease.json file present" }
    }
  }
  return { removable: true, reason: "no active lease" }
}

async function registeredWorktreePaths(gitRoot: string): Promise<Set<string>> {
  const result = await safeExec($`git -C ${gitRoot} worktree list --porcelain -z`)
  if (result.exitCode !== 0) {
    throw new Error(`git worktree list failed in ${gitRoot}; no paths were removed`)
  }

  const paths = new Set<string>()
  for (const field of result.stdout.split("\0")) {
    if (field.startsWith("worktree ")) paths.add(resolve(field.slice("worktree ".length)))
  }
  return paths
}

/**
 * Prove that a path is a registered linked worktree whose complete reachable
 * history is already on origin/main. `rev-list origin/main..HEAD` counts
 * merge-only commits as well as ordinary commits; a clean tree alone is never
 * sufficient proof.
 */
async function proveGcCandidate(
  gitRoot: string,
  candidatePath: string,
  knownRegistrations?: ReadonlySet<string>,
): Promise<GcCandidateProof> {
  const path = resolve(candidatePath)
  if (path === resolve(gitRoot)) return { removable: false, reason: "main worktree" }

  const registrations = knownRegistrations ?? (await registeredWorktreePaths(gitRoot))
  if (!registrations.has(path)) return { removable: false, reason: "unregistered path" }
  if (!existsSync(path)) return { removable: false, reason: "registered path is missing" }

  const status = await safeExec(
    $`git -C ${path} status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null`,
  )
  if (status.exitCode !== 0) return { removable: false, reason: "status proof unavailable" }
  if (status.stdout.trim().length > 0) return { removable: false, reason: "dirty worktree" }

  const head = await safeExec($`git -C ${path} rev-parse --verify HEAD^{commit} 2>/dev/null`)
  if (head.exitCode !== 0 || head.stdout.trim() === "") {
    return { removable: false, reason: "HEAD proof unavailable" }
  }

  const upstream = await safeExec($`git -C ${path} rev-parse --verify refs/remotes/origin/main^{commit} 2>/dev/null`)
  if (upstream.exitCode !== 0 || upstream.stdout.trim() === "") {
    return { removable: false, reason: "origin/main proof unavailable" }
  }

  const unique = await safeExec($`git -C ${path} rev-list --count refs/remotes/origin/main..HEAD 2>/dev/null`)
  if (unique.exitCode !== 0 || !/^\d+$/.test(unique.stdout.trim())) {
    return { removable: false, reason: "unique-history proof unavailable" }
  }
  if (unique.stdout.trim() !== "0") return { removable: false, reason: "unique history" }

  return { removable: true, reason: "registered, clean, and landed" }
}

async function removeGcCandidate(
  gitRoot: string,
  candidatePath: string,
  censusProvider: NonNullable<GcDependencies["inspectProcessCwds"]>,
): Promise<void> {
  const liveProof = proveNoLiveCwd(candidatePath, await readGcCwdCensus(censusProvider))
  if (!liveProof.removable) {
    throw new Error(`Refusing to remove ${candidatePath}: ${liveProof.reason}`)
  }

  const leaseProof = proveNoLiveLease(candidatePath)
  if (!leaseProof.removable) {
    throw new Error(`Refusing to remove ${candidatePath}: ${leaseProof.reason}`)
  }

  const proof = await proveGcCandidate(gitRoot, candidatePath)
  if (!proof.removable) {
    throw new Error(`Refusing to remove ${candidatePath}: ${proof.reason}`)
  }

  await poolWorktreeMechanics(gitRoot).remove(candidatePath, {
    operation: `agent clone GC worktree remove ${candidatePath}`,
  })

  const registrations = await registeredWorktreePaths(gitRoot)
  if (existsSync(candidatePath) || registrations.has(resolve(candidatePath))) {
    throw new Error(`git reported success but did not fully remove linked worktree ${candidatePath}`)
  }
}

export async function gcAgentClones(
  opts: GcOptions = {},
  dependencies: GcDependencies = {},
): Promise<{
  deleted: AgentCloneStatus[]
  preserved: AgentCloneStatus[]
}> {
  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(1)
  }
  const root = opts.root ?? join(gitRoot, ".claude/worktrees")
  const dryRun = opts.dryRun ?? false
  const minAgeHours = opts.minAgeHours ?? 0
  const includeUnique = opts.includeUniqueWork ?? false

  const clones = await listAgentClones(root)
  if (clones.length === 0) {
    info(`No agent clones at ${root}`)
    return { deleted: [], preserved: [] }
  }

  const deleted: AgentCloneStatus[] = []
  const preserved: AgentCloneStatus[] = []
  const reasons = new Map<string, string>()
  const registrations = await registeredWorktreePaths(gitRoot)
  const censusProvider = dependencies.inspectProcessCwds ?? (() => inspectProcessCwds())
  // No census, no proof: every candidate is preserved, with the reason beside it.
  const cwdCensus = await readGcCwdCensus(censusProvider)

  if (includeUnique) {
    warn("--include-unique-work is retained for compatibility but is now a safety no-op; unique work is preserved")
  }

  for (const c of clones) {
    const oldEnough = c.ageHours >= minAgeHours
    const liveProof = proveNoLiveCwd(c.path, cwdCensus)
    const leaseProof = proveNoLiveLease(c.path)
    const proof = !oldEnough
      ? { removable: false, reason: `younger than ${minAgeHours}h` }
      : !liveProof.removable
        ? liveProof
        : !leaseProof.removable
          ? leaseProof
          : await proveGcCandidate(gitRoot, c.path, registrations)
    reasons.set(c.path, proof.reason)
    if (proof.removable) {
      deleted.push(c)
    } else {
      preserved.push(c)
    }
  }

  // Report
  console.log(BOLD + (dryRun ? "DRY RUN — " : "") + `Agent clones at ${root}` + RESET)
  console.log(DIM + `  ${clones.length} total · ${deleted.length} to delete · ${preserved.length} to preserve` + RESET)
  console.log("")
  for (const c of clones) {
    const tag = deleted.includes(c) ? RED + "DELETE  " + RESET : GREEN + "PRESERVE" + RESET
    const ageStr = `${c.ageHours.toFixed(1)}h`
    const classSummary = c.class === "dirty" ? `${c.class} (${c.uncommitted} uncommitted)` : c.class
    const why = `${classSummary}; ${reasons.get(c.path) ?? "unproven"}`
    const cascade = c.cascadeCount > 0 ? YELLOW + ` +${c.cascadeCount} nested cascade` + RESET : ""
    console.log(`  ${tag}  ${c.name.padEnd(40)} ${DIM}${ageStr.padStart(7)}${RESET}  ${why}${cascade}`)
  }
  // Surface cascades inside PRESERVED clones — those won't be cleaned by
  // outer deletion. They require deliberate recovery before any cleanup.
  const preservedWithCascade = preserved.filter((c) => c.cascadeCount > 0)
  if (preservedWithCascade.length > 0) {
    console.log("")
    console.log(YELLOW + "  Note: preserved clones contain nested cascades:" + RESET)
    for (const c of preservedWithCascade) {
      console.log(DIM + `    ${c.name} contains ${c.cascadeCount} inner clone(s) at .claude/worktrees/` + RESET)
    }
    console.log(DIM + "  Cascades are pre-2026-04-23 inheritance junk; review the parent before deleting." + RESET)
  }

  if (dryRun || deleted.length === 0) {
    return { deleted, preserved }
  }

  console.log("")
  info(`Removing ${deleted.length} registered linked worktree(s) through Git...`)
  for (const c of deleted) {
    await removeGcCandidate(gitRoot, c.path, censusProvider)
  }
  success(`Removed ${deleted.length} registered linked worktree(s)`)

  return { deleted, preserved }
}

// ============================================
// Audit (read-only health check, no deletes)
// ============================================

/**
 * Audit findings for `bun worktree audit`. Each finding describes a hygiene
 * issue, never a fix — the audit is read-only and never deletes/resets state.
 *
 * Severities:
 *   "error"  — corrupted state that blocks normal use (UU files, mid-rebase, broken submodules)
 *   "warn"   — divergence that will bite eventually (>100 commits behind, dups already on main)
 *   "info"   — drift worth knowing about (formatter-noise siblings, slot-location drift)
 */
export type AuditSeverity = "error" | "warn" | "info"

export interface AuditFinding {
  worktree: string
  branch: string
  severity: AuditSeverity
  /** Stable kebab-case id for tooling/CI to match against. */
  check: string
  message: string
  /** Optional structured payload for JSON consumers. */
  details?: Record<string, unknown>
}

interface WorktreeMeta {
  path: string
  name: string
  branch: string
  isDetached: boolean
}

async function getCommitsAhead(wtPath: string): Promise<number> {
  const r = await safeExec($`cd ${wtPath} && git rev-list --count main..HEAD 2>/dev/null`)
  return parseInt(r.stdout.trim() || "0", 10) || 0
}

async function getCommitsBehind(wtPath: string): Promise<number> {
  const r = await safeExec($`cd ${wtPath} && git rev-list --count HEAD..main 2>/dev/null`)
  return parseInt(r.stdout.trim() || "0", 10) || 0
}

async function lastCommitAgeHours(wtPath: string): Promise<number> {
  const r = await safeExec($`cd ${wtPath} && git log -1 --format=%ct HEAD 2>/dev/null`)
  const ts = parseInt(r.stdout.trim() || "0", 10)
  if (!ts) return 0
  return (Date.now() / 1000 - ts) / 3600
}

async function isMidRebaseOrMerge(wtPath: string): Promise<{ rebase: boolean; merge: boolean }> {
  // .git in a worktree is a file pointing at gitdir; resolve via git rev-parse.
  const r = await safeExec($`cd ${wtPath} && git rev-parse --git-dir 2>/dev/null`)
  const dir = r.stdout.trim()
  if (!dir) return { rebase: false, merge: false }
  const abs = dir.startsWith("/") ? dir : join(wtPath, dir)
  return {
    rebase: existsSync(join(abs, "rebase-merge")) || existsSync(join(abs, "rebase-apply")),
    merge: existsSync(join(abs, "MERGE_HEAD")),
  }
}

async function dupCommitsAlreadyOnMain(wtPath: string): Promise<number> {
  const r = await safeExec($`cd ${wtPath} && git cherry main HEAD 2>/dev/null`)
  let dups = 0
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("- ")) dups++
  }
  return dups
}

async function uniqueCommitsCount(wtPath: string): Promise<number> {
  const r = await safeExec($`cd ${wtPath} && git cherry main HEAD 2>/dev/null`)
  let unique = 0
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("+ ")) unique++
  }
  return unique
}

async function uuFiles(wtPath: string): Promise<string[]> {
  const r = await safeExec(
    $`cd ${wtPath} && git status --porcelain --untracked-files=all --ignore-submodules=none 2>/dev/null`,
  )
  return r.stdout
    .split("\n")
    .filter((l) => l.startsWith("UU ") || l.startsWith("AA ") || l.startsWith("DD "))
    .map((l) => l.slice(3))
}

async function fileSha256(p: string): Promise<string | null> {
  if (!existsSync(p)) return null
  const r = await safeExec($`shasum -a 256 ${p} 2>/dev/null`)
  return r.stdout.split(" ")[0] ?? null
}

/**
 * Canonical pool-slot path: `<poolRoot>/<repoBasename>-wtN`. With the default
 * (sibling) pool root that is the historic `<repoParent>/<repo>-wtN` layout;
 * with a configured `worktree.poolRoot` it is the contained pool (e.g.
 * `<repo>/.worktrees/<repo>-wtN`).
 *
 * Legacy slots live under `<gitRoot>/.claude/worktrees/wtN` (pre-sibling era)
 * or — once a contained pool is configured — at the old sibling location. The
 * audit flags both so they migrate as agents recycle.
 */
export function isCanonicalSlotPath(wtPath: string, gitRoot: string, poolRoot: string): boolean {
  const expectedPrefix = `${join(poolRoot, basename(gitRoot))}-wt`
  if (!wtPath.startsWith(expectedPrefix)) return false
  return /^\d+$/.test(wtPath.slice(expectedPrefix.length))
}

function isLegacySlotPath(wtPath: string, gitRoot: string): boolean {
  const legacyRoot = join(gitRoot, ".claude", "worktrees")
  if (!wtPath.startsWith(legacyRoot + "/")) return false
  return /^wt\d+$/.test(wtPath.slice(legacyRoot.length + 1))
}

/**
 * A slot sitting at the historic sibling location while the configured pool
 * root points elsewhere (i.e. a contained pool is active). Not a defect — a
 * live slot keeps working from the legacy location — but it should migrate on
 * its next recycle.
 */
function isLegacySiblingSlotPath(wtPath: string, gitRoot: string, poolRoot: string): boolean {
  const siblingParent = dirname(gitRoot)
  if (poolRoot === siblingParent) return false
  return isCanonicalSlotPath(wtPath, gitRoot, siblingParent)
}

export interface AuditOptions {
  json?: boolean
  /** Threshold (commits) — flag worktrees this far behind main. Default 100. */
  behindThreshold?: number
  /** Threshold (days) — flag stale unique-work worktrees. Default 14. */
  staleAgeDays?: number
}

/**
 * Run worktree-hygiene audit. Read-only — never writes, never resets, never
 * deletes. Returns findings (also printed unless json=true).
 */
export async function auditWorktrees(opts: AuditOptions = {}): Promise<AuditFinding[]> {
  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(1)
  }
  const behindThreshold = opts.behindThreshold ?? 100
  const staleAgeHours = (opts.staleAgeDays ?? 14) * 24
  const poolRoot = resolvePoolRoot(gitRoot)

  const raw = await getWorktrees(gitRoot)
  const worktrees: WorktreeMeta[] = raw.map((w) => ({
    path: w.path,
    name: basename(w.path),
    branch: w.branch,
    isDetached: w.isDetached,
  }))

  const findings: AuditFinding[] = []
  if (await sharedWorktreeConfigIsPoisoned(gitRoot)) {
    const primary = worktrees.find((worktree) => worktree.path === gitRoot)
    findings.push({
      worktree: primary?.name ?? basename(gitRoot),
      branch: primary?.branch ?? "(shared config)",
      severity: "error",
      check: "shared-worktree-config-poisoned",
      message:
        "shared Git config has extensions.worktreeConfig=true with core.bare=true; every linked worktree can " +
        `report as bare. Repair from the primary worktree: git -C ${gitRoot} config --worktree core.bare false && ` +
        `git -C ${gitRoot} config --local --unset-all core.bare`,
      details: { extensionsWorktreeConfig: true, coreBare: true },
    })
  }
  const dirtyFileShas = new Map<string, Map<string, string[]>>() // file basename → sha → wts

  for (const wt of worktrees) {
    const isMain = wt.path === gitRoot
    const wtName = wt.name

    // Skip the main worktree from per-worktree drift checks (it's the target).
    if (!isMain) {
      const canonicalSlot = join(poolRoot, slotDirName(basename(gitRoot), wtName))
      if (isLegacySlotPath(wt.path, gitRoot)) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "info",
          check: "slot-location-legacy",
          message: `legacy slot at ${wt.path} — recycle to canonical pool location ${canonicalSlot}`,
          details: { path: wt.path, canonical: canonicalSlot },
        })
      } else if (isLegacySiblingSlotPath(wt.path, gitRoot, poolRoot)) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "info",
          check: "slot-location-legacy-sibling",
          message:
            `slot at legacy sibling location ${wt.path} — the configured pool is ${poolRoot}; ` +
            `migrate on next recycle: bun worktree remove ${wtName} && bun worktree create ${wtName}`,
          details: { path: wt.path, canonical: canonicalSlot, poolRoot },
        })
      } else if (!isCanonicalSlotPath(wt.path, gitRoot, poolRoot)) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "info",
          check: "slot-location-drift",
          message: `worktree at non-canonical path ${wt.path} (canonical: ${join(poolRoot, `${basename(gitRoot)}-wtN`)})`,
          details: { path: wt.path, poolRoot },
        })
      }
    }

    // Detached HEAD with UU files
    const uu = await uuFiles(wt.path)
    if (uu.length > 0) {
      const sev: AuditSeverity = wt.isDetached ? "error" : "warn"
      findings.push({
        worktree: wtName,
        branch: wt.branch,
        severity: sev,
        check: wt.isDetached ? "detached-head-with-uu" : "uu-conflicts",
        message: `${uu.length} unmerged file(s)${wt.isDetached ? " on detached HEAD" : ""}: ${uu.slice(0, 3).join(", ")}${uu.length > 3 ? "..." : ""}`,
        details: { uu },
      })
    }

    // Mid-rebase / mid-merge
    const stuck = await isMidRebaseOrMerge(wt.path)
    if (stuck.rebase || stuck.merge) {
      findings.push({
        worktree: wtName,
        branch: wt.branch,
        severity: "error",
        check: "stuck-merge-state",
        message: stuck.rebase ? "mid-rebase — abort or continue before further use" : "mid-merge — resolve or abort",
        details: stuck,
      })
    }

    // Dist-only workspace packages with no dist/ — slot not vitest-ready
    for (const pkgDir of listWorkspacePackages(wt.path)) {
      if (!needsDistBuild(pkgDir)) continue
      const rel = relative(wt.path, pkgDir)
      findings.push({
        worktree: wtName,
        branch: wt.branch,
        severity: "warn",
        check: "dist-missing",
        message: `${rel} has dist-only exports but no dist/ — targeted vitest cannot load it. Fix: cd ${pkgDir} && bun run build`,
        details: { package: rel },
      })
    }

    // Vendor-resolution readiness (@km/infra/19945) — only for worktrees that
    // are SUPPOSED to run the workspace: main + pool slots (configured pool or
    // the legacy sibling location, where agents run focused vitest; wt5 was
    // the plateau). Non-canonical worktrees (chief's `--fs-only` integration
    // worktrees, ad-hoc clones) deliberately skip submodule init / install, so
    // their submodule + node_modules state is not a readiness defect —
    // flagging it is noise (they are already surfaced via slot-location-drift).
    if (
      isMain ||
      isCanonicalSlotPath(wt.path, gitRoot, poolRoot) ||
      isLegacySiblingSlotPath(wt.path, gitRoot, poolRoot)
    ) {
      // Uninitialized submodules — the ROOT CAUSE of the wt5 plateau. An empty
      // vendor/<pkg> cannot resolve through node_modules and bare imports fail
      // before code runs. Read-only.
      for (const sub of await uninitializedSubmodules(wt.path)) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "error",
          check: "submodule-uninitialized",
          message:
            `submodule ${sub} is not initialized — its workspace package cannot resolve through node_modules ` +
            `and bare imports fail before code runs. Fix: cd ${wt.path} && bun worktree fix-submodules ${wt.path}`,
          details: { submodule: sub },
        })
      }

      // Vendor/workspace packages whose node_modules/<name> symlink is PRESENT
      // but does not resolve (dangling / empty target) — a bare `import
      // "<name>"` dies before code runs. Read-only check.
      for (const u of unresolvedWorkspaceSymlinks(wt.path)) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "warn",
          check: "workspace-symlink-unresolved",
          message:
            `${u.name} → node_modules/${u.name} does not resolve (${u.reason}) — a bare import of ${u.name} ` +
            `fails before code runs (targeted vitest cannot load it). ` +
            `Fix: cd ${wt.path} && bun worktree fix-submodules ${wt.path} && bun install`,
          details: { package: u.packageDir, nodeModulesPath: u.nodeModulesPath, reason: u.reason },
        })
      }
    }

    if (isMain) continue

    // Branch divergence vs main
    const ahead = await getCommitsAhead(wt.path)
    const behind = await getCommitsBehind(wt.path)

    // Dup commits already on main (cherry "-")
    if (ahead > 0) {
      const dups = await dupCommitsAlreadyOnMain(wt.path)
      const unique = await uniqueCommitsCount(wt.path)
      if (dups > 0 && unique === 0) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "warn",
          check: "duplicate-commits-on-main",
          message: `${dups} commit(s) already applied to main (cherry "-"), 0 unique. Reset to main is safe.`,
          details: { dups, unique, ahead },
        })
      }
    }

    if (behind > behindThreshold) {
      findings.push({
        worktree: wtName,
        branch: wt.branch,
        severity: "warn",
        check: "branch-stale-vs-main",
        message: `${behind} commits behind main (threshold: ${behindThreshold})`,
        details: { behind, threshold: behindThreshold },
      })
    }

    // Stale: unique work + last commit > N days ago
    const unique = await uniqueCommitsCount(wt.path)
    if (unique > 0) {
      const ageHours = await lastCommitAgeHours(wt.path)
      if (ageHours > staleAgeHours) {
        findings.push({
          worktree: wtName,
          branch: wt.branch,
          severity: "warn",
          check: "stale-unique-work",
          message: `${unique} unique commit(s), last commit ${(ageHours / 24).toFixed(1)}d ago — rebase or merge before it bitrots`,
          details: { unique, ageDays: ageHours / 24 },
        })
      }
    }

    // Track dirty files for cross-worktree formatter-noise detection
    const status = await getWorktreeStatus(wt.path)
    for (const change of status.changes) {
      // Lines look like " M apps/foo.ts" — strip the 3-char prefix
      const filePath = change.slice(3)
      if (!filePath || change.startsWith("??")) continue
      const abs = join(wt.path, filePath)
      const sha = await fileSha256(abs)
      if (!sha) continue
      const byFile = dirtyFileShas.get(filePath) ?? new Map<string, string[]>()
      const wts = byFile.get(sha) ?? []
      wts.push(wtName)
      byFile.set(sha, wts)
      dirtyFileShas.set(filePath, byFile)
    }
  }

  // Cross-worktree: same dirty file with same sha across ≥2 worktrees → formatter noise
  for (const [filePath, byFile] of dirtyFileShas) {
    for (const [sha, wts] of byFile) {
      if (wts.length >= 2) {
        for (const wtName of wts) {
          findings.push({
            worktree: wtName,
            branch: worktrees.find((w) => w.name === wtName)?.branch ?? "",
            severity: "info",
            check: "formatter-noise-sibling",
            message: `${filePath} has identical bytes (sha ${sha.slice(0, 8)}) across ${wts.length} worktrees — likely formatter run, not real WIP`,
            details: { filePath, sha, siblings: wts },
          })
        }
      }
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({ gitRoot, worktrees: worktrees.length, findings }, null, 2))
    return findings
  }

  // Human-readable output
  const counts = { error: 0, warn: 0, info: 0 }
  for (const f of findings) counts[f.severity]++

  console.log(BOLD + `Worktree audit — ${gitRoot}` + RESET)
  console.log(
    DIM +
      `  ${worktrees.length} worktree(s) · ` +
      `${RED}${counts.error} error${RESET}${DIM} · ` +
      `${YELLOW}${counts.warn} warn${RESET}${DIM} · ` +
      `${CYAN}${counts.info} info${RESET}${DIM}` +
      RESET,
  )
  console.log("")

  if (findings.length === 0) {
    success("All worktrees clean.")
    return findings
  }

  const byWt = new Map<string, AuditFinding[]>()
  for (const f of findings) {
    const list = byWt.get(f.worktree) ?? []
    list.push(f)
    byWt.set(f.worktree, list)
  }

  for (const [wtName, fs] of byWt) {
    const wt = worktrees.find((w) => w.name === wtName)
    const branch = wt ? formatBranchColor(wt) : wtName
    console.log(`  ${BOLD}${wtName}${RESET}  ${DIM}(${branch})${RESET}`)
    for (const f of fs) {
      const tag =
        f.severity === "error" ? RED + "✗" + RESET : f.severity === "warn" ? YELLOW + "⚠" + RESET : CYAN + "ℹ" + RESET
      console.log(`    ${tag} ${DIM}[${f.check}]${RESET} ${f.message}`)
    }
  }
  console.log("")
  if (counts.error > 0) {
    console.log(DIM + "Recovery: stuck rebases → `git rebase --abort` in the worktree." + RESET)
  }
  if (counts.warn > 0) {
    console.log(
      DIM + "Cleanup: branches with only `-` commits can be reset to main: `git reset --hard origin/main`." + RESET,
    )
  }

  return findings
}

async function sharedWorktreeConfigIsPoisoned(gitRoot: string): Promise<boolean> {
  const [worktreeConfig, coreBare] = await Promise.all([
    sharedConfigBool(gitRoot, "extensions.worktreeConfig"),
    sharedConfigBool(gitRoot, "core.bare"),
  ])
  return worktreeConfig === true && coreBare === true
}

async function sharedConfigBool(gitRoot: string, key: string): Promise<boolean | undefined> {
  const result = await safeExec($`git -C ${gitRoot} config --local --get --bool ${key} 2>/dev/null`)
  if (result.exitCode === 1) return undefined
  if (result.exitCode !== 0) {
    throw new Error(
      `worktree audit could not read shared ${key}; run \`git -C ${gitRoot} config --local --get ${key}\` to repair it`,
    )
  }
  const value = result.stdout.trim()
  if (value === "true") return true
  if (value === "false") return false
  throw new Error(`worktree audit received invalid boolean ${key}=${JSON.stringify(value)}`)
}

// ============================================
// Commands
// ============================================

export interface CreateOptions extends WorktreeSetupOptions {
  excludedSubmodules?: readonly string[]
  allowDirty?: boolean // Skip uncommitted changes check
  /** Exact absolute checkout path supplied by a composing caller; naming stays with that caller. */
  destination?: string
  /**
   * Explicit base ref for a NEW branch / pool slot (`--base <ref>`). Skips the
   * default fetch-then-`origin/main` base resolution — the offline / deliberate
   * escape hatch. Ignored-with-a-loud-error when the target branch already
   * exists (the branch's own tip is the base then; a silently dropped flag
   * would be a silent error).
   */
  base?: string
}

async function checkUncommittedChanges(
  gitRoot: string,
  submodules: string[],
  excludedSubmodules?: readonly string[],
): Promise<void> {
  info("Checking for uncommitted changes...")
  const issues: string[] = []

  // Check main repo
  const mainStatus = await getWorktreeStatus(gitRoot, { excludedSubmodules })
  if (mainStatus.dirty) {
    issues.push(`Main repo has ${mainStatus.changes.length} uncommitted change(s)`)
    for (const change of mainStatus.changes.slice(0, 3)) {
      issues.push(DIM + `    ${change}` + RESET)
    }
    if (mainStatus.changes.length > 3) {
      issues.push(DIM + `    ... and ${mainStatus.changes.length - 3} more` + RESET)
    }
  }

  // Check submodules for uncommitted changes
  for (const submodule of submodules) {
    const subPath = join(gitRoot, submodule)
    if (!existsSync(join(subPath, ".git"))) continue

    const localExclusions = excludedSubmodules
      ?.filter((path) => path.startsWith(`${submodule}/`))
      .map((path) => path.slice(submodule.length + 1))
    const subStatus = await getWorktreeStatus(subPath, { excludedSubmodules: localExclusions })
    if (subStatus.dirty) {
      issues.push(`Submodule ${submodule} has ${subStatus.changes.length} uncommitted change(s)`)
    }
  }

  if (issues.length > 0) {
    error("Cannot create worktree - uncommitted changes detected:")
    console.log("")
    for (const issue of issues) {
      console.log(YELLOW + "  " + issue + RESET)
    }
    console.log("")
    console.log("The new worktree would not include these uncommitted changes,")
    console.log("which could lead to confusion about what code is where.")
    console.log("")
    console.log("Options:")
    console.log(CYAN + "  1. Commit your changes first" + RESET)
    console.log(CYAN + "  2. Use --allow-dirty to create anyway — these MAIN-repo" + RESET)
    console.log(CYAN + "     changes stay in main; the new slot just starts without them" + RESET)
    process.exit(1)
  }
  success("Working tree is clean")
}

/**
 * The repository whose index selects a component's gitlink: the deepest consulted component whose
 * path is a proper ancestor of `path`. A nested component is selected in the repository it lives
 * in, never the root, so its selected commit must be read from that owning repository's index.
 */
function owningRepository(
  gitRoot: string,
  components: readonly ConsultedRepository[],
  path: string,
): { root: string; gitlinkPath: string } {
  let owner: ConsultedRepository | undefined
  for (const component of components) {
    if (component.path === path) continue
    if (component.path !== "." && !path.startsWith(`${component.path}/`)) continue
    if (owner === undefined || component.path.length > owner.path.length) owner = component
  }
  if (owner === undefined || owner.path === ".") return { root: gitRoot, gitlinkPath: path }
  return { root: join(gitRoot, owner.path), gitlinkPath: path.slice(owner.path.length + 1) }
}

/**
 * Local proof that `commit` at component `path` was published: the root's `refs/remotes/origin/main` pins it, read
 * through each owning component's pinned tree. A component's main advances only through the root queue's merge, which
 * publishes it, so a pin on the root's fetched main is publication evidence that needs no remote. Seats may not query
 * GitHub at all (their gitconfig refuses every GitHub URL, ag 52c8ed94b), so this is their evidence. Returns the
 * evidence as a sentence, or undefined when the root's main does not pin exactly this commit.
 */
export async function pinnedByOriginMain(
  gitRoot: string,
  components: readonly ConsultedRepository[],
  path: string,
  commit: string,
): Promise<string | undefined> {
  const owners = components
    .filter((entry) => entry.path !== "." && path.startsWith(`${entry.path}/`))
    .sort((a, b) => a.path.length - b.path.length)
  let repository = gitRoot
  let rev = "refs/remotes/origin/main"
  let prefix = ""
  for (const step of [...owners.map((entry) => entry.path), path]) {
    const relative = prefix === "" ? step : step.slice(prefix.length + 1)
    const pinned = await $`git -C ${repository} rev-parse --verify --quiet ${`${rev}:${relative}`}`.quiet().nothrow()
    const sha = pinned.stdout.toString().trim()
    if (pinned.exitCode !== 0 || sha === "") return undefined
    repository = join(gitRoot, step)
    rev = sha
    prefix = step
  }
  return rev === commit
    ? `${commit} is pinned by ${gitRoot} refs/remotes/origin/main, so the root queue published it`
    : undefined
}

async function checkUnpushedSubmodules(gitRoot: string, components: readonly ConsultedRepository[]): Promise<void> {
  info("Checking submodule commits are published on current remotes...")
  const submodules = components.filter((entry) => entry.path !== ".").map((entry) => entry.path)
  const observations = await Promise.all(
    submodules.map(async (submodule) => {
      const subPath = join(gitRoot, submodule)
      if (!existsSync(join(subPath, ".git"))) return undefined
      const owner = owningRepository(gitRoot, components, submodule)
      const lsTree = await $`git -C ${owner.root} ls-tree HEAD ${owner.gitlinkPath}`.quiet()
      const expectedCommit = lsTree.stdout.toString().split(/\s+/u)[2]
      if (!expectedCommit) throw new Error(`Missing selected gitlink for ${submodule} in ${owner.root}`)
      let published: boolean
      try {
        published = await commitExistsOnRemote(subPath, expectedCommit)
      } catch (unavailable) {
        const evidence = await pinnedByOriginMain(gitRoot, components, submodule, expectedCommit)
        if (evidence === undefined) throw unavailable
        const why = unavailable instanceof Error ? unavailable.message : String(unavailable)
        info(`${submodule}: its remote did not answer (${why}); ${evidence}`)
        return undefined
      }
      return published ? undefined : { submodule, expectedCommit }
    }),
  )
  const unpushed = observations.filter((row) => row !== undefined)
  if (unpushed.length > 0) {
    error("Found submodule commits unreachable from configured remotes:")
    for (const { submodule, expectedCommit } of unpushed) {
      console.log(YELLOW + `  - ${submodule} (${expectedCommit})` + RESET)
      console.log(
        `  Preserve that exact commit from its owned authoring environment for ${submodule}, then submit that environment's branch through Yrd.`,
      )
    }
    console.log(
      `  Current checkout: ${gitRoot}; use the owned-environment Yrd/GitSuper delivery path, then retry creation.`,
    )
    console.log("  From the owned authoring environment, replace the path and branch placeholders:")
    console.log("    @in <owned-environment-path> -- bun yrd submit <task-branch> --prepare")
    console.log(`  Workflow: ${join(import.meta.dir, "..", "README.md")}#publish-components-before-creation`)
    process.exit(1)
  }
  success("Submodules OK")
}

//
// Find and kill `dolt sql-server` processes whose cwd is inside the given
// worktree path.
//
// Why this exists: when a worktree has its own .beads/, bd spawns a
// `dolt sql-server` daemon that reparents to launchd (PID 1) and survives
// beyond the session that started it. Git `worktree remove` doesn't know
// about these daemons, so they accumulate — after a few days of agent
// activity, `ps aux | grep 'dolt sql-server'` shows 9+ processes, most
// with cwds pointing at long-deleted .claude/worktrees/agent-<id>/.beads
// subpaths. These zombies contribute to .git/index.lock contention (shared
// git store across worktrees) and flood the tribe health monitor with
// lock warnings that name already-dead PIDs.
//
// Fix: before `git worktree remove` tears down the filesystem, find any
// `dolt sql-server` whose cwd is inside the worktree path and kill it.
// SIGTERM first, SIGKILL after a short grace period for stragglers.
//
async function killWorktreeDoltServers(worktreePath: string): Promise<number> {
  const normalized = worktreePath.endsWith("/") ? worktreePath : `${worktreePath}/`

  const pgrep = await safeExec($`pgrep -f "dolt sql-server"`.quiet())
  if (pgrep.exitCode !== 0) return 0
  const pids = pgrep.stdout
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => parseInt(p, 10))
    .filter((p) => !Number.isNaN(p))
  if (pids.length === 0) return 0

  const toKill: number[] = []
  for (const pid of pids) {
    const cwd = await safeExec($`lsof -p ${pid} -a -d cwd 2>/dev/null`.quiet())
    if (cwd.exitCode !== 0) continue
    if (cwd.stdout.includes(normalized)) toKill.push(pid)
  }
  if (toKill.length === 0) return 0

  for (const pid of toKill) {
    try {
      process.kill(pid, "SIGTERM")
    } catch {
      // already gone / permission — ignore
    }
  }

  // Grace period, then escalate to SIGKILL for any survivor
  await Bun.sleep(1500)
  for (const pid of toKill) {
    try {
      process.kill(pid, 0) // probe; throws if dead
      process.kill(pid, "SIGKILL")
    } catch {
      // probe failed = already dead, which is the goal
    }
  }

  return toKill.length
}

export interface DependencyInstallPlan {
  readonly command: "bun" | "npm"
  readonly args: readonly string[]
}

export interface InstallDependenciesDeps {
  readonly run?: (
    cwd: string,
    command: DependencyInstallPlan["command"],
    args: readonly string[],
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>
}

export function dependencyInstallPlan(worktreePath: string): DependencyInstallPlan | null {
  const hasBunLock = existsSync(join(worktreePath, "bun.lockb")) || existsSync(join(worktreePath, "bun.lock"))
  const hasPackageJson = existsSync(join(worktreePath, "package.json"))
  if (!hasPackageJson) return null
  if (hasBunLock) return { command: "bun", args: ["install", "--frozen-lockfile"] }
  if (existsSync(join(worktreePath, "package-lock.json"))) return { command: "npm", args: ["ci"] }
  return null
}

async function runDependencyInstall(
  worktreePath: string,
  command: DependencyInstallPlan["command"],
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await safeExec($`cd ${worktreePath} && ${command} ${args} 2>&1`)
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: "" }
}

export async function installDependencies(worktreePath: string, deps: InstallDependenciesDeps = {}): Promise<void> {
  const plan = dependencyInstallPlan(worktreePath)

  if (plan !== null) {
    const display = `${plan.command} ${plan.args.join(" ")}`
    info(`Running ${display}...`)
    const result = await (deps.run ?? runDependencyInstall)(worktreePath, plan.command, plan.args)
    if (result.exitCode !== 0) {
      throw new Error(`${display} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`)
    }
    success("Dependencies installed")
  }

  // bun install hoists workspace packages to root node_modules only when
  // a non-workspace package transitively depends on them. Workspace packages
  // depended on only by other workspace packages can end up nested-only
  // (e.g. vendor/silvery/packages/ag-react/node_modules/@silvery/ag exists,
  // but <root>/node_modules/@silvery/ag is missing). Tests that import
  // @silvery/ag from outside that ag-react subtree fail with
  // "Cannot find package '@silvery/ag'". km-bearly.worktree-create-silvery-symlinks.
  // The fix: after bun install, walk every workspace glob in the root
  // package.json, and for each workspace package whose root-level symlink
  // is missing, create it. Idempotent — existing symlinks are left alone.
  ensureWorkspaceSymlinks(worktreePath)

  // Workspace packages with dist-only exports are unloadable until built —
  // a fresh clone has no dist/, so the first targeted test run dies in
  // module resolution. Build them now so the slot is usable immediately.
  await buildMissingDistPackages(worktreePath)
}

/**
 * Read root package.json's `workspaces` array (if any), expand each glob
 * pattern (only trailing `/*` is supported — the only form km uses), and
 * return absolute paths to every workspace package directory.
 */
function listWorkspacePackages(rootPath: string): string[] {
  const pkgPath = join(rootPath, "package.json")
  if (!existsSync(pkgPath)) return []
  let pkg: { workspaces?: string[] | { packages?: string[] } }
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { workspaces?: string[] | { packages?: string[] } }
  } catch {
    // silent-fallback-allow: malformed package.json disables optional workspace symlink repair only.
    return []
  }
  const globs = Array.isArray(pkg.workspaces)
    ? pkg.workspaces
    : Array.isArray(pkg.workspaces?.packages)
      ? pkg.workspaces.packages
      : []
  const out: string[] = []
  for (const glob of globs) {
    if (!glob.endsWith("/*")) continue
    const parent = join(rootPath, glob.slice(0, -2))
    if (!existsSync(parent)) continue
    let entries: string[]
    try {
      entries = readdirSync(parent)
    } catch {
      continue
    }
    for (const e of entries) {
      const dir = join(parent, e)
      if (existsSync(join(dir, "package.json"))) out.push(dir)
    }
  }
  return out
}

/** Collect every string leaf of a package.json `exports` value. */
function exportLeaves(exports: unknown): string[] {
  if (typeof exports === "string") return [exports]
  if (exports && typeof exports === "object") {
    return Object.values(exports as Record<string, unknown>).flatMap(exportLeaves)
  }
  return []
}

/**
 * A workspace package whose `exports` resolve ONLY into `./dist/` cannot be
 * imported (by Vitest, Bun, or Node) until its build runs — unlike src-first
 * packages whose exports point at `./src/*.ts`. A fresh worktree has no
 * dist/, so targeted test runs fail in module resolution until someone
 * repairs the slot by hand. True when exports are dist-only, a `build`
 * script exists to produce dist/, and dist/ is currently absent.
 */
function hasDistBuild(pkgDir: string): boolean {
  const pkgPath = join(pkgDir, "package.json")
  if (!existsSync(pkgPath)) return false
  let pkg: { exports?: unknown; scripts?: Record<string, string> }
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as typeof pkg
  } catch {
    // silent-fallback-allow: malformed package.json disables optional dist-build repair only.
    return false
  }
  const leaves = exportLeaves(pkg.exports)
  if (leaves.length === 0 || !leaves.every((l) => l.startsWith("./dist/"))) return false
  if (!pkg.scripts?.build) return false
  return true
}

export function needsDistBuild(pkgDir: string): boolean {
  return hasDistBuild(pkgDir) && !existsSync(join(pkgDir, "dist"))
}

/**
 * Build every workspace package `needsDistBuild` flags, so a fresh slot is
 * immediately loadable by targeted Vitest runs. Loud on failure (never
 * silent) but non-fatal — same contract as the bun-install step above.
 */
export async function buildMissingDistPackages(worktreePath: string): Promise<void> {
  for (const pkgDir of listWorkspacePackages(worktreePath)) {
    if (!needsDistBuild(pkgDir)) continue
    const rel = relative(worktreePath, pkgDir)
    info(`Building ${rel}/dist (dist-only exports, dist/ missing)...`)
    const result = await safeExec($`cd ${pkgDir} && bun run build`)
    if (result.exitCode !== 0) {
      warn(`dist build FAILED for ${rel} — targeted vitest cannot load it. Repair: cd ${pkgDir} && bun run build`)
    } else {
      success(`Built ${rel}/dist`)
    }
  }
}

function workspacePackageName(pkgDir: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as { name?: string }
  return manifest.name
}

/**
 * For every workspace package, ensure <root>/node_modules/<package-name>
 * is a symlink to the package directory. Skip packages that already have
 * an entry (file, dir, or symlink) at that location — bun's existing
 * choices are preserved. Created symlinks are relative so the worktree
 * stays self-contained.
 */
function ensureWorkspaceSymlinks(rootPath: string): void {
  const pkgs = listWorkspacePackages(rootPath)
  if (pkgs.length === 0) return
  const nodeModules = join(rootPath, "node_modules")
  let linked = 0
  for (const pkgDir of pkgs) {
    let name: string | undefined
    try {
      name = workspacePackageName(pkgDir)
    } catch {
      continue
    }
    if (!name) continue
    const linkPath = join(nodeModules, name)
    // existsSync follows symlinks; if the target is missing it returns false
    // even when the symlink itself is present. Use a stat probe instead so
    // we don't clobber a broken-but-present symlink (those are bun's choice
    // to flag missing deps, not ours to repair).
    try {
      readdirSync(dirname(linkPath))
    } catch {
      mkdirSync(dirname(linkPath), { recursive: true })
    }
    let alreadyPresent = false
    try {
      // statSync would throw on missing target; readdirSync of the parent
      // and entry-name check is the cheapest probe that doesn't follow.
      const parentEntries = readdirSync(dirname(linkPath))
      alreadyPresent = parentEntries.includes(basename(linkPath))
    } catch {
      alreadyPresent = false
    }
    if (alreadyPresent) continue
    const target = relative(dirname(linkPath), pkgDir)
    try {
      symlinkSync(target, linkPath)
      linked++
    } catch {
      // Race with concurrent install or filesystem issue — log but keep going.
      warn(`failed to symlink ${name} → ${target}`)
    }
  }
  if (linked > 0) info(`Ensured ${linked} workspace symlink(s) in node_modules`)
}

/** Why a workspace package's `node_modules/<name>` entry fails to resolve. */
export type UnresolvedSymlinkReason = "missing" | "dangling" | "no-manifest"

export interface UnresolvedWorkspaceSymlink {
  /** package.json `name` of the workspace package. */
  name: string
  /** Workspace package directory, relative to the worktree root. */
  packageDir: string
  /** Expected `node_modules` entry, relative to the worktree root. */
  nodeModulesPath: string
  reason: UnresolvedSymlinkReason
}

/**
 * Classify a single expected `node_modules/<name>` entry. Null = resolves
 * (the entry exists, follows to a directory, and that directory has a
 * package.json). Otherwise the reason it does not resolve.
 *
 *   "missing"     no entry at all (symlink absent)
 *   "dangling"    a symlink whose target does not exist
 *   "no-manifest" an entry resolves but has no package.json — the uninitialized
 *                 submodule case (the symlink points at an EMPTY vendor/<pkg>
 *                 dir because `git submodule update --init` has not run)
 */
export function classifyWorkspaceSymlink(linkPath: string): UnresolvedSymlinkReason | null {
  // lstat does NOT follow symlinks: it answers "is there an entry here at all?"
  try {
    lstatSync(linkPath)
  } catch {
    return "missing"
  }
  // stat DOES follow symlinks: a throw means the symlink target is absent.
  let resolved: ReturnType<typeof statSync>
  try {
    resolved = statSync(linkPath)
  } catch {
    return "dangling"
  }
  if (!resolved.isDirectory()) return "no-manifest"
  // A bare `import "<name>"` resolves through the target's package.json; an
  // empty (uninitialized submodule) target dir has none → import fails.
  return existsSync(join(linkPath, "package.json")) ? null : "no-manifest"
}

/**
 * Workspace packages whose `node_modules/<name>` symlink is PRESENT but does
 * NOT resolve to a directory with a package.json — so a bare `import "<name>"`
 * throws before any code runs. This is the wt5 plateau (2026-06-15):
 * `vendor/mdspec` was uninitialized after a frozen install ran before `git
 * submodule update --init`, so `node_modules/mdspec` pointed at an empty
 * submodule dir and focused Vitest died in module resolution.
 * `ensureWorkspaceSymlinks` deliberately leaves a broken-but-present symlink
 * alone, and the audit never verified resolution — this read-only verifier
 * closes that gap. Never repairs.
 *
 * Scope is deliberately PRESENT-BUT-BROKEN, not "missing". A wholly-absent root
 * entry is NOT a reliable bug signal: bun only hoists a workspace package to
 * the root `node_modules` when something resolves it there, so a healthy
 * worktree legitimately lacks root entries for nested-resolved or unimported
 * packages (verified 2026-06-15: 9 such packages in a healthy km slot, several
 * of them declared dependencies, while the actually-broken `mdspec` is not a
 * declared dependency at all). A symlink that EXISTS but dangles was wired up
 * and then broke — that is unambiguous and false-positive-free.
 */
export function unresolvedWorkspaceSymlinks(rootPath: string): UnresolvedWorkspaceSymlink[] {
  const out: UnresolvedWorkspaceSymlink[] = []
  const nodeModules = join(rootPath, "node_modules")
  for (const pkgDir of listWorkspacePackages(rootPath)) {
    let name: string | undefined
    try {
      name = (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as { name?: string }).name
    } catch {
      // silent-fallback-allow: malformed package.json is the dist-build check's
      // concern; an unreadable manifest cannot be name-resolved here, so skip it.
      continue
    }
    if (!name) continue
    const linkPath = join(nodeModules, name)
    const reason = classifyWorkspaceSymlink(linkPath)
    // "missing" is excluded — see the doc comment (not a reliable bug signal).
    if (reason === "dangling" || reason === "no-manifest") {
      out.push({
        name,
        packageDir: relative(rootPath, pkgDir),
        nodeModulesPath: relative(rootPath, linkPath),
        reason,
      })
    }
  }
  return out
}

/**
 * Submodule paths reported as UNINITIALIZED by `git submodule status` (a `-`
 * prefix). An uninitialized vendor submodule is the ROOT CAUSE of the wt5
 * plateau: until `git submodule update --init` runs, `vendor/<pkg>` is empty,
 * so neither node_modules resolution nor a bare `import "<pkg>"` can work and
 * focused Vitest dies before any code runs. Pure parser — fixture-testable.
 *
 * `git submodule status` line shape (one of):
 *   ` <sha> vendor/foo (v1.2.3)`   initialized, at the recorded commit
 *   `+<sha> vendor/foo (v1.2.3-2)` initialized, at a DIFFERENT commit
 *   `-<sha> vendor/foo`            NOT initialized  ← the one we flag
 *   `U<sha> vendor/foo`            merge conflicts in the submodule
 */
export function parseUninitializedSubmodules(statusOutput: string): string[] {
  const out: string[] = []
  for (const raw of statusOutput.split("\n")) {
    if (raw[0] !== "-") continue
    // "-<sha> <path>" — drop the leading marker, then path is the 2nd field.
    const path = raw.slice(1).trim().split(/\s+/)[1]
    if (path) out.push(path)
  }
  return out
}

async function uninitializedSubmodules(wtPath: string): Promise<string[]> {
  const r = await safeExec($`cd ${wtPath} && git submodule status 2>/dev/null`)
  return parseUninitializedSubmodules(r.stdout)
}

async function allowDirenv(worktreePath: string): Promise<void> {
  if (!existsSync(join(worktreePath, ".envrc"))) return
  info("Allowing direnv...")
  const result = await safeExec($`direnv allow ${worktreePath} 2>&1`)
  if (result.exitCode === 0) success("Direnv allowed")
  else {
    console.error(
      `${worktreePath}: direnv allow unavailable (exit ${result.exitCode}): ${result.stdout.trim() || "no diagnostic output"}`,
    )
  }
}

async function installHooks(worktreePath: string): Promise<void> {
  if (!existsSync(join(worktreePath, "package.json"))) return
  const pkg = (await Bun.file(join(worktreePath, "package.json")).json()) as {
    scripts?: { prepare?: string }
  }
  if (pkg.scripts?.prepare) {
    info("Installing hooks...")
    const result = await safeExec($`cd ${worktreePath} && bun run prepare 2>&1`)
    if (result.exitCode !== 0) {
      throw new Error(
        `bun run prepare failed (exit ${result.exitCode}): ${result.stdout.trim() || "no diagnostic output"}`,
      )
    }
    success("Hooks installed")
  }
}

export interface WorktreeSetupOptions {
  install?: boolean
  direnv?: boolean
  hooks?: boolean
}

/** Prepare an existing checkout, shared by generic creation and composing callers. */
export async function setupWorktree(worktreePath: string, options: WorktreeSetupOptions = {}): Promise<void> {
  if (!existsSync(worktreePath) || !statSync(worktreePath).isDirectory()) {
    throw new Error(`${worktreePath}: worktree setup requires an existing directory`)
  }
  const { install = true, direnv = true, hooks = true } = options
  try {
    if (install) await installDependencies(worktreePath)
  } catch (cause) {
    throw new Error(
      `${worktreePath}: dependency install failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
  if (direnv) await allowDirenv(worktreePath)
  try {
    if (hooks) await installHooks(worktreePath)
  } catch (cause) {
    throw new Error(
      `${worktreePath}: hooks prepare failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
}

/**
 * Pick the `git worktree add` branch argument. A pool-slot branch (wtN) is an
 * anonymous, disposable pool resource: on (re)create it must ALWAYS land at
 * origin/main — even when a stale LOCAL wtN branch survives a prior cycle. When
 * the slot last ran a `task/<id>` branch, `bun worktree reset wtN` removes that
 * task branch but leaves the old `wtN` ref pinned at an ancient SHA; reusing it
 * via `branchExists` would silently land the slot N-behind origin/main
 * (@km/inbox/19363). `-B` resets-or-creates `wtN` AT origin/main, so the
 * pool-slot rule MUST precede the branch-exists check. Non-slot names keep
 * tracking their stable upstream.
 *
 * `base` is the START POINT for any branch this call CUTS (pool-slot `-B` and
 * brand-new `-b`): the fetched `origin/main` by default, or the operator's
 * explicit `--base <ref>`. A brand-new branch with NO start point would be cut
 * from the invoking repo's HEAD — the stale-LOCAL-main birth defect
 * (worktree-base-origin-main: `hh-adhoc1` born 226 commits behind). Branches
 * that already exist (local or remote-tracking) keep their own tip; `base`
 * does not apply to them.
 */
export function resolveBranchArg(input: {
  isPoolSlot: boolean
  branchExists: boolean
  remoteBranchExists: boolean
  branchName: string
  base: string
}): ["-B", string, string] | ["-b", string, string] | [string] {
  if (input.isPoolSlot) return ["-B", input.branchName, input.base]
  if (input.branchExists) return [input.branchName]
  if (input.remoteBranchExists) return [input.branchName]
  return ["-b", input.branchName, input.base]
}

function isPoolBranch(name: string, branchName: string): boolean {
  return /^wt\d+$/.test(name) && branchName === name
}

function defaultWorktreeBranch(name: string): string {
  return isPoolBranch(name, name) ? name : `feat/${name}`
}

async function worktreeBranchState(gitRoot: string, branchName: string) {
  const hasRef = async (ref: string): Promise<boolean> => {
    const result = await $`git -C ${gitRoot} show-ref --verify --quiet ${ref}`.nothrow().quiet()
    if (result.exitCode === 0) return true
    if (result.exitCode === 1) return false
    throw new Error(`Cannot read ${ref} in ${gitRoot}: ${result.stderr.toString()}`)
  }
  const [branchExists, remoteBranchExists] = await Promise.all([
    hasRef(`refs/heads/${branchName}`),
    hasRef(`refs/remotes/origin/${branchName}`),
  ])
  return { branchExists, remoteBranchExists }
}

function cutsWorktreeBranch(isPoolSlot: boolean, branchExists: boolean, remoteBranchExists: boolean): boolean {
  return isPoolSlot || (!branchExists && !remoteBranchExists)
}

export type StrandedBranchCleanup = Readonly<{ removed: boolean; reason: string }>

/**
 * `git worktree add` creates the branch ref BEFORE it prepares the checkout, so
 * a failure after that point (an unwritable pool path, a bad `--destination`)
 * strands the ref — measured 2026-10-06, both a nonexistent parent and an
 * unwritable directory leave the branch behind.
 *
 * Remove only a ref THIS create made. `existedBefore` carries the whole proof
 * obligation: a ref that did not exist before the command cannot hold anyone's
 * work, so removing it is lossless. The checkout-existing form and the tracking
 * form (`branchExists` / `remoteBranchExists`) are left exactly as they were,
 * and a tracking ref is recoverable from its remote anyway.
 */
export async function clearStrandedBranch(
  gitRoot: string,
  branchName: string,
  existedBefore: boolean,
): Promise<StrandedBranchCleanup> {
  if (existedBefore) {
    return { removed: false, reason: `${branchName} existed before this create; left as it was` }
  }
  const ref = `refs/heads/${branchName}`
  const present = await safeExec($`cd ${gitRoot} && git rev-parse --verify --quiet ${ref}`)
  if (present.exitCode !== 0) {
    return { removed: false, reason: `no ${ref} was created` }
  }
  const removed = await safeExec($`cd ${gitRoot} && git branch -D ${branchName}`)
  return removed.exitCode === 0
    ? { removed: true, reason: `removed the ${ref} this create made` }
    : { removed: false, reason: `could not remove ${ref}: ${removed.stderr.trim() || `exit ${removed.exitCode}`}` }
}

/**
 * Resolve the start point for a branch this create will CUT (pool slot `-B` /
 * brand-new `-b`) — worktree-base-origin-main.
 *
 * Default: `git fetch origin main` FIRST (`--no-recurse-submodules` — only the
 * superproject ref gates base freshness; submodules are fetched on demand by
 * `submodule update --init` later), then base on the freshly-updated
 * `refs/remotes/origin/main`. A failed fetch is FATAL: silently proceeding on
 * the cached remote-tracking ref (or worse, local HEAD) would re-open the
 * born-stale defect this exists to close (`hh-adhoc1` born 226 commits behind;
 * NO SILENT ERRORS). Offline / deliberate re-basing passes `--base <ref>`,
 * which skips the fetch and uses that ref verbatim. Either way the chosen ref
 * must resolve to a commit — fail loud, never fall back to a stale local ref.
 */
async function resolveCreateBase(
  gitRoot: string,
  explicitBase: string | undefined,
  updateRefs = true,
): Promise<string> {
  const preparedBase = explicitBase ?? process.env[PREPARED_BASE_SHA_ENV]
  if (preparedBase === undefined && !updateRefs) {
    // Admission must observe the fresh base without changing refs on refusal.
    const remote = await $`git -C ${gitRoot} ls-remote --exit-code origin refs/heads/main`.nothrow().quiet()
    if (remote.exitCode !== 0) {
      throw new Error(
        `Reset cannot read origin refs/heads/main from ${gitRoot}: ${remote.stderr.toString()}; no worktree was changed`,
      )
    }
    const advertised = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\trefs\/heads\/main\r?\n?$/.exec(remote.stdout.toString())
    const commit = advertised?.[1]
    if (commit === undefined) {
      throw new Error(
        `Reset cannot identify origin refs/heads/main from ${gitRoot}: ${JSON.stringify(remote.stdout.toString())}; no worktree was changed`,
      )
    }
    await ensureCommitObject({ repository: gitRoot, remote: "origin", commit, anchor: false })
    return commit
  }
  if (preparedBase === undefined) {
    info("Fetching origin main (fresh base for the new branch)...")
    const fetched = await safeExec($`cd ${gitRoot} && git fetch --no-recurse-submodules origin main 2>&1`)
    if (fetched.exitCode !== 0) {
      error("`git fetch origin main` failed — refusing to cut a new branch from a possibly-stale ref:")
      console.log((fetched.stdout ?? "").trim())
      console.log(CYAN + "  Offline? Pass an explicit base: bun worktree create <name> --base <ref>" + RESET)
      process.exit(1)
    }
  }
  const base = preparedBase ?? "refs/remotes/origin/main"
  const resolved = await safeExec($`cd ${gitRoot} && git rev-parse --verify --quiet ${base}^{commit} 2>/dev/null`)
  if (resolved.exitCode !== 0 || resolved.stdout.trim() === "") {
    if (!updateRefs) {
      throw new Error(`Base ref does not resolve to a commit: ${base}; no worktree was changed`)
    }
    error(`Base ref does not resolve to a commit: ${base}`)
    console.log(CYAN + "  A new branch is never silently based on local HEAD (worktree-base-origin-main)." + RESET)
    console.log(CYAN + "  Check the remote, or pass an explicit base: bun worktree create <name> --base <ref>" + RESET)
    process.exit(1)
  }
  return updateRefs ? base : resolved.stdout.trim()
}

export async function createWorktree(name: string, branch?: string, options: CreateOptions = {}): Promise<void> {
  assertValidWorktreeName(name)
  const { install = true, direnv = true, hooks = true, allowDirty = false, base: explicitBase, destination } = options

  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(1)
  }

  const repoName = basename(gitRoot)
  const poolRoot = resolvePoolRoot(gitRoot)
  if (destination !== undefined && !isAbsolute(destination)) {
    error(`Worktree destination must be an absolute path: ${JSON.stringify(destination)}`)
    process.exit(1)
  }
  const worktreePath = destination === undefined ? join(poolRoot, slotDirName(repoName, name)) : resolve(destination)
  // Slot-pattern names (wt0, wt1, ..., wt9) get a plain branch matching the
  // slot id — agents lease `@agent/N` and expect branch `wtN`. Other names
  // get the `feat/` prefix as a courtesy.
  const branchName = branch ?? defaultWorktreeBranch(name)

  // Check if the slot already exists — in ANY pool location. Creating a
  // contained slot while its legacy sibling twin is still live would split the
  // slot's identity across two checkouts (two `wt3` dirs, one branch).
  for (const candidate of new Set([worktreePath, ...slotPathCandidates(gitRoot, name, poolRoot)])) {
    if (existsSync(candidate)) {
      error(`Directory already exists: ${candidate}`)
      if (candidate !== worktreePath) {
        console.log(
          DIM +
            `  (legacy location — the configured pool is ${poolRoot}; migrate with: ` +
            `bun worktree remove ${name} && bun worktree create ${name})` +
            RESET,
        )
      }
      process.exit(1)
    }
  }

  // A contained pool (inside the repo working tree) MUST be git-ignored:
  // otherwise every slot pollutes `git status` and the next create refuses on
  // "uncommitted changes". Fail loud with the exact fix — never create a slot
  // that dirties the repo. The pool dir itself is created up front so
  // check-ignore evaluates the real path.
  if (worktreePath.startsWith(gitRoot + "/")) {
    const ignoreTarget = destination === undefined ? poolRoot : worktreePath
    mkdirSync(destination === undefined ? poolRoot : dirname(worktreePath), { recursive: true })
    const ignoreProbe = destination === undefined ? ignoreTarget : `${ignoreTarget}/`
    const ignored = await safeExec($`cd ${gitRoot} && git check-ignore -q ${ignoreProbe}`)
    if (ignored.exitCode !== 0) {
      error(
        `Contained worktree destination ${ignoreTarget} is not git-ignored (git check-ignore exit ${ignored.exitCode}).`,
      )
      console.log(
        CYAN + `  Add "${relative(gitRoot, ignoreTarget)}/" to ${join(gitRoot, ".gitignore")} and retry.` + RESET,
      )
      process.exit(1)
    }
  }

  const excludedSubmodules = [...new Set(options.excludedSubmodules ?? [])]

  // Get submodules list (used in multiple checks)
  const inventory = superStatus({ repo: gitRoot, excludedSubmodules })
  if (inventory.submoduleProblems.length > 0 || inventory.uninitializedSubmodules.length > 0) {
    throw new Error(
      `Create cannot classify included reference repositories in ${gitRoot}: ${inventory.uninitializedSubmodules.join(", ")} ${inventory.submoduleProblems.map((entry) => entry.reason).join("; ")}; initialize and resolve the named included components before retrying`,
    )
  }
  const submodules = inventory.consultedRepositories.filter((entry) => entry.path !== ".").map((entry) => entry.path)

  // Check for uncommitted changes in main repo and submodules
  if (!allowDirty) {
    await checkUncommittedChanges(gitRoot, submodules, excludedSubmodules)
  }

  // Check for unpushed submodule commits
  await checkUnpushedSubmodules(gitRoot, inventory.consultedRepositories)

  // Warn about existing worktrees
  const existingWorktrees = await getWorktrees(gitRoot)
  const otherWorktrees = existingWorktrees.filter((wt) => wt.path !== gitRoot)
  if (otherWorktrees.length > 0) {
    console.log("")
    warn(`${otherWorktrees.length} existing worktree(s):`)
    for (const wt of otherWorktrees) {
      const wtName = basename(wt.path)
      const behindResult = await safeExec($`cd ${wt.path} && git rev-list HEAD..main --count 2>/dev/null`)
      const behind = parseInt(behindResult.stdout.trim(), 10) || 0
      const behindStr = behind > 0 ? YELLOW + `(${behind} behind main)` + RESET : GREEN + "(up to date)" + RESET
      console.log(`  ${wtName.padEnd(22)} ${DIM}${wt.branch.padEnd(22)}${RESET} ${behindStr}`)
    }
    console.log("")
    console.log(DIM + `  Consider cleaning up stale worktrees with: bun worktree remove <name>` + RESET)
    console.log("")
  }

  // Check if branch exists
  const { branchExists, remoteBranchExists } = await worktreeBranchState(gitRoot, branchName)

  // Slot-pattern names (wtN, where the branch is also `wtN`) are anonymous
  // pool resources, not stable shared branches. A `bun worktree reset` cycle
  // removes the local branch + recreates the slot — if origin/wtN happens to
  // carry stale ahead commits from a prior agent's push, the recreate must
  // start fresh at origin/main, not inherit that state. Without this gate the
  // reset silently lands at the pre-reset SHA (`@km/all/bun-worktree-reset-
  // silent-no-op`). Non-slot names keep the original behavior — they ARE
  // tracking a stable upstream.
  const isPoolSlot = isPoolBranch(name, branchName)

  // Base-ref freshness (worktree-base-origin-main): any branch this create
  // CUTS is based on a freshly-fetched origin/main (or the explicit --base
  // escape hatch) — never on local HEAD / a stale cached ref. Resolved BEFORE
  // refuseAheadBranchReset below so its selected-base check
  // also sees the fresh tip.
  const cutsNewBranch = cutsWorktreeBranch(isPoolSlot, branchExists, remoteBranchExists)
  if (explicitBase !== undefined && !cutsNewBranch) {
    error(
      `--base ${explicitBase} conflicts with existing branch ${branchName} — checking out an existing branch keeps that branch's tip.`,
    )
    console.log(CYAN + "  Drop --base to track the existing branch, or pick a new branch name." + RESET)
    process.exit(1)
  }
  const base = cutsNewBranch ? await resolveCreateBase(gitRoot, explicitBase) : "refs/remotes/origin/main"

  const branchArg = resolveBranchArg({
    isPoolSlot,
    branchExists,
    remoteBranchExists,
    branchName,
    base,
  })
  if (isPoolSlot) {
    // -B resets-or-creates the slot branch at the fresh base, even over a stale
    // local wtN ref left by a prior task/<id> cycle (@km/inbox/19363).
    info(`Creating slot branch ${branchName} at ${base} (reset-or-create)`)
  } else if (branchExists) {
    info(`Using existing branch: ${branchName}`)
  } else if (remoteBranchExists) {
    info(`Tracking remote branch: origin/${branchName}`)
  } else {
    info(`Creating new branch: ${branchName} at ${base}`)
  }

  // A missing checkout does not make the slot ref disposable. Refuse before
  // -B when the chosen base omits its commits; preservation is an explicit cure.
  if (isPoolSlot && branchExists) {
    await refuseAheadBranchReset(gitRoot, branchName, base)
  }

  // Create worktree
  // Note: git worktree add has no --recurse-submodules flag (as of git 2.53);
  // we init submodules explicitly below. Each init creates an isolated clone
  // under .git/worktrees/<name>/modules/<submodule>/ so worktrees can't
  // collide in each other's vendor/ trees.
  info(`Creating worktree at ${worktreePath}...`)
  const mechanics = poolWorktreeMechanics(gitRoot, worktreeAddEnvironment())
  const add: WorktreeAdd =
    branchArg.length === 3
      ? branchArg[0] === "-B"
        ? { kind: "reset-branch", path: worktreePath, branch: branchArg[1], ref: branchArg[2] }
        : { kind: "new-branch", path: worktreePath, branch: branchArg[1], ref: branchArg[2] }
      : { kind: "branch", path: worktreePath, branch: branchArg[0] }
  try {
    await mechanics.add(add)
  } catch (cause) {
    const cleanup = await clearStrandedBranch(gitRoot, branchName, branchExists)
    error("Failed to create worktree")
    console.log(cause instanceof Error ? cause.message : String(cause))
    // The stranded ref is the invisible half of this failure; never leave it unnamed.
    console.log(DIM + `  branch ${branchName}: ${cleanup.reason}` + RESET)
    if (!cleanup.removed && !branchExists) {
      warn(`  ${branchName} may be stranded; remove it with \`git branch -D ${branchName}\``)
    }
    process.exit(1)
  }
  success("Worktree created")

  // Initialize submodules (per-worktree isolated checkouts). Borrow objects from
  // the matching main-worktree checkout BEFORE clone; the slot keeps its own
  // refs/config/worktree while avoiding a private history download.
  if (submodules.length > 0 || (excludedSubmodules?.length ?? 0) > 0) {
    info(`Initializing ${submodules.length} submodule(s) (isolated refs, local shared objects)...`)
    const subResult = await materializeSubmodulesFromLocalWorktreeParallel({
      worktree: worktreePath,
      referenceWorktree: gitRoot,
      excludedSubmodules,
    })
    if (subResult.exitCode !== 0) {
      error("Failed to initialize submodules:")
      console.log(subResult.stderr || subResult.stdout)
      // Clean up
      await mechanics.remove(worktreePath, {
        operation: `failed setup cleanup ${worktreePath}`,
        excludedSubmodules,
      })
      process.exit(1)
    }
    for (const entry of subResult.notCompared) info(`${entry.path}: skipped by declaration; ${entry.message}`)
    // Verify isolation — each submodule's .git should point at per-worktree modules dir
    const modulesDir = await getWorktreeModulesDir(gitRoot, basename(worktreePath))
    if (modulesDir && existsSync(modulesDir)) {
      success(`Submodules initialized (isolated; ${subResult.borrowed} local store(s) borrowed)`)
      console.log(DIM + `    ${modulesDir}` + RESET)
    } else {
      success("Submodules initialized")
    }
  }

  await setupWorktree(worktreePath, { install, direnv, hooks })

  console.log("")
  success(`Worktree ready: ${worktreePath}`)
  console.log("")
  console.log("Next steps:")
  console.log(CYAN + `  cd ${worktreePath}` + RESET)
  console.log("")
  console.log("To remove later:")
  console.log(CYAN + `  bun worktree remove ${name}` + RESET)
}

// ============================================================================
// Preserve-first — no destructive worktree op discards uncommitted/ahead work
// ============================================================================
//
// The plateau L5 invariant: before ANY destructive slot step (force-remove,
// `-B <slot> origin/main` branch reset, checkout-over), a slot's uncommitted
// working-tree changes (INCLUDING dirt inside a submodule) and its
// ahead-of-origin/main commits are snapshotted to a durable
// `wip/<slot>-preserve-<UTCstamp>` ref, printed loudly, and appended to a
// durable `.git` log line. The snapshot is built from a TEMPORARY index — never
// `git stash`, so the caller's real index/worktree are untouched. Submodule dirt
// is transferred into the MAIN submodule store so it survives the per-worktree
// isolated-store teardown that `removeWorktree` performs — the 21102 loss class,
// where the uncommitted work lived only inside `vendor/silvery`.
//
// There is NO flag that discards. `--force` / `--allow-dirty` mean "don't BLOCK
// on dirt — preserve automatically and continue", never "throw the work away".

export interface PreservedSubmodule {
  path: string
  ref: string
  sha: string
  /** The staged-index snapshot commit, the preserve commit's second parent, when the index differed from the working tree and HEAD (29101). */
  index?: string
}

/** A consulted repository with no primary store under the git root that had nothing to preserve (29392). */
export interface SkippedRepository {
  path: string
  head: string
  reason: string
}

/** A detached submodule whose commit already survives on a named ref in a store that outlives the environment. */
export interface DetachedObservation {
  path: string
  head: string
  /** The surviving ref that contains `head`, read in the primary store. */
  reachableFrom: string
}

export interface PreserveResult {
  preserved: boolean
  ref?: string
  sha?: string
  reason?: "dirty" | "ahead" | "dirty+ahead"
  /** The root's staged-index snapshot commit, `sha`'s second parent, when the index differed from the working tree and HEAD (29101). */
  index?: string
  submodules: PreservedSubmodule[]
  notCompared?: RemovalInspection["notCompared"]
  /** Repositories skipped because shared main has no primary store for them and they were clean on their recorded pin (29392). */
  skipped?: SkippedRepository[]
  /** Detached submodules that needed no publication because a surviving named ref reaches their commit. */
  detached?: DetachedObservation[]
  /**
   * `validateOnly` passed every check a real preserve runs before its first ref write (33552). Nothing was written;
   * a later real preserve can still fail if state changes in between, so this is a check, never a promise.
   */
  checked?: boolean
}

/** UTC stamp safe as a ref component: `YYYYMMDDTHHMMSSZ`. */
export function preserveStamp(now: Date = new Date()): string {
  return now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
}

// Deterministic identity for preserve/rescue commits — so `commit-tree` never
// fails on a machine without a configured git user (fresh clone / CI).
const PRESERVE_IDENT = ["-c", "user.name=worktree-preserve", "-c", "user.email=preserve@localhost"]

/**
 * The preserve log's home: `.cache/worktree-preserve.log` in the main worktree of gitRoot's repository (the dev
 * root, /hh/dev/.cache for shared main), never the git common dir — shared main's .git is read-only to seats
 * (#44468, 43896 option A). A bare repository has no worktree to hold it and is refused by name.
 */
async function preserveLogPath(gitRoot: string): Promise<string> {
  const r = await safeExec($`git -C ${gitRoot} worktree list --porcelain`)
  const first = r.stdout.split("\n\n")[0] ?? ""
  const main = /^worktree (.+)$/m.exec(first)?.[1]
  if (r.exitCode !== 0 || main === undefined || /^bare$/m.test(first)) {
    throw new Error(
      `no main worktree for ${gitRoot} to hold .cache/worktree-preserve.log (git worktree list: exit ${r.exitCode}${r.stderr.trim() ? `, ${r.stderr.trim()}` : ""})`,
    )
  }
  return join(main, ".cache", "worktree-preserve.log")
}

async function appendPreserveLog(gitRoot: string, line: string): Promise<void> {
  try {
    const log = await preserveLogPath(gitRoot)
    const dir = dirname(log)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
      // A .cache this log creates ignores itself, so it never dirties a repository that does not ignore .cache.
      writeFileSync(join(dir, ".gitignore"), "*\n")
    }
    appendFileSync(log, line + "\n")
  } catch (e) {
    // Loud, not silent (§ Fail Loud): the ref + commit ARE the durable record;
    // this log is only a convenience index. Surface a broken log, never swallow.
    warn(`preserve: could not append durable log line: ${(e as Error).message}`)
  }
}

/** What one repository's preserve snapshot produced (29101). */
interface DirtySnapshot {
  /** The preserve commit: HEAD plus the working-tree snapshot; `index`, when present, is its second parent. */
  sha: string
  /** The staged-index snapshot commit, parented at HEAD, when the index differed from both the working tree and HEAD. */
  index?: string
  /** Paths the real index held unmerged: the snapshot took each one's stage-2 entry; the other stages are not durable. */
  unmerged: UnmergedPath[]
}

interface UnmergedPath {
  path: string
  stage1?: string
  stage3?: string
}

/**
 * The tree of a copy of the real index. `git write-tree` refuses an unmerged index, so each conflicted path is first
 * resolved to its stage-2 entry in the COPY (never the real index) and the other stages' blob ids are reported for
 * the log; a preserve never refuses (29101, @cto 589e7c55).
 */
async function stagedIndexTree(repoPath: string, env: NodeJS.ProcessEnv, unmerged: UnmergedPath[]): Promise<string> {
  const first = await safeExec($`cd ${repoPath} && git write-tree 2>&1`.env(env))
  if (first.exitCode === 0 && first.stdout.trim()) return first.stdout.trim()
  const listing = await safeExec($`cd ${repoPath} && git ls-files --unmerged -z`.env(env))
  if (listing.exitCode !== 0 || listing.stdout === "") {
    throw new Error(`preserve: write-tree of the staged index failed in ${repoPath}: ${first.stdout}`)
  }
  const entries = new Map<string, { modes: Record<string, string>; blobs: Record<string, string> }>()
  for (const entry of listing.stdout.split("\0")) {
    if (!entry) continue
    // `<mode> <blob> <stage>\t<path>`: only the first tab separates the metadata, a path may hold more (@dev/4 46e28275).
    const tab = entry.indexOf("\t")
    if (tab === -1) throw new Error(`preserve: cannot read unmerged entry in ${repoPath}: ${entry}`)
    const info = entry.slice(0, tab)
    const path = entry.slice(tab + 1)
    const [mode = "", blob = "", stage = ""] = info.split(" ")
    const known = entries.get(path) ?? { modes: {}, blobs: {} }
    known.modes[stage] = mode
    known.blobs[stage] = blob
    entries.set(path, known)
  }
  for (const [path, { modes, blobs }] of entries) {
    const ours = blobs["2"]
    const cacheinfo = ours === undefined ? "" : `${modes["2"]},${ours},${path}`
    const resolve =
      ours === undefined
        ? await safeExec($`cd ${repoPath} && git update-index --force-remove -- ${path} 2>&1`.env(env))
        : await safeExec($`cd ${repoPath} && git update-index --cacheinfo ${cacheinfo} 2>&1`.env(env))
    if (resolve.exitCode !== 0) {
      throw new Error(`preserve: cannot resolve unmerged ${path} in ${repoPath}: ${resolve.stdout}`)
    }
    const stage1 = blobs["1"]
    const stage3 = blobs["3"]
    unmerged.push({ path, ...(stage1 === undefined ? {} : { stage1 }), ...(stage3 === undefined ? {} : { stage3 }) })
  }
  const second = await safeExec($`cd ${repoPath} && git write-tree 2>&1`.env(env))
  const tree = second.stdout.trim()
  if (second.exitCode !== 0 || !tree) {
    throw new Error(`preserve: write-tree of the resolved staged index failed in ${repoPath}: ${second.stdout}`)
  }
  return tree
}

/**
 * Snapshot a repo's current index+worktree (all tracked-modified + untracked +
 * deletions) into a commit parented at HEAD, WITHOUT touching the repo's real
 * index. Uses a throwaway index seeded from HEAD. Never uses `git stash`.
 * `gitlinkOverrides` repoints named submodule gitlinks — the superproject
 * snapshot uses it to reference each dirty submodule's own preserve commit.
 * A path staged differently from its working tree keeps its staged version
 * too (29101): the real index, copied before anything is staged, is written as
 * its own tree, and when that tree differs from both the working-tree snapshot
 * and HEAD's tree it is committed at HEAD and becomes the preserve commit's
 * SECOND parent, so `git show <ref>^2:<path>` reads the staged version and one
 * durable ref reaches both blobs. Returns the commit SHAs (written to the
 * shared object store).
 */
async function snapshotDirtyRepo(
  repoPath: string,
  message: string,
  gitlinkOverrides?: Map<string, string>,
  excludedSubmodules: readonly string[] = [],
  published?: { store: string; sha: string },
): Promise<DirtySnapshot> {
  const tmpDir = mkdtempSync(join(tmpdir(), "wt-preserve-idx-"))
  const idxEnv = { ...process.env, GIT_INDEX_FILE: join(tmpDir, "index") }
  const stagedEnv = { ...process.env, GIT_INDEX_FILE: join(tmpDir, "staged-index") }
  try {
    // The real index is where Git says it is: a linked worktree keeps it in its own gitdir, never under .git/index.
    const realIndex = (await $`git -C ${repoPath} rev-parse --path-format=absolute --git-path index`.text()).trim()
    if (!isAbsolute(realIndex)) throw new Error(`preserve: index path is not absolute in ${repoPath}: ${realIndex}`)
    const unmerged: UnmergedPath[] = []
    let indexTree: string | undefined
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, stagedEnv.GIT_INDEX_FILE)
      indexTree = await stagedIndexTree(repoPath, stagedEnv, unmerged)
    }
    if (excludedSubmodules.length > 0) {
      // The real parent index carries staged gitlink metadata; copying it never opens a child store.
      copyFileSync(realIndex, idxEnv.GIT_INDEX_FILE)
    } else {
      const seed = await safeExec($`cd ${repoPath} && git read-tree HEAD 2>&1`.env(idxEnv))
      if (seed.exitCode !== 0) throw new Error(`preserve: read-tree HEAD failed in ${repoPath}: ${seed.stdout}`)
    }
    const paths = [".", ...excludedSubmodules.map((path) => `:(exclude,literal)${path}`)]
    const add = await safeExec($`cd ${repoPath} && git add -A -- ${paths} 2>&1`.env(idxEnv))
    if (add.exitCode !== 0) throw new Error(`preserve: add -A failed in ${repoPath}: ${add.stdout}`)
    if (gitlinkOverrides) {
      for (const [sub, subSha] of gitlinkOverrides) {
        const cacheinfo = `160000,${subSha},${sub}`
        const upd = await safeExec($`cd ${repoPath} && git update-index --cacheinfo ${cacheinfo} 2>&1`.env(idxEnv))
        if (upd.exitCode !== 0) throw new Error(`preserve: gitlink override for ${sub} failed: ${upd.stdout}`)
      }
    }
    const treeRes = await safeExec($`cd ${repoPath} && git write-tree`.env(idxEnv))
    const tree = treeRes.stdout.trim()
    if (treeRes.exitCode !== 0 || !tree) throw new Error(`preserve: write-tree failed in ${repoPath}`)
    const headRes = await safeExec($`cd ${repoPath} && git rev-parse HEAD`)
    const head = headRes.stdout.trim()
    const headTreeRes = await safeExec($`cd ${repoPath} && git rev-parse ${"HEAD^{tree}"}`)
    const headTree = headTreeRes.stdout.trim()
    if (headTreeRes.exitCode !== 0 || !headTree) throw new Error(`preserve: cannot read HEAD's tree in ${repoPath}`)
    // The staged index gets its own commit only when it differs from both the working tree and HEAD; an ordinary
    // preserve stays the single-parent commit it always was.
    const separateIndex = indexTree !== undefined && indexTree !== tree && indexTree !== headTree
    if (published !== undefined) {
      const [publishedTree, parents, subject] = (
        await preserveGit(published.store, ["show", "-s", "--format=%T%n%P%n%s", published.sha])
      ).split("\n")
      const [firstParent, index, ...extraParents] = (parents ?? "").split(" ")
      if (published.sha === head) {
        // Updating the attached branch leaves the index alone. A second close
        // can still see the original staged tree after the local update.
        if (
          publishedTree === tree &&
          subject?.startsWith("preserve ") &&
          firstParent &&
          extraParents.length === 0 &&
          unmerged.length === 0
        ) {
          const originalTree = await preserveGit(published.store, ["rev-parse", `${firstParent}^{tree}`])
          if (indexTree === tree || (index === undefined && indexTree === originalTree)) {
            return { sha: head, unmerged }
          }
          if (
            index !== undefined &&
            (await preserveGit(published.store, ["show", "-s", "--format=%T %P", index])) ===
              `${indexTree} ${firstParent}`
          ) {
            return { sha: head, index, unmerged }
          }
        }
        // Teardown or an intervening edit changed the bytes. The published
        // commit is HEAD, so a new snapshot can safely extend it.
      } else {
        const indexMatches = separateIndex
          ? index !== undefined &&
            (await preserveGit(published.store, ["show", "-s", "--format=%T %P", index])) === `${indexTree} ${head}`
          : index === undefined
        if (publishedTree !== tree || firstParent !== head || extraParents.length !== 0 || !indexMatches) {
          throw new Error(
            `preserve: published snapshot ${published.sha} does not match the current worktree and index in ${repoPath}`,
          )
        }
        return { sha: published.sha, ...(index === undefined ? {} : { index }), unmerged }
      }
    }
    let index: string | undefined
    if (separateIndex) {
      const indexMessage = `${message} [staged index]`
      const indexRes = await safeExec(
        $`cd ${repoPath} && git ${PRESERVE_IDENT} commit-tree ${indexTree} -p ${head} -m ${indexMessage}`,
      )
      index = indexRes.stdout.trim()
      if (indexRes.exitCode !== 0 || !index) {
        throw new Error(`preserve: commit-tree of the staged index failed in ${repoPath}`)
      }
    }
    const parents = index === undefined ? ["-p", head] : ["-p", head, "-p", index]
    const commitMessage =
      index === undefined
        ? message
        : `${message}\n\nSecond parent ${index} is the index as it was staged: git show <ref>^2:<path> reads a version staged differently from the working tree (29101).`
    const commitRes = await safeExec(
      $`cd ${repoPath} && git ${PRESERVE_IDENT} commit-tree ${tree} ${parents} -m ${commitMessage}`,
    )
    const sha = commitRes.stdout.trim()
    if (commitRes.exitCode !== 0 || !sha) throw new Error(`preserve: commit-tree failed in ${repoPath}`)
    return { sha, ...(index === undefined ? {} : { index }), unmerged }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export interface PreserveOptions {
  /** Declared root-relative component exclusions, judged by the mechanics owner before preservation. */
  excludedSubmodules?: readonly string[]
  /** Snapshot label within its canonical archive ref; the full snapshot OID distinguishes different saves. */
  label?: string
  /** Override the UTC stamp (tests). */
  stamp?: string
  /**
   * Preserve ROOT ahead-of-origin/main commits when otherwise clean.
   * removeWorktree passes `deleteBranch`: the surviving root branch holds that
   * root history. Child HEADs lacking surviving primary-store reachability are
   * preserved regardless of this option, as is dirty state (parented at HEAD).
   */
  includeAhead?: boolean
  /**
   * #42593: the caller deletes the root branch after this preserve (remove --delete-branch, reset). Root work then has
   * no branch to stay on, so a no-destination preserve refuses. The preserve verb deletes nothing and leaves it unset.
   */
  deletesBranch?: boolean
  /**
   * Suppress the loud recovery-ref print. The CLI `preserve` verb sets this so
   * it can emit its own receipt (JSON on `--json`) on stdout with no human block
   * ahead of it. remove and reset leave it unset and keep the print.
   */
  quiet?: boolean
  /**
   * Run the same inventory, destination selection and whole-batch validation, then return before the first write:
   * no snapshot commit, ref, push or log line (33552). It may fetch commit objects a check needs into an object
   * store, as the real run does first; those carry no ref. Result: `checked: true` with the reason, or the same
   * error the real run would throw at that point.
   */
  validateOnly?: boolean
  /** Select already-authorized real branches for every store that needs custody. Called once, before ref writes. */
  selectDestinations?: (
    repositories: readonly PreserveRepository[],
  ) => Promise<ReadonlyMap<string, PreserveDestination>>
}

export interface PreserveRepository {
  path: string
  root: string
  primary: string
  head: string
  needsPreserve: boolean
}

/** Where one store's state is kept. A branch destination is the environment's own issue branch; a detached
 * destination keeps a detached submodule's snapshot on a real branch and never pairs branch-only fields with it. */
export type PreserveDestination =
  | {
      kind: "branch"
      /** The attached issue branch in this repository, as a full refs/heads name. */
      ref: string
      /** The caller's authorized owning push destination. */
      remote: string
      /** Captured primary-store branch tip; null means observed absent. */
      expectedLocal: string | null
      /** Captured remote branch tip; null means observed absent. */
      expectedRemote: string | null
    }
  | {
      kind: "detached"
      /** The detached HEAD the snapshot is parented at. */
      head: string
      /** The caller's authorized owning push destination. */
      remote: string
      /** A real branch holding the snapshot; absent when the detached commit already survives. */
      branch?: string
      /** Captured remote branch tip; null means observed absent. */
      expectedRemote: string | null
    }

const PRESERVE_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

async function preserveOptionalRef(repo: string, ref: string): Promise<string | null> {
  const result = await safeExec($`git -C ${repo} rev-parse --verify --quiet ${ref + "^{commit}"}`)
  if (result.exitCode === 0 && PRESERVE_OID.test(result.stdout.trim())) return result.stdout.trim()
  if (result.exitCode === 1 && result.stdout === "" && result.stderr === "") return null
  throw new Error(`preserve: cannot read ${ref} in ${repo}: ${gitCommandError(result)}`)
}

/** The branch origin's HEAD tracks in `repo` (defaulting to refs/remotes/origin/main when origin/HEAD is unset). */
async function survivingDefaultBranch(repo: string): Promise<string> {
  const symbolic = await safeExec($`git -C ${repo} symbolic-ref -q refs/remotes/origin/HEAD`)
  if (symbolic.exitCode > 1) {
    throw new Error(`preserve: cannot read refs/remotes/origin/HEAD in ${repo}: ${gitCommandError(symbolic)}`)
  }
  const defaultBranch = symbolic.exitCode === 0 ? symbolic.stdout.trim() : "refs/remotes/origin/main"
  if (!defaultBranch.startsWith("refs/remotes/origin/")) {
    throw new Error(`preserve: refs/remotes/origin/HEAD in ${repo} names ${defaultBranch}, not an origin branch`)
  }
  return defaultBranch
}

/** Named refs in a store that outlive the environment: the branch origin's HEAD tracks (both origin's tracking ref
 * and gitomic's fetched remote-head copy of that same default branch, #44942) and git-super's pins. An origin task
 * branch is not one: yrd can delete it unmerged, a later prune takes the commit with it, and a detached submodule's
 * bytes would go too (@cto post-merge LOW on #44384). */
async function survivingRefRoots(repo: string): Promise<string[]> {
  const defaultBranch = await survivingDefaultBranch(repo)
  const branchName = defaultBranch.slice("refs/remotes/origin/".length)
  return ["refs/git-super/pins", defaultBranch, `refs/gitomic/fetched/*/heads/${branchName}`]
}

/** The surviving named ref containing `commit`, or null. Object presence alone is not enough: an unreachable
 * object goes at the next gc, so a detached commit is only "present" when a named ref in the primary store reaches it. */
async function survivingRefContaining(repo: string, commit: string): Promise<string | null> {
  const refs = await preserveGit(repo, [
    "for-each-ref",
    `--contains=${commit}`,
    "--format=%(refname)",
    ...(await survivingRefRoots(repo)),
  ])
  return (
    refs
      .split("\n")
      .map((ref) => ref.trim())
      .find((ref) => ref !== "") ?? null
  )
}

/**
 * #44942: shared-main updaters advance a superproject checkout to origin/main and check out each submodule's gitlink
 * commit detached without always advancing the submodule's refs/remotes/origin/main or writing refs/git-super/pins.
 * A detached submodule commit is surviving when it is BOTH an ancestor of the gitlink recorded by the primary parent's
 * surviving default branch (so it is landed, never an ephemeral task branch) AND an ancestor of the primary submodule's
 * HEAD (so the primary store's HEAD GC-roots it).
 */
async function survivingParentGitlink(
  primary: string,
  head: string,
  primaryHead: string,
  parentPrimary: string,
  parentTree: { commit: string; label: string },
  relPath: string,
): Promise<{ recordedPin: string | null; reachable: string | null }> {
  const spec = `${parentTree.commit}:${relPath}`
  const pinResult = await safeExec($`git -C ${parentPrimary} rev-parse --verify --quiet ${spec}`)
  if (pinResult.exitCode === 1 && pinResult.stdout === "" && pinResult.stderr === "") {
    return { recordedPin: null, reachable: null }
  }
  if (pinResult.exitCode !== 0) {
    throw new Error(`preserve: cannot read gitlink ${spec} in ${parentPrimary}: ${gitCommandError(pinResult)}`)
  }
  const recordedPin = pinResult.stdout.trim()
  if (!PRESERVE_OID.test(recordedPin)) return { recordedPin: null, reachable: null }
  if ((await preserveOptionalRef(primary, recordedPin)) === null) {
    return { recordedPin: null, reachable: null }
  }
  const inPin = await safeExec($`git -C ${primary} merge-base --is-ancestor ${head} ${recordedPin}`)
  if (inPin.exitCode !== 0 && inPin.exitCode !== 1) {
    throw new Error(
      `preserve: cannot prove ${head} ancestry to ${recordedPin} in ${primary}: ${gitCommandError(inPin)}`,
    )
  }
  if (inPin.exitCode === 1) return { recordedPin, reachable: null }
  const inPrimaryHead = await safeExec($`git -C ${primary} merge-base --is-ancestor ${head} ${primaryHead}`)
  if (inPrimaryHead.exitCode !== 0 && inPrimaryHead.exitCode !== 1) {
    throw new Error(
      `preserve: cannot prove ${head} ancestry to primary HEAD ${primaryHead} in ${primary}: ${gitCommandError(inPrimaryHead)}`,
    )
  }
  return {
    recordedPin,
    reachable: inPrimaryHead.exitCode === 0 ? `${parentTree.label}:${relPath} (primary HEAD)` : null,
  }
}

/**
 * Read one branch at the owning remote. hh #43474: the read takes the hosted policy Yrd's launcher sets
 * (GIT_SUPER_AUTH_POLICY), as every git-super child does, so under `yrd env close --preserve` the seat's refused
 * GitHub rewrite does not apply. With no policy set the environment is unchanged, and a direct seat run still refuses.
 */
export async function preserveRemoteRef(repo: string, remote: string, ref: string): Promise<string | null> {
  const result = await safeExec(
    $`git -C ${repo} ls-remote --exit-code ${remote} ${ref}`.env(gitAuthenticationEnvironment(process.env)),
  )
  if (result.exitCode === 2 && result.stdout === "" && result.stderr === "") return null
  if (result.exitCode !== 0) {
    throw new Error(`preserve: cannot read ${ref} at ${remote} from ${repo}: ${gitCommandError(result)}`)
  }
  const lines = result.stdout.trim().split("\n")
  const match = lines.length === 1 ? lines[0]?.split("\t") : undefined
  const oid = match?.[0]
  if (match?.[1] !== ref || oid === undefined || !PRESERVE_OID.test(oid)) {
    throw new Error(`preserve: invalid remote readback for ${ref} at ${remote} from ${repo}`)
  }
  return oid
}

async function preserveCommonStore(repo: string): Promise<string> {
  const path = await preserveGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  return realpathSync(path)
}

async function requirePreserveAncestor(
  repo: string,
  old: string,
  saved: string,
  scope: string,
  ref: string,
): Promise<void> {
  const result = await safeExec($`git -C ${repo} merge-base --is-ancestor ${old} ${saved}`)
  if (result.exitCode === 1) {
    throw new Error(`preserve: ${scope} destination ${ref}@${old} is not an ancestor of ${saved} in ${repo}`)
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `preserve: cannot prove ${scope} destination ${ref}@${old} ancestry to ${saved} in ${repo}: ${gitCommandError(result)}`,
    )
  }
}

/**
 * #42593 (@cto ec4d8055): the one branch a no-destination preserve keeps work on — the tree's own attached issue
 * branch, the same name in every store that needs custody. Refuses by name, before any write, when the tree is
 * detached or on its default branch, or when a store already holds that name at a tip the work does not extend
 * (never forced, never a suffixed name).
 */
async function localCustodyBranch(
  worktreePath: string,
  repositories: ReadonlyArray<{ path: string; root: string; primary: string; head: string }>,
  required: ReadonlySet<string>,
): Promise<string> {
  const held = [...required].join(", ")
  const attached = await safeExec($`git -C ${worktreePath} symbolic-ref -q HEAD`)
  if (attached.exitCode > 1) {
    throw new Error(`preserve: cannot read the attached branch of ${worktreePath}: ${gitCommandError(attached)}`)
  }
  const ref = attached.exitCode === 0 ? attached.stdout.trim() : ""
  const defaultRef = await safeExec($`git -C ${worktreePath} symbolic-ref -q refs/remotes/origin/HEAD`)
  const defaultBranch =
    defaultRef.exitCode === 0 ? defaultRef.stdout.trim().replace(/^refs\/remotes\/origin\//u, "") : "main"
  const branch = ref.replace(/^refs\/heads\//u, "")
  if (!ref.startsWith("refs/heads/") || branch === "main" || branch === defaultBranch) {
    throw new Error(
      `preserve: ${worktreePath} is ${ref === "" ? "detached" : `on ${branch}`} and holds unsaved work in ${held}; ` +
        "no refs written (preserve keeps work only on the tree's issue branch, never a refs/archive copy). Attach it to " +
        "its issue branch (yrd env bind <path> --issue <ref>) and retry, land it with yrd submit, or retire it with " +
        "remove --drop-decided <issue> once its issue records the attested finding",
    )
  }
  for (const repo of repositories) {
    if (repo.path === "." || !required.has(repo.path)) continue
    const existing = await preserveOptionalRef(repo.primary, ref)
    if (existing === null || existing === repo.head) continue
    if ((await preserveCommonStore(repo.primary)) !== (await preserveCommonStore(repo.root))) {
      await ensureCommitObject({ repository: repo.primary, remote: repo.root, commit: repo.head, anchor: false })
    }
    try {
      await requirePreserveAncestor(repo.primary, existing, repo.head, "issue branch", ref)
    } catch (cause) {
      throw new Error(
        `${cause instanceof Error ? cause.message : String(cause)}; ${repo.path} already has ${branch} at ${existing}, ` +
          `which ${repo.head} does not extend; no refs written. Reconcile that branch, or land the work with yrd submit`,
        { cause },
      )
    }
  }
  return ref
}

/** Every override already equals the gitlink HEAD records: a snapshot would only repeat HEAD. */
async function gitlinksRecorded(repo: string, gitlinks: ReadonlyMap<string, string>): Promise<boolean> {
  for (const [path, sha] of gitlinks) {
    const recorded = await safeExec($`git -C ${repo} rev-parse --verify --quiet ${`HEAD:${path}`}`)
    if (recorded.exitCode !== 0 || recorded.stdout.trim() !== sha) return false
  }
  return true
}

/** Preservation reads and writes must never turn a failed Git command into empty state. */
/** The remote copies a slot's child may lean on: what somebody else publishes (#42702). */
const REMOTE_COPIES = ["--remotes", "--glob=refs/gitomic/fetched/*"] as const
const YRD_PREVIEWS = "refs/yrd/preview/"

/**
 * hh #43334: when every commit no remote reaches sits only under Yrd's own merge previews (refs/yrd/preview/**), sort
 * those previews. A preview commit whose tree and parents equal a commit a remote copy reaches is that merge, rebuilt
 * with another timestamp: nothing in it is unique. Any other preview commit is a result nobody else holds. Returns
 * undefined when some unreached commit is outside the previews (the caller's plain refusal stands); otherwise each
 * preview ref named, `landed` as `<ref> (<preview> = <merge>)`, `unique` as `<ref> (<commit>)`.
 *
 * hh #39109 (@cto dd7ceb81): `survivingRoots` are the ref roots already proven to survive removal (git-super pins in
 * the component's shared module store). They are subtracted with the remote copies — the merge-LANDED twin search
 * below stays limited to REMOTE_COPIES, because a local pin is never evidence that a preview landed.
 */
async function yrdPreviewsOnly(
  root: string,
  recorded: string,
  survivingRoots: readonly string[] = [],
): Promise<{ landed: string[]; unique: string[] } | undefined> {
  const outside = await preserveGit(root, [
    "rev-list",
    "-n",
    "1",
    `--exclude=${YRD_PREVIEWS}*`,
    "--all",
    "--not",
    ...REMOTE_COPIES,
    recorded,
    ...survivingRoots,
  ])
  if (outside !== "") return undefined
  const rows = await preserveGit(root, [
    "rev-list",
    "--no-commit-header",
    "--format=%H %T %P",
    `--glob=${YRD_PREVIEWS}*`,
    "--not",
    ...REMOTE_COPIES,
    recorded,
    ...survivingRoots,
  ])
  if (rows === "") return undefined
  const landed: string[] = []
  const unique: string[] = []
  for (const row of rows.split("\n")) {
    const [commit = "", tree = "", ...parents] = row.split(" ")
    const twin =
      parents.length === 0
        ? undefined
        : (
            await preserveGit(root, [
              "rev-list",
              "--no-commit-header",
              "--format=%H %T %P",
              "--ancestry-path",
              `^${parents[0]}`,
              ...REMOTE_COPIES,
            ])
          )
            .split("\n")
            .find((candidate) => candidate.split(" ").slice(1).join(" ") === [tree, ...parents].join(" "))
            ?.split(" ")[0]
    const refs = (
      await preserveGit(root, ["for-each-ref", "--format=%(refname)", "--contains", commit, YRD_PREVIEWS])
    ).split("\n")
    const named = refs.filter((ref) => ref !== "").join(" ") || `a commit under ${YRD_PREVIEWS}`
    if (twin === undefined) unique.push(`${named} (${commit.slice(0, 12)})`)
    else landed.push(`${named} (${commit.slice(0, 12)} = ${twin.slice(0, 12)})`)
  }
  return { landed, unique }
}

async function preserveGit(repo: string, args: string[]): Promise<string> {
  const result = await safeExec($`git -C ${repo} ${args}`)
  if (result.exitCode !== 0) {
    throw new Error(`preserve: git ${args.join(" ")} failed in ${repo}: ${gitCommandError(result)}`)
  }
  return result.stdout.trim()
}

/**
 * #42528: commits ahead of `target` whose changes `target` already holds need no recovery ref. A queue recut lands
 * the same patches under new SHAs, and preserving those copies wrote refs/archive refs that hab1 then refused to
 * publish, so the removal failed and left them behind. Proof: every `git cherry` line is "-" (a patch-equivalent is
 * on target) and no merge commit is ahead, because cherry lists no merges and a merge can hold the only copy of a
 * change (@cto a11cee9d). A failed read throws by name; it never reads as merged.
 *
 * hh #43341: in a promisor (blob:none) clone with lazy fetching off, cherry dies on a target-side blob the fetch never
 * brought. That proof is unavailable, not failed: the ahead commits read as unmerged, so they are preserved (the safe
 * side, nothing dropped), and a warning names the missing object. Any other cherry failure still throws.
 */
async function aheadMergedByPatch(repo: string, target: string, head: string): Promise<boolean> {
  const merges = await preserveGit(repo, ["rev-list", "--merges", head, `^${target}`])
  if (merges !== "") return false
  const run = await safeExec($`git -C ${repo} ${["cherry", target, head]}`)
  const missing = /could not fetch ([0-9a-f]{40,64}) from promisor remote/u.exec(run.stderr)?.[1]
  if (run.exitCode !== 0 && missing !== undefined) {
    // stderr, never stdout: `preserve --json` prints its receipt on stdout, and yrd env close parses it (#43474).
    console.error(
      `${YELLOW}⚠${RESET} preserve: git cherry ${target} ${head} in ${repo} needs promisor object ${missing}, which was never fetched; ` +
        `the ahead commits are kept as unmerged rather than proven landed`,
    )
    return false
  }
  if (run.exitCode !== 0) {
    throw new Error(`preserve: git cherry ${target} ${head} failed in ${repo}: ${gitCommandError(run)}`)
  }
  const cherry = run.stdout.trim()
  const lines = cherry.split("\n").filter((line) => line !== "")
  return lines.length > 0 && lines.every((line) => line.startsWith("- "))
}

/** The first commit no remote copy or the recorded pin reaches, or "" when none does. `extra` are ref roots already
 * proven to survive removal: the commits they reach are not lost with the slot. */
async function firstUnreachedCommit(root: string, recorded: string, extra: readonly string[]): Promise<string> {
  return preserveGit(root, [
    "rev-list",
    "-n",
    "1",
    "--all",
    "--not",
    "--remotes",
    "--glob=refs/gitomic/fetched/*",
    recorded,
    ...extra,
  ])
}

type SurvivingPins = { store: string; roots: string[] } | { missing: string }

/**
 * hh #39109 (@cto dd7ceb81): the git-super pins a storeless child's commits may be durable through. A pin counts only
 * when it lives in the component's surviving shared module store — the canonical common directory git pairs with
 * `repo.path` under the dev root's modules layout — and that store's object directory stands on its own (no alternates
 * borrowing the slot's store). A pin in the slot's own store dies with the slot, so it proves nothing; the refusal then
 * names the missing evidence instead of counting it.
 */
async function survivingStorePins(repo: { path: string; root: string }, gitRoot: string): Promise<SurvivingPins> {
  const canonical = join(gitRoot, ".git", "modules", repo.path)
  let common: string
  try {
    common = await preserveCommonStore(repo.root)
    if (!existsSync(canonical) || common !== realpathSync(canonical)) {
      return { missing: `its common store ${common} is not the module store ${canonical} that survives the slot` }
    }
  } catch (cause) {
    return {
      missing: `its common store cannot be read (${cause instanceof Error ? cause.message : String(cause)})`,
    }
  }
  const alternates = join(common, "objects", "info", "alternates")
  if (existsSync(alternates) && readFileSync(alternates, "utf8").trim() !== "") {
    return {
      missing: `its surviving store ${common} borrows objects through ${alternates}, so those objects may die with the slot`,
    }
  }
  const pins = await preserveGit(repo.root, ["for-each-ref", "--format=%(refname)", "refs/git-super/pins/"])
  if (pins === "") return { missing: `its surviving store ${common} holds no refs/git-super/pins/* ref` }
  return { store: common, roots: ["--glob=refs/git-super/pins/*"] }
}

/** The store, pin and tip a skipped storeless child's residual commits are held by, for the receipt. */
async function pinnedCommitNote(root: string, recorded: string, store: string): Promise<string> {
  const witness = await preserveGit(root, [
    "rev-list",
    "-n",
    "1",
    "--glob=refs/git-super/pins/*",
    "--not",
    "--remotes",
    "--glob=refs/gitomic/fetched/*",
    recorded,
  ])
  if (witness === "") return ""
  const rows = await preserveGit(root, [
    "for-each-ref",
    `--contains=${witness}`,
    "--format=%(refname) %(objectname)",
    "refs/git-super/pins/",
  ])
  const row = rows.split("\n").find((line) => line !== "")
  return row === undefined
    ? `; its unreached commits are held by git-super pins in the surviving store ${store}`
    : `; its local-ref commits are held by ${row} in the surviving store ${store}`
}

/**
 * 29392: shared main has no primary store for a consulted repository (brain8 left the code repository while the
 * environment's HEAD still pins it). Nothing can be preserved INTO a missing store, so read the repository first:
 * clean and on the gitlink its consulted parent records, it holds nothing the slot would lose, and the preserve
 * goes on without it, naming it in the receipt. Anything else refuses by name, before any ref write.
 */
async function readStorelessRepository(
  repo: { path: string; root: string },
  consulted: ReadonlyArray<{ path: string; root: string }>,
  gitRoot: string,
): Promise<SkippedRepository> {
  const storeless = join(gitRoot, repo.path)
  if (repo.path === ".") {
    throw new Error(`preserve: primary repository ${storeless} is not initialized; no worktree was removed`)
  }
  const head = await preserveGit(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"])
  const dirtyLines = await preserveGit(repo.root, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=all",
  ])
  const parentPath =
    consulted.findLast(
      (candidate) =>
        candidate.path !== "." && candidate.path !== repo.path && repo.path.startsWith(candidate.path + "/"),
    )?.path ?? "."
  const parentRoot = consulted.find((candidate) => candidate.path === parentPath)?.root
  if (parentRoot === undefined) {
    throw new Error(`preserve: ${repo.path} has no consulted parent repository; no worktree was removed`)
  }
  const relative = parentPath === "." ? repo.path : repo.path.slice(parentPath.length + 1)
  const recorded = await preserveGit(parentRoot, ["rev-parse", "--verify", `HEAD:${relative}`])
  // The child's store lives under the slot's admin dir and dies with it (@cto 9c3e7f17): a branch, tag or stash
  // carrying a commit that neither the recorded pin nor a remote reaches is lost even when HEAD is clean on the pin.
  // #42702: gitomic's refs/gitomic/fetched/** is a copy of what a remote advertised, like refs/remotes/** (git-super
  // retention-custody FETCHED_NAMESPACES, @cto 37792), so a commit only it reaches is not lost with the slot.
  const clean = dirtyLines.length === 0 && head === recorded
  const residual = clean ? await firstUnreachedCommit(repo.root, recorded, []) : null
  // #39109: a commit a named git-super pin reaches counts only when that pin sits in the surviving module store.
  const pins = residual === null || residual === "" ? undefined : await survivingStorePins(repo, gitRoot)
  const provedRoots = pins !== undefined && "roots" in pins ? pins.roots : []
  const unreached =
    residual === null || residual === "" || provedRoots.length === 0
      ? residual
      : await firstUnreachedCommit(repo.root, recorded, provedRoots)
  const pinNote = pins !== undefined && "store" in pins ? await pinnedCommitNote(repo.root, recorded, pins.store) : ""
  const pinGap =
    unreached !== null && unreached !== "" && pins !== undefined && "missing" in pins
      ? `; custody through a surviving module store is not proven: ${pins.missing}`
      : ""
  if (unreached === "") {
    return {
      path: repo.path,
      head,
      reason: `no primary store at ${storeless}; clean on its recorded pin ${head.slice(0, 12)}, nothing to preserve${pinNote}`,
    }
  }
  const previews = unreached === null ? undefined : await yrdPreviewsOnly(repo.root, recorded, provedRoots)
  if (previews !== undefined && previews.unique.length === 0) {
    return {
      path: repo.path,
      head,
      reason:
        `no primary store at ${storeless}; clean on its recorded pin ${head.slice(0, 12)}; its only unreached ` +
        `commits are Yrd merge previews of merges already landed: ${previews.landed.join(", ")}${pinNote}`,
    }
  }
  const holds =
    dirtyLines.length > 0
      ? `has ${dirtyLines.split("\n").length} uncommitted path(s)`
      : head !== recorded
        ? `is at ${head.slice(0, 12)}, off its recorded pin ${recorded.slice(0, 12)}`
        : previews !== undefined
          ? `holds Yrd merge previews whose tree and parents match no landed merge: ${previews.unique.join(", ")}${pinGap}`
          : `holds commits on local refs that neither its recorded pin nor a remote copy (refs/remotes/**, refs/gitomic/fetched/**) reaches (${unreached?.slice(0, 12)})${pinGap}`
  throw new Error(
    `preserve: primary submodule store ${storeless} is not initialized and ${repo.path} ${holds}; no worktree was removed`,
  )
}

/**
 * Preserve a live slot's uncommitted (working-tree + submodule) changes and/or
 * root ahead-of-origin/main commits and private child history BEFORE destruction.
 * No-op (`preserved:false`) only after successful inventory/history reads show
 * no work needing recovery. Read/transfer failures refuse source removal and
 * name the cause plus any recovery refs already written.
 */
export async function preserveSlotState(
  worktreePath: string,
  slotName: string,
  gitRoot: string,
  opts: PreserveOptions = {},
): Promise<PreserveResult> {
  const empty: PreserveResult = { preserved: false, submodules: [] }
  if (!existsSync(worktreePath)) return empty
  const inspection = await poolWorktreeMechanics(gitRoot).inspectRemoval(worktreePath, {
    excludedSubmodules: opts.excludedSubmodules,
  })
  const observations = opts.excludedSubmodules === undefined ? {} : { notCompared: inspection.notCompared }
  if (opts.excludedSubmodules !== undefined) {
    for (const entry of inspection.notCompared) info(`${entry.path}: skipped by declaration; ${entry.message}`)
  }
  const includeAhead = opts.includeAhead ?? true
  const recoverySlot = slotNameFromResolvedPath(gitRoot, worktreePath)
  const stamp = opts.stamp ?? preserveStamp()
  const label = opts.label ?? `${recoverySlot}-preserve-${stamp}`
  let refShort: string | undefined
  void slotName

  const inventory = superStatus({ repo: worktreePath, excludedSubmodules: opts.excludedSubmodules })
  const primaryInventory = superStatus({ repo: gitRoot, excludedSubmodules: opts.excludedSubmodules })
  for (const [where, status] of [
    [worktreePath, inventory],
    [gitRoot, primaryInventory],
  ] as const) {
    if (status.submoduleProblems.length > 0) {
      throw new Error(
        `preserve: cannot inventory ${where}: ${status.submoduleProblems.map((p) => `${p.path}: ${p.reason}`).join("; ")}`,
      )
    }
  }
  const primaryRepositories = new Map(primaryInventory.consultedRepositories.map((repo) => [repo.path, repo.root]))
  const repositories = []
  const skipped: SkippedRepository[] = []
  // GitSuper owns discovery. Complete all reads before creating even the first ref.
  const detachedPreserved = new Map<string, string>()
  const primaryDefaultTree = new Map<string, { commit: string; label: string }>()
  for (const repo of inventory.consultedRepositories) {
    const primary = primaryRepositories.get(repo.path)
    if (primary === undefined) {
      skipped.push(await readStorelessRepository(repo, inventory.consultedRepositories, gitRoot))
      continue
    }
    const parent =
      inventory.consultedRepositories.findLast(
        (candidate) =>
          candidate.path !== "." && candidate.path !== repo.path && repo.path.startsWith(candidate.path + "/"),
      )?.path ?? "."
    const head = await preserveGit(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"])
    const primaryHead = await preserveGit(primary, ["rev-parse", "--verify", "HEAD^{commit}"])
    if (repo.path === ".") {
      const rootDefaultBranch = await survivingDefaultBranch(primary)
      const rootDefaultCommit = await preserveOptionalRef(primary, rootDefaultBranch)
      if (rootDefaultCommit !== null) {
        primaryDefaultTree.set(".", { commit: rootDefaultCommit, label: rootDefaultBranch })
      }
    }
    // The selector's caller verifies this captured target against its authoritative remote.
    const defaultTarget =
      opts.selectDestinations === undefined
        ? undefined
        : await preserveGit(primary, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])
    let dirty =
      (await preserveGit(repo.root, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]))
        .length > 0
    // `--ignore-submodules=all` above also hides a STAGED gitlink move, which removal refuses, so the staged index is
    // read for every repository, not only one with a declared exclusion (30715).
    const staged = await $`git -C ${repo.root} --no-optional-locks diff --cached --quiet --ignore-submodules=dirty`
      .nothrow()
      .quiet()
    if (staged.exitCode > 1) {
      throw new Error(`preserve: cannot read staged parent metadata in ${repo.root}: ${staged.stderr.toString()}`)
    }
    dirty ||= staged.exitCode !== 0
    let ahead = false
    let detachedReachable: string | null = null
    if (repo.path === ".") {
      if (includeAhead) {
        const count = await preserveGit(repo.root, ["rev-list", "--count", `${defaultTarget ?? "origin/main"}..HEAD`])
        if (!/^\d+$/.test(count)) throw new Error(`preserve: invalid ahead count in ${repo.root}: ${count}`)
        ahead = Number(count) > 0 && !(await aheadMergedByPatch(repo.root, defaultTarget ?? "origin/main", "HEAD"))
      }
    } else {
      const relPath = parent === "." ? repo.path : repo.path.slice(parent.length + 1)
      const parentTree = primaryDefaultTree.get(parent)
      const parentPrimary = primaryRepositories.get(parent)
      const object = await safeExec($`git -C ${primary} rev-parse --verify --quiet ${head + "^{commit}"}`)
      if (object.exitCode === 1 && object.stdout === "" && object.stderr === "") {
        // This is explicit object absence, not a failed reachability read.
        ahead = true
      } else if (object.exitCode !== 0) {
        throw new Error(`preserve: cannot read child commit ${head} in ${primary}: ${gitCommandError(object)}`)
      } else {
        const parentGitlink =
          parentTree !== undefined && parentPrimary !== undefined
            ? await survivingParentGitlink(primary, head, primaryHead, parentPrimary, parentTree, relPath)
            : { recordedPin: null, reachable: null }
        if (parentGitlink.recordedPin !== null && parentTree !== undefined) {
          primaryDefaultTree.set(repo.path, {
            commit: parentGitlink.recordedPin,
            label: `${parentTree.label}:${relPath}`,
          })
        }
        const attached = await safeExec($`git -C ${repo.root} symbolic-ref -q HEAD`)
        if (attached.exitCode > 1) {
          throw new Error(`preserve: cannot read the attached branch of ${repo.root}: ${gitCommandError(attached)}`)
        }
        if (attached.exitCode === 1) {
          // #44384: a detached submodule is the normal state, not a failed read. Its commit is kept only when a
          // named ref in a surviving store (or the superproject's surviving default-branch gitlink rooted by primary
          // HEAD, #44942) reaches it; object presence alone would be lost at the next gc.
          detachedReachable = (await survivingRefContaining(primary, head)) ?? parentGitlink.reachable
          ahead = detachedReachable === null
        } else {
          // The selector mode needs proof against the primary checkout's target,
          // not an arbitrary ref that happens to contain this off-target child.
          const retainedRefs =
            opts.selectDestinations === undefined
              ? await preserveGit(primary, ["for-each-ref", `--contains=${head}`, "--format=%(refname)"])
              : ""
          if (retainedRefs.length === 0) {
            const ancestry = await safeExec(
              $`git -C ${primary} merge-base --is-ancestor ${head} ${defaultTarget ?? primaryHead}`,
            )
            if (ancestry.exitCode !== 0 && ancestry.exitCode !== 1) {
              throw new Error(`preserve: cannot prove ${head} reachable in ${primary}: ${gitCommandError(ancestry)}`)
            }
            ahead = ancestry.exitCode === 1 && !(await aheadMergedByPatch(primary, defaultTarget ?? primaryHead, head))
          }
        }
      }
    }
    if (detachedReachable !== null) detachedPreserved.set(repo.path, detachedReachable)
    repositories.push({ ...repo, primary, head, dirty, ahead, parent, defaultTarget })
  }
  const dirty = repositories.some((repo) => repo.dirty)
  const ahead = repositories.some((repo) => repo.ahead)
  const skippedObservation = skipped.length === 0 ? {} : { skipped }
  const detachedObservation: { detached?: DetachedObservation[] } =
    detachedPreserved.size === 0
      ? {}
      : {
          detached: repositories
            .filter((repo) => detachedPreserved.has(repo.path))
            .map((repo) => ({
              path: repo.path,
              head: repo.head,
              reachableFrom: detachedPreserved.get(repo.path) as string,
            })),
        }
  /** What a reachable detached HEAD's bytes got: a real preserve branch when the tree was dirty, nothing otherwise.
   * Printed after the writes so a dirty tree never reads "no publication needed" while its changes were published
   * (@cto post-merge LOW on #44384). stderr: `preserve --json` owns stdout for its receipt, and `remove --admit`
   * prints a listing there. */
  const printDetached = (preserved: readonly PreservedSubmodule[] = []): void => {
    for (const entry of detachedObservation.detached ?? []) {
      const kept = preserved.find((item) => item.path === entry.path)
      console.error(
        `${BLUE}→${RESET} ${entry.path}: detached HEAD ${entry.head} is reachable from ${entry.reachableFrom}; ` +
          (kept === undefined
            ? "no publication needed"
            : `its changes were preserved to ${kept.ref.replace(/^refs\/heads\//u, "")} ${kept.sha}`),
      )
    }
  }
  const required = new Set(repositories.filter((repo) => repo.dirty || repo.ahead).map((repo) => repo.path))
  for (const repo of [...repositories].reverse()) {
    if (required.has(repo.path) && repo.path !== ".") required.add(repo.parent)
  }
  const destinations =
    opts.selectDestinations === undefined
      ? undefined
      : await opts.selectDestinations(
          repositories.map((repo) => ({
            path: repo.path,
            root: repo.root,
            primary: repo.primary,
            head: repo.head,
            needsPreserve: required.has(repo.path),
          })),
        )
  // hh #43515 (@cto ba71413e): a shared store's origin/main is fast-forwarded by its updater after every merge, and a
  // preserve takes minutes. A fast-forward of the captured target is accepted and named: judging against the older target
  // only widens what reads as ahead, so nothing landed is dropped. A rewind or divergence still refuses.
  const targetMoves: string[] = []
  if (destinations !== undefined) {
    for (const repo of repositories) {
      const now = await preserveGit(repo.primary, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])
      const fastForward =
        now !== repo.defaultTarget &&
        repo.defaultTarget !== undefined &&
        (await safeExec($`git -C ${repo.primary} merge-base --is-ancestor ${repo.defaultTarget} ${now}`)).exitCode === 0
      if (fastForward) {
        console.error(
          `${YELLOW}⚠${RESET} preserve: default target for ${repo.path} moved by fast-forward ${repo.defaultTarget} -> ${now}; judged against ${repo.defaultTarget}`,
        )
        targetMoves.push(`${repo.path}:${repo.defaultTarget}->${now}`)
      } else if (now !== repo.defaultTarget) {
        throw new Error(
          `preserve: default target for ${repo.path} changed from captured ${repo.defaultTarget} to ${now}; no refs written`,
        )
      }
    }
  }
  if (!dirty && !ahead) {
    printDetached()
    return { ...empty, ...observations, ...skippedObservation, ...detachedObservation }
  }
  const reason: NonNullable<PreserveResult["reason"]> = dirty && ahead ? "dirty+ahead" : dirty ? "dirty" : "ahead"
  const publishedSnapshots = new Map<string, { store: string; sha: string }>()
  /** The primary-store tip observed for a detached destination's branch, captured with the rest of the batch. */
  const detachedExpectedLocal = new Map<string, string | null>()
  /** The environment's own store may not carry the preserve branch at all, so its observed tip is captured too. */
  const detachedExpectedEnvironment = new Map<string, string | null>()
  // Validate the complete batch before creating even one recovery ref. Null is
  // an observed absent ref; a failed read never becomes null.
  if (destinations !== undefined) {
    for (const repo of repositories) {
      if (!required.has(repo.path)) continue
      const destination = destinations.get(repo.path)
      if (destination === undefined) throw new Error(`preserve: missing destination for ${repo.path}; no refs written`)
      if (destination.kind === "detached") {
        if (repo.path === ".") {
          throw new Error(
            `preserve: the environment root is detached and holds work; no refs written. Attach it to its issue branch (yrd env bind) and retry`,
          )
        }
        if (destination.head !== repo.head) {
          throw new Error(
            `preserve: ${repo.path} is detached at ${repo.head}, expected ${destination.head}; no refs written`,
          )
        }
      }
      const ref = destination.kind === "branch" ? destination.ref : destination.branch
      if (ref === undefined) {
        throw new Error(
          `preserve: ${repo.path} needs preservation but its detached destination names no branch; no refs written`,
        )
      }
      if (!ref.startsWith("refs/heads/") || ref === "refs/heads/") {
        throw new Error(`preserve: invalid branch destination for ${repo.path}: ${ref}`)
      }
      await preserveGit(repo.primary, ["check-ref-format", ref])
      const expectedLocal =
        destination.kind === "branch" ? destination.expectedLocal : await preserveOptionalRef(repo.primary, ref)
      if (
        !destination.remote ||
        (expectedLocal !== null && !PRESERVE_OID.test(expectedLocal)) ||
        (destination.expectedRemote !== null && !PRESERVE_OID.test(destination.expectedRemote))
      ) {
        throw new Error(`preserve: invalid deciding destination value for ${repo.path}`)
      }
      if (destination.kind === "branch") {
        const attached = await preserveGit(repo.root, ["symbolic-ref", "-q", "HEAD"])
        if (attached !== ref) {
          throw new Error(`preserve: ${repo.path} is attached to ${attached}, expected ${ref}; no refs written`)
        }
      } else {
        const attached = await safeExec($`git -C ${repo.root} symbolic-ref -q HEAD`)
        if (attached.exitCode > 1) {
          throw new Error(
            `preserve: cannot read the attached branch of ${repo.root}: ${gitCommandError(attached)}; no refs written`,
          )
        }
        if (attached.exitCode === 0) {
          throw new Error(`preserve: ${repo.path} is no longer detached; no refs written`)
        }
      }
      const local = await preserveOptionalRef(repo.primary, ref)
      if (local !== expectedLocal) {
        throw new Error(
          `preserve: local destination ${ref} in ${repo.primary} changed from captured ${expectedLocal} to ${local}; no refs written`,
        )
      }
      detachedExpectedLocal.set(repo.path, expectedLocal)
      if (destination.kind === "detached") {
        detachedExpectedEnvironment.set(repo.path, await preserveOptionalRef(repo.root, ref))
      }
      const remote = await preserveRemoteRef(repo.primary, destination.remote, ref)
      if (remote !== destination.expectedRemote) {
        throw new Error(
          `preserve: remote destination ${ref} at ${destination.remote} changed from captured ${destination.expectedRemote} to ${remote}; no refs written`,
        )
      }
      if (remote !== null) {
        await ensureCommitObject({
          repository: repo.primary,
          remote: destination.remote,
          commit: remote,
          anchor: false,
        })
      }
      if ((await preserveCommonStore(repo.primary)) !== (await preserveCommonStore(repo.root))) {
        await ensureCommitObject({ repository: repo.primary, remote: repo.root, commit: repo.head, anchor: false })
      }
      for (const [scope, old] of [
        ["remote", destination.expectedRemote],
        ["primary", expectedLocal],
      ] as const) {
        if (old === null || old === repo.head) continue
        const parents = (await preserveGit(repo.primary, ["show", "-s", "--format=%P", old])).split(" ")
        if (parents[0] === repo.head) {
          const previous = publishedSnapshots.get(repo.path)
          if (previous !== undefined && previous.sha !== old) {
            throw new Error(`preserve: local and remote destinations for ${ref} hold different snapshots`)
          }
          publishedSnapshots.set(repo.path, { store: repo.primary, sha: old })
        } else {
          await requirePreserveAncestor(repo.primary, old, repo.head, scope, ref)
        }
      }
    }
  }
  // #42593 (@cto ec4d8055): with no selected destination, unsaved work is kept on the tree's own issue branch, local
  // only, in every store that needs it: one real branch per issue, never a refs/archive copy and never a push (Yrd is
  // the only publisher). Every refusal here comes before the first write.
  const custody =
    destinations === undefined ? await localCustodyBranch(worktreePath, repositories, required) : undefined
  if (destinations === undefined && opts.deletesBranch === true && required.has(".")) {
    throw new Error(
      `preserve: ${worktreePath} holds unsaved or unlanded work (${reason}) on ${custody}, and this step would delete ` +
        `that branch; no refs written. Land it with yrd submit, or retire it with remove --drop-decided <issue> once ` +
        `its issue records the attested finding`,
    )
  }
  if (opts.validateOnly === true && publishedSnapshots.size === 0) {
    printDetached()
    return { ...empty, checked: true, reason, ...observations, ...skippedObservation, ...detachedObservation }
  }
  const preservedSubs: PreservedSubmodule[] = []
  const overrides = new Map<string, Map<string, string>>()
  const written: { repo: string; ref: string; sha: string }[] = []
  const unmergedPaths: ({ repo: string } & UnmergedPath)[] = []
  let sha: string | undefined
  let rootIndex: string | undefined
  try {
    const snapshots: { repo: (typeof repositories)[number]; snapshot: DirtySnapshot }[] = []
    for (const repo of [...repositories].reverse()) {
      const gitlinks = overrides.get(repo.path)
      if (!repo.dirty && !repo.ahead && gitlinks === undefined) continue
      const localExclusions =
        repo.path === "."
          ? opts.excludedSubmodules
          : opts.excludedSubmodules
              ?.filter((path) => path.startsWith(`${repo.path}/`))
              .map((path) => path.slice(repo.path.length + 1))
      const message =
        custody === undefined
          ? `preserve ${label} (${repo.path})`
          : `snapshot of unsaved work: ${custody.replace(/^refs\/heads\//u, "")} from ${worktreePath} (${repo.path})`
      const published = publishedSnapshots.get(repo.path)
      const alreadyPublished =
        destinations?.get(repo.path)?.expectedRemote === repo.head ? { store: repo.primary, sha: repo.head } : undefined
      const snapshot =
        published !== undefined ||
        repo.dirty ||
        (gitlinks !== undefined && !(await gitlinksRecorded(repo.root, gitlinks)))
          ? await snapshotDirtyRepo(repo.root, message, gitlinks, localExclusions, published ?? alreadyPublished)
          : { sha: repo.head, unmerged: [] }
      snapshots.push({ repo, snapshot })
      if (repo.path !== ".") {
        const parentLinks = overrides.get(repo.parent) ?? new Map<string, string>()
        parentLinks.set(repo.parent === "." ? repo.path : repo.path.slice(repo.parent.length + 1), snapshot.sha)
        overrides.set(repo.parent, parentLinks)
      }
    }
    if (opts.validateOnly === true) {
      printDetached()
      return { ...empty, checked: true, reason, ...observations, ...skippedObservation, ...detachedObservation }
    }
    for (const { repo, snapshot } of snapshots) {
      const saved = snapshot.sha
      const destination = destinations?.get(repo.path)
      const refFull =
        destination === undefined ? custody : destination.kind === "branch" ? destination.ref : destination.branch
      if (refFull === undefined) throw new Error("preserve: no custody branch was chosen; no refs written")
      for (const entry of snapshot.unmerged) unmergedPaths.push({ repo: repo.path, ...entry })
      if (destination === undefined) {
        // #42593: a local fast-forward of the issue branch in the durable (primary) store; nothing is pushed.
        if ((await preserveCommonStore(repo.primary)) !== (await preserveCommonStore(repo.root))) {
          await ensureCommitObject({ repository: repo.primary, remote: repo.root, commit: saved, anchor: false })
        }
        const old = await preserveOptionalRef(repo.primary, refFull)
        if (old !== saved) {
          if (old !== null) await requirePreserveAncestor(repo.primary, old, saved, "issue branch", refFull)
          try {
            await preserveGit(repo.primary, ["update-ref", refFull, saved, old ?? "0".repeat(saved.length)])
          } catch (cause) {
            if ((await preserveOptionalRef(repo.primary, refFull)) === saved) {
              written.push({ repo: repo.primary, ref: refFull, sha: saved })
            }
            throw cause
          }
          written.push({ repo: repo.primary, ref: refFull, sha: saved })
        }
      } else {
        const expectedLocal =
          destination.kind === "branch" ? destination.expectedLocal : (detachedExpectedLocal.get(repo.path) ?? null)
        const primaryStore = await preserveCommonStore(repo.primary)
        const environmentStore = await preserveCommonStore(repo.root)
        if (primaryStore !== environmentStore && !publishedSnapshots.has(repo.path)) {
          await ensureCommitObject({ repository: repo.primary, remote: repo.root, commit: saved, anchor: false })
        }
        await requirePreserveAncestor(repo.primary, repo.head, saved, "environment head", refFull)
        for (const [scope, old] of [
          ["remote", destination.expectedRemote],
          ["primary", expectedLocal],
        ] as const) {
          if (old !== null) await requirePreserveAncestor(repo.primary, old, saved, scope, refFull)
        }
        const publication =
          destination.expectedRemote === saved
            ? undefined
            : await superPush({
                repo: repo.primary,
                remote: destination.remote,
                refspecs: [`${saved}:${refFull}`],
                forceWithLease: [`${refFull}:${destination.expectedRemote ?? ""}`],
                recurseSubmodules: "check",
              })
        if (publication !== undefined && publication.state !== "updated" && publication.state !== "unchanged") {
          // A push can be accepted before its caller sees a transport error.
          const observed = await preserveRemoteRef(repo.primary, destination.remote, refFull)
          if (observed === saved) {
            written.push({ repo: `${repo.primary}->${destination.remote}`, ref: refFull, sha: saved })
          }
          throw new Error(
            `preserve: real-branch publication failed in ${repo.primary} for ${refFull}@${saved}; remote now ${observed}: ${JSON.stringify(publication)}`,
          )
        }
        written.push({ repo: `${repo.primary}->${destination.remote}`, ref: refFull, sha: saved })
        const readback = await preserveRemoteRef(repo.primary, destination.remote, refFull)
        if (readback !== saved) {
          throw new Error(
            `preserve: independent remote readback for ${refFull} at ${destination.remote} found ${readback}, expected ${saved}`,
          )
        }
        const localUpdates: Array<{ root: string; old: string | null }> = [{ root: repo.primary, old: expectedLocal }]
        if (primaryStore !== environmentStore) {
          if (publishedSnapshots.has(repo.path)) {
            await ensureCommitObject({ repository: repo.root, remote: repo.primary, commit: saved, anchor: false })
          }
          localUpdates.push({
            root: repo.root,
            old: destination.kind === "branch" ? repo.head : (detachedExpectedEnvironment.get(repo.path) ?? null),
          })
        }
        for (const update of localUpdates) {
          const old = update.old ?? "0".repeat(saved.length)
          try {
            await preserveGit(update.root, ["update-ref", refFull, saved, old])
          } catch (cause) {
            // Git may report failure after its atomic ref write. Keep that
            // completed ref in the partial-failure receipt, as archive mode does.
            if ((await preserveOptionalRef(update.root, refFull)) === saved) {
              written.push({ repo: update.root, ref: refFull, sha: saved })
            }
            throw cause
          }
          written.push({ repo: update.root, ref: refFull, sha: saved })
        }
      }
      if (repo.path === ".") {
        sha = saved
        refShort = refFull
        rootIndex = snapshot.index
        continue
      }
      const received = await preserveGit(repo.primary, ["rev-parse", "--verify", refFull + "^{commit}"])
      if (received !== saved) {
        throw new Error(`preserve: ${refFull} in ${repo.primary} is ${received}, expected ${saved}`)
      }
      if ((await preserveGit(repo.primary, ["cat-file", "-t", saved])) !== "commit") {
        throw new Error(`preserve: transferred object ${saved} in ${repo.primary} is not a commit`)
      }
      preservedSubs.push({
        path: repo.path,
        ref: refFull,
        sha: saved,
        ...(snapshot.index === undefined ? {} : { index: snapshot.index }),
      })
    }
    if (sha === undefined || refShort === undefined) {
      throw new Error("preserve: child recovery did not produce its root recovery ref")
    }
  } catch (cause) {
    const failure = cause instanceof Error ? cause.message : String(cause)
    const refs = written.map((entry) => `${entry.repo}:${entry.ref}@${entry.sha}`).join(", ")
    if (written.length > 0) {
      warn(`preserve: incomplete; source and registration retained. Recovery refs already written: ${refs}`)
      await appendPreserveLog(
        gitRoot,
        `${new Date().toISOString()} slot=${recoverySlot} status=failed refs=${refs} path=${worktreePath} failure=${failure}`,
      )
    }
    throw new Error(
      `${worktreePath}: preserve failed before removal: ${failure}; recovery refs already written: ${refs || "none"}`,
      { cause },
    )
  }

  printDetached(preservedSubs)
  if (opts.quiet !== true) {
    // Loud (§ Fail Loud) — print the recovery ref to the operator.
    console.log("")
    warn(`Preserved ${reason} state of slot ${recoverySlot} before the destructive step:`)
    console.log(CYAN + `    ${refShort}` + RESET + DIM + `  (${sha.slice(0, 12)})` + RESET)
    console.log(
      DIM + `    recover: git worktree add --detach <recovery-path> ${refShort}   # in ${basename(gitRoot)}` + RESET,
    )
    if (rootIndex !== undefined) {
      console.log(
        DIM +
          `    staged: git show ${refShort}^2:<path>   # a version staged differently from the working tree` +
          RESET,
      )
    }
    for (const s of preservedSubs) {
      const staged = s.index === undefined ? "" : `, staged index ${s.index.slice(0, 12)}`
      console.log(
        CYAN +
          `    ${s.path} → ${s.ref}` +
          RESET +
          DIM +
          `  (${s.sha.slice(0, 12)}${staged}, in that submodule)` +
          RESET,
      )
    }
  }
  const subLog = preservedSubs
    .map(
      (s) => `${s.path}@${s.sha.slice(0, 12)}:${s.ref}${s.index === undefined ? "" : `+index:${s.index.slice(0, 12)}`}`,
    )
    .join(",")
  const unmergedLog = unmergedPaths
    .map((u) => `${u.repo === "." ? "" : `${u.repo}/`}${u.path}:${u.stage1 ?? "-"}/${u.stage3 ?? "-"}`)
    .join(",")
  await appendPreserveLog(
    gitRoot,
    `${new Date().toISOString()} slot=${recoverySlot} ref=${refShort} sha=${sha} reason=${reason}` +
      (rootIndex === undefined ? "" : ` index=${rootIndex}`) +
      (subLog ? ` submodules=${subLog}` : "") +
      (unmergedLog ? ` unmerged=${unmergedLog}` : "") +
      (targetMoves.length > 0 ? ` target-moved=${targetMoves.join(",")}` : "") +
      ` path=${worktreePath}`,
  )

  return {
    preserved: true,
    ref: refShort,
    sha,
    reason,
    ...(rootIndex === undefined ? {} : { index: rootIndex }),
    submodules: preservedSubs,
    ...observations,
    ...skippedObservation,
    ...detachedObservation,
  }
}

/** A fresh creator never moves a slot ref over commits missing from its chosen base. */
async function refuseAheadBranchReset(gitRoot: string, branchName: string, base: string): Promise<void> {
  const aheadRes = await safeExec($`cd ${gitRoot} && git rev-list --count ${base}..refs/heads/${branchName} 2>&1`)
  const count = aheadRes.stdout.trim()
  if (aheadRes.exitCode !== 0 || !/^\d+$/.test(count)) {
    throw new Error(
      `Cannot check slot branch ${branchName} against chosen base ${base} in ${gitRoot}: ` +
        `git rev-list exited ${aheadRes.exitCode}: ${count}; refusing to reset the ref`,
    )
  }
  if (Number(count) === 0) return
  error(`Refusing to reset slot branch ${branchName}: ${count} commit(s) are not on chosen base ${base}.`)
  console.log(
    CYAN +
      `  Park and push the work to wip/<bead> before recreating this slot, or use a non-slot worktree name ` +
      `with --branch ${branchName} to keep its existing tip. No ref was moved.` +
      RESET,
  )
  process.exit(1)
}

type RegeneratedLeaf = Readonly<{ path: string; kind: "file" | "symlink" }>
export type RegeneratedOutput = string | RegeneratedLeaf
type ResolvedRegeneratedOutputs = Readonly<{ recursive: string[]; exact: RegeneratedLeaf[] }>

export interface RemoveOptions {
  excludedSubmodules?: readonly string[]
  /** Run existing removal admission without preservation or teardown. */
  admitOnly?: boolean
  /** Worktree-relative outputs the composing caller's setup recreates. */
  regenerates?: readonly RegeneratedOutput[]
  deleteBranch?: boolean
  force?: boolean
  /** Fixed preserve ref slug (`wip/<label>`); default `wip/<slot>-preserve-<stamp>`. */
  preserveLabel?: string
  /**
   * #42593: retire WITHOUT preserving, because the owning issue carries an attested drop-decided finding for exactly
   * this branch and tip (the caller proves the finding). Refuses unless the tree is on that branch at that tip and
   * clean: the finding pins a tip, so it never covers uncommitted work.
   */
  discardAttested?: { branch: string; tip: string }
}

export interface ResolveTargetOptions {
  /** Pool root to search first; defaults to the historic sibling parent. */
  poolRoot?: string
  /** Filesystem probe, injectable for tests. */
  exists?: (path: string) => boolean
}

/**
 * Resolve a worktree TARGET argument for verbs that operate on an EXISTING
 * worktree (remove/reset). Accepts:
 *   - a filesystem path (absolute, containing a separator, or `.`/`..`) —
 *     used as-is, so a path pasted from `git worktree list` just works
 *   - a dir name already prefixed with `<repoName>-`
 *   - a bare name suffix → looked up in the configured pool first, then the
 *     legacy sibling location (so a live slot is never orphaned by a pool
 *     config flip); when neither exists, the configured pool path is returned
 *     so create-fresh flows land at the canonical location.
 * `create` keeps the bare-name contract on purpose — creating AT an arbitrary
 * path is a different feature, not this resolver.
 */
export function resolveWorktreeTargetPath(gitRoot: string, name: string, options: ResolveTargetOptions = {}): string {
  if (isAbsolute(name) || name.includes("/") || name === "." || name === "..") {
    return resolve(name)
  }
  const poolRoot = options.poolRoot ?? dirname(gitRoot)
  // slotPathCandidates always names the pool path first.
  const [poolPath, ...others] = slotPathCandidates(gitRoot, name, poolRoot) as [string, ...string[]]
  if (others.length === 0) return poolPath
  const exists = options.exists ?? existsSync
  return [poolPath, ...others].find((candidate) => exists(candidate)) ?? poolPath
}

export async function removeWorktree(name: string, options: RemoveOptions = {}): Promise<void> {
  await removeWorktreeWithAdmission(name, options)
}

/**
 * #43375: after a verified removal, prune sweeps the whole repo's stale registrations, never this tree's. One it
 * cannot recover belongs to another tree, so it is named as a warning and left for its owner; the removal's own
 * steps decide the outcome.
 */
async function pruneOtherRegistrations(
  mechanics: ReturnType<typeof poolWorktreeMechanics>,
  worktreePath: string,
): Promise<void> {
  try {
    await mechanics.prune({ operation: `pool worktree prune after removing ${worktreePath}` })
  } catch (cause) {
    const failures = cause instanceof AggregateError ? cause.errors : [cause]
    for (const failure of failures) {
      const message = failure instanceof Error ? failure.message : String(failure)
      warn(`post-removal prune left a registration this removal does not own: ${message}`)
    }
  }
}

/** #43375: the removed tree's own branch delete fails loudly, naming the branch and git's error. */
async function deleteRemovedTreeBranch(gitRoot: string, worktreePath: string, branchName: string): Promise<void> {
  info(`Deleting branch: ${branchName}`)
  const deleted = await safeExec($`cd ${gitRoot} && git branch -D ${branchName}`)
  if (deleted.exitCode !== 0) {
    throw new Error(
      `worktree ${worktreePath} was removed, but deleting branch ${branchName} failed ` +
        `(git branch -D exit ${String(deleted.exitCode)}): ${gitCommandError(deleted)}`,
    )
  }
  success("Branch deleted")
}

async function removeWorktreeWithAdmission(
  name: string,
  options: RemoveOptions,
  reset?: { setup: WorktreeSetupOptions; base: string },
): Promise<void> {
  assertValidWorktreeName(name)
  const { deleteBranch = false, force = false, preserveLabel, admitOnly = false } = options

  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(admitOnly ? 2 : 1)
  }

  const worktreePath = resolveWorktreeTargetPath(gitRoot, name, { poolRoot: resolvePoolRoot(gitRoot) })

  if (!existsSync(worktreePath)) {
    if (admitOnly) throw new Error(`Worktree not found: ${worktreePath}; no worktree was changed`)
    error(`Worktree not found: ${worktreePath}`)
    console.log(DIM + "Accepted forms: a slot name (wt3), a sibling dir name, or a path to the worktree." + RESET)
    console.log("")
    console.log("Current worktrees:")
    const result = await $`cd ${gitRoot} && git worktree list`.quiet()
    console.log(result.stdout.toString())
    process.exit(admitOnly ? 2 : 1)
  }

  if (preserveLabel !== undefined) assertValidPreserveRef(`refs/heads/wip/${preserveLabel}`, gitRoot)

  const regenerated = callerRegeneratedOutputs(worktreePath, options.regenerates)
  const regeneratedLeaves = [
    ...regenerated.exact,
    ...regenerated.recursive.flatMap((output) => {
      const path = relative(worktreePath, output)
      const kind = regeneratedPathKind(worktreePath, path)
      return kind === "file" || kind === "symlink" ? [{ path, kind }] : []
    }),
  ]
  // Both direct removal and reset classify before preservation or teardown.
  const inspection = await assertIgnoredContent(
    worktreePath,
    reset?.setup ?? { install: true, direnv: true, hooks: false },
    reset === undefined ? "Remove" : "Reset",
    reset?.base,
    regenerated,
    options.excludedSubmodules,
    admitOnly,
  )

  // Get branch name before removing
  const branchResult = await $`cd ${worktreePath} && git branch --show-current`.quiet()
  const branchName = branchResult.stdout.toString().trim()

  const attested = options.discardAttested
  if (attested !== undefined) {
    // #42593: the finding authorizes dropping exactly this branch at exactly this tip, and nothing uncommitted.
    const tip = (await $`git -C ${worktreePath} rev-parse --verify HEAD`.quiet().nothrow()).stdout.toString().trim()
    if (branchName !== attested.branch || tip !== attested.tip) {
      throw new Error(
        `${worktreePath}: the drop-decided finding is for ${attested.branch}@${attested.tip}, and the tree is on ` +
          `${branchName || "a detached HEAD"}@${tip || "<unreadable>"}; re-attest the current tip or keep the work; nothing was removed`,
      )
    }
    if (force || reset !== undefined || deleteBranch) {
      throw new Error(
        `${worktreePath}: a drop-decided retirement is a plain remove of a clean tree; --force, --delete-branch and reset ` +
          "would reach past the attested tip; nothing was removed",
      )
    }
  }

  // Check for uncommitted changes
  if (!force) {
    const status = await getWorktreeStatus(worktreePath, { excludedSubmodules: options.excludedSubmodules })
    // An uninitialized checkout whose directory is absent is a deletion record of its
    // gitlink path (` D components/nested`): nothing was ever checked out there, so the
    // record proves no authored payload and must not refuse removal (30563). Every other
    // record still does; the path has to be one the inspection classified as holding
    // nothing, matched exactly, never by prefix. A checkout nested inside an initialized
    // component reports only its owner (` M components/outer`), because a root status never
    // descends through a gitlink; that owner record is dropped only when the same
    // inspection descends and finds no other dirt under it.
    const emptyCheckouts = inspection.uninitializedSubmodules
    const holdsNothingRecord = (change: string): boolean => {
      const path = change.slice(3)
      if (change.startsWith(" D ") && emptyCheckouts.includes(path)) return true
      if (!change.startsWith(" M ") && !change.startsWith(" D ")) return false
      if (!emptyCheckouts.some((checkout) => checkout.startsWith(`${path}/`))) return false
      // The owner's own gitlink moving is real dirt, and it produces the SAME root record
      // (` M components/outer`) as a nested checkout that holds nothing: refuse it.
      if (inspection.records.some((record) => record.slice(3) === path)) return false
      return !inspection.records.some((record) => record.slice(3).startsWith(`${path}/`))
    }
    const changes = status.changes.filter((change) => !holdsNothingRecord(change))
    if (changes.length > 0) {
      if (admitOnly) {
        throw new Error(`Worktree ${worktreePath} has uncommitted changes; use --force to admit preserved dirt`)
      }
      warn("Worktree has uncommitted changes:")
      for (const change of changes.slice(0, 10)) {
        console.log(DIM + `  ${change}` + RESET)
      }
      if (changes.length > 10) {
        console.log(DIM + `  ... and ${changes.length - 10} more` + RESET)
      }
      console.log(DIM + "Use --force to remove anyway" + RESET)
      process.exit(admitOnly ? 2 : 1)
    }

    // Check submodules too
    for (const entry of inspection.consultedRepositories) {
      if (entry.path === ".") continue
      const subPath = entry.root
      const localExclusions = options.excludedSubmodules
        ?.filter((path) => path.startsWith(`${entry.path}/`))
        .map((path) => path.slice(entry.path.length + 1))
      const subStatus = await getWorktreeStatus(subPath, { excludedSubmodules: localExclusions ?? [] })
      if (subStatus.dirty) {
        if (admitOnly) {
          throw new Error(`Submodule ${subPath} has uncommitted changes; use --force to admit preserved dirt`)
        }
        warn(`Submodule ${entry.path} has uncommitted changes`)
        console.log(DIM + "Use --force to remove anyway" + RESET)
        process.exit(admitOnly ? 2 : 1)
      }
    }
  }

  if (admitOnly) {
    for (const entry of inspection.notCompared) info(`${entry.path}: skipped by declaration; ${entry.message}`)
    for (const line of describeModuleStores(inspection.moduleStores)) {
      info(`${line} (removal plan; nothing was pushed)`)
    }
    // #42593: a preserve refusal (detached tree, a branch this step deletes, a component branch that does not extend)
    // must surface here, before a caller acts on the admission, so run preserve's write-free validation too.
    if (options.discardAttested === undefined) {
      await preserveSlotState(worktreePath, slotNameFromResolvedPath(gitRoot, worktreePath), gitRoot, {
        label: preserveLabel,
        includeAhead: deleteBranch,
        deletesBranch: deleteBranch,
        validateOnly: true,
        quiet: true,
      })
    }
    return
  }

  // PRESERVE-FIRST (L5): before ANY destructive step, snapshot dirty
  // working-tree state (incl. submodule dirt) and — when the branch will be
  // deleted — ahead-of-origin/main commits, onto the tree's own issue branch (#42593). This is
  // the choke point every removal (direct + via resetWorktree) flows through,
  // so no `git worktree remove --force` can silently discard the 21102 class.
  // The one exception is an attested drop (#42593), checked above: that work was decided away, so nothing is kept.
  if (attested === undefined) {
    await preserveSlotState(worktreePath, slotNameFromResolvedPath(gitRoot, worktreePath), gitRoot, {
      label: preserveLabel,
      includeAhead: deleteBranch,
      deletesBranch: deleteBranch,
      excludedSubmodules: options.excludedSubmodules,
    })
  } else {
    warn(`Retiring ${worktreePath} without preserving: drop decided for ${attested.branch}@${attested.tip}`)
  }

  // Kill any `dolt sql-server` rooted in this worktree BEFORE touching the
  // filesystem. Those daemons reparent to launchd and would otherwise outlive
  // the removal, leaving stale processes that contribute to `.git/index.lock`
  // contention via periodic housekeeping. See killWorktreeDoltServers for the
  // full rationale.
  const doltKilled = await killWorktreeDoltServers(worktreePath)
  if (doltKilled > 0) {
    info(`Stopped ${doltKilled} dolt sql-server(s) rooted in this worktree`)
  }

  // GitSuper owns borrower dissociation and removal. Keep lender module
  // objects alive until its rehome step has finished; no local pre-delete.
  info("Removing worktree...")
  const mechanics = poolWorktreeMechanics(gitRoot)
  try {
    await createLocalGitWorktreeStore({
      repo: gitRoot,
      // The library names released stores; value-preservation failures use the existing error channel.
      report: (line) => info(line.trimEnd()),
    }).remove(worktreePath, {
      operation: `pool worktree remove ${worktreePath}`,
      excludedSubmodules: options.excludedSubmodules,
      ...(regeneratedLeaves.length === 0
        ? {}
        : {
            checkStagedWorktree: (stagedPath: string, signal: AbortSignal) => {
              signal.throwIfAborted()
              admittedRegeneratedLeaves(stagedPath, regeneratedLeaves, "changed kind during removal")
              return Promise.resolve({ ok: true as const })
            },
          }),
    })
  } catch (cause) {
    error("Failed to remove worktree")
    console.log(cause instanceof Error ? cause.message : String(cause))
    process.exit(1)
  }
  success("Worktree removed")

  await pruneOtherRegistrations(mechanics, worktreePath)

  // Delete branch if requested
  if (deleteBranch && branchName) {
    if (branchName === "main" || branchName === "master") {
      warn(`Not deleting protected branch: ${branchName}`)
    } else {
      await deleteRemovedTreeBranch(gitRoot, worktreePath, branchName)
    }
  }

  success("Done")
}

export interface ResetOptions {
  excludedSubmodules?: readonly string[]
  /** Run every admission check and return before creating, preserving or removing. */
  admitOnly?: boolean
  /** Worktree-relative outputs the composing caller's setup recreates. */
  regenerates?: readonly RegeneratedOutput[]
  /** Exact absolute source/recreate path supplied by a composing caller; never a move destination. */
  destination?: string
  /**
   * Proceed past the dirty/ahead safety block and recreate the slot. Work is
   * NOT discarded — removeWorktree preserves it to a durable `wip/…` ref first
   * (L5). Without --force, reset refuses so preservation is an explicit action.
   * Only the branch being recreated is deleted; distinct author branches survive.
   */
  force?: boolean
  /**
   * Ref-naming label: preserve to `wip/<slug>` instead of the default
   * `wip/<slot>-preserve-<UTCstamp>`. Preservation happens unconditionally in
   * removeWorktree's choke point; this only overrides the ref name.
   */
  saveAheadAs?: string
  /**
   * After remove + before recreate, force-push origin/<name> back to
   * origin/main. Useful when the remote branch has accumulated stale
   * history (e.g. agents pushed slot commits to origin/wtN that were later
   * cherry-picked under different SHAs). Without this, the recreate inherits
   * the remote's stale tracking branch.
   *
   * No-op when there is no origin/<name> branch (the recreate will create
   * fresh from main).
   */
  retargetOrigin?: boolean
  /** Skip dependency install on recreate. */
  install?: boolean
  /** Skip direnv allow on recreate. */
  direnv?: boolean
  /** Skip hook install on recreate. */
  hooks?: boolean
}

function isRegeneratedOutput(value: unknown): value is RegeneratedOutput {
  return (
    typeof value === "string" ||
    (value !== null &&
      typeof value === "object" &&
      "path" in value &&
      typeof value.path === "string" &&
      "kind" in value &&
      (value.kind === "file" || value.kind === "symlink"))
  )
}

/** Validate caller-owned outputs lexically; an external symlink target is never followed. */
function callerRegeneratedOutputs(
  worktreePath: string,
  outputs: readonly RegeneratedOutput[] = [],
): ResolvedRegeneratedOutputs {
  if (!Array.isArray(outputs)) {
    throw new Error(`Invalid regenerated paths for ${worktreePath}: expected an array; no worktree was changed`)
  }
  const recursive: string[] = []
  const exact = new Map<string, RegeneratedLeaf["kind"]>()
  for (const entry of outputs) {
    if (!isRegeneratedOutput(entry)) {
      throw new Error(
        `Invalid regenerated path declaration ${JSON.stringify(entry)} for ${worktreePath}; no worktree was changed`,
      )
    }
    const path = typeof entry === "string" ? entry : entry.path
    if (path.length === 0 || path.includes("\0")) {
      throw new Error(
        `Invalid regenerated path ${JSON.stringify(path)} for ${worktreePath}: expected a nonempty relative path; no worktree was changed`,
      )
    }
    const output = resolve(worktreePath, path)
    const inside = relative(worktreePath, output)
    if (isAbsolute(path) || inside === "" || inside === ".." || inside.startsWith(`..${sep}`)) {
      throw new Error(
        `Invalid regenerated path ${JSON.stringify(path)} for ${worktreePath}: must stay strictly inside the worktree; no worktree was changed`,
      )
    }
    if (typeof entry === "string") {
      recursive.push(output)
    } else {
      const previous = exact.get(inside)
      if (previous !== undefined && previous !== entry.kind) {
        throw new Error(
          `Conflicting kinds for regenerated path ${JSON.stringify(path)} in ${worktreePath}; no worktree was changed`,
        )
      }
      exact.set(inside, entry.kind)
    }
  }
  return { recursive, exact: [...exact].map(([path, kind]) => ({ path, kind })) }
}

/** Read the leaf without following a symlink anywhere below the checkout root. */
function regeneratedPathKind(root: string, path: string): "missing" | "file" | "symlink" | "other" {
  const parts = path.split(sep)
  let parent = root
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    const stat = lstatSync(parent, { throwIfNoEntry: false })
    if (stat === undefined) return "missing"
    if (!stat.isDirectory()) return "other"
  }
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
  if (stat === undefined) return "missing"
  if (stat.isFile()) return "file"
  return stat.isSymbolicLink() ? "symlink" : "other"
}

function admittedRegeneratedLeaves(root: string, leaves: readonly RegeneratedLeaf[], mismatch: string): Set<string> {
  const admitted = new Set<string>()
  const refused: string[] = []
  for (const { path, kind } of leaves) {
    let actual: ReturnType<typeof regeneratedPathKind>
    try {
      actual = regeneratedPathKind(root, path)
    } catch (cause) {
      throw new Error(`cannot inspect regenerated output ${JSON.stringify(path)} in ${root}: ${String(cause)}`, {
        cause,
      })
    }
    if (actual === "missing") continue
    if (actual !== kind) {
      refused.push(`regenerated output ${JSON.stringify(path)} ${mismatch} (expected ${kind})`)
      continue
    }
    admitted.add(join(root, path))
  }
  if (refused.length > 0) throw new Error(`${refused.join("; ")}; worktree kept`)
  return admitted
}

/** Outputs derived from the checkout's existing setup contract, never its ignore patterns. */
function generatedWorktreeOutputs(
  worktreePath: string,
  options: WorktreeSetupOptions,
): { generated: string[]; packages: string[] } {
  // Hooks install into Git administration; no arbitrary checkout folder is disposable.
  const generated: string[] = []
  const packages = listWorkspacePackages(worktreePath)
  if (options.install !== false) {
    const plan = dependencyInstallPlan(worktreePath)
    if (plan !== null || packages.some((pkg) => Boolean(workspacePackageName(pkg)))) {
      generated.push(join(worktreePath, "node_modules"))
    }
    for (const pkg of packages) {
      if (plan !== null) generated.push(join(pkg, "node_modules"))
      if (hasDistBuild(pkg)) generated.push(join(pkg, "dist"))
    }
  }
  if (options.direnv !== false && existsSync(join(worktreePath, ".envrc"))) {
    generated.push(join(worktreePath, ".direnv"))
  }
  return { generated, packages }
}

async function ignoredStatusPaths(repository: string, directory?: string): Promise<string[]> {
  // The outer inventory must see ignored paths even when the user's status
  // hides untracked files. Expand ignored subtrees only when scoped to one.
  const untracked = directory === undefined ? "normal" : "all"
  const scope = directory === undefined ? [] : ["--", `:(top,literal)${directory}`]
  const status =
    await $`git -C ${repository} --no-optional-locks -c status.renames=false status --ignored --porcelain=v1 -z --ignore-submodules=all --untracked-files=${untracked} ${scope}`.quiet()
  return status.stdout
    .toString()
    .split("\0")
    .filter((entry) => entry.startsWith("!! "))
    .map((entry) => entry.slice(3))
}

/** Refuse ignored payload whose disposability the checkout or recreated base cannot prove. */
async function assertIgnoredContent(
  worktreePath: string,
  options: WorktreeSetupOptions,
  verb: "Remove" | "Reset",
  base: string | undefined,
  regenerates: ResolvedRegeneratedOutputs,
  excludedSubmodules: readonly string[] = [],
  admitOnly = false,
): Promise<RemovalInspection> {
  const exact = regenerates.exact.map(({ path }) => join(worktreePath, path))
  const admittedExact = admittedRegeneratedLeaves(worktreePath, regenerates.exact, "has an unexpected kind")
  const inspection = await poolWorktreeMechanics(worktreePath).inspectRemoval(worktreePath, { excludedSubmodules })
  if (admitOnly) {
    // The read-only answer to "what did you classify?": every included component
    // gets a line, so an uninitialized one is visible before the refusal, not as
    // one bare path in an error (30529).
    for (const entry of inspection.consultedRepositories) {
      if (entry.path === ".") continue
      info(`${entry.path}: initialized; contents classified for ignored payload`)
    }
    for (const path of inspection.uninitializedSubmodules) {
      info(`${path}: uninitialized and holds nothing; nothing to classify`)
    }
    for (const entry of inspection.notCompared.filter((candidate) => candidate.reason === "excluded")) {
      info(`${entry.path}: excluded; not compared`)
    }
  }
  const incomplete = inspection.notCompared.filter((entry) => entry.reason !== "excluded")
  if (incomplete.length > 0) {
    throw new Error(
      `${verb} cannot proceed with incomplete removal inspection: ${incomplete
        .map((entry) => `${entry.path} (${entry.reason}): ${entry.message}`)
        .join("; ")}; no worktree was changed`,
    )
  }
  // An uninitialized checkout whose directory is absent or empty holds nothing, so
  // there is no ignored content to classify and nothing to refuse (30563). git-super
  // reports those here and reports a directory that exists WITH contents as its own
  // submodule problem, whose per-owner init command names the cure before this layer
  // runs -- one implementation of that cure, not two.
  const repositories = inspection.consultedRepositories.map((entry) => entry.root)
  const ignored: Array<{ repository: string; paths: string[] }> = []
  for (const repository of repositories) {
    const paths = await ignoredStatusPaths(repository)
    if (paths.length > 0) ignored.push({ repository, paths })
  }
  if (ignored.length === 0) return inspection

  const { generated, packages } = generatedWorktreeOutputs(worktreePath, options)
  // The generated set comes from THIS checkout's own setup contract -- its
  // package.json and package dirs -- never from the recreate base. Direct
  // removal preserves those current inputs, so only reset compares a base, and
  // a drift there is no evidence about the outputs this checkout's own setup
  // produced (29302).
  if (base !== undefined && generated.length > 0) {
    const inputs = [
      "package.json",
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      ".envrc",
      ...packages.map((pkg) => relative(worktreePath, pkg)),
      // A root Git diff cannot descend through a gitlink. Include the
      // containing submodule so its selected commit and working dirt count.
      ...repositories
        .slice(1)
        .filter((repository) => packages.some((pkg) => pkg === repository || pkg.startsWith(repository + "/")))
        .map((repository) => relative(worktreePath, repository)),
    ]
    inputs.push(...excludedSubmodules.map((path) => `:(exclude,literal)${path}`))
    const sameSetup = await $`git -C ${worktreePath} --no-optional-locks diff --quiet ${base} -- ${inputs}`
      .nothrow()
      .quiet()
    if (sameSetup.exitCode > 1) {
      throw new Error(
        `${verb} cannot compare setup inputs in ${worktreePath}: ${sameSetup.stderr.toString()}; no worktree was changed`,
      )
    }
    // 29302: a drifted setup declaration says this slot is OLD, not that its own setup-derived output is
    // authored payload. node_modules, dist and .direnv are what the checkout's declared setup produced, and a
    // setup output is disposable on exactly that basis -- whether or not the recreate base would produce the
    // same paths again: a package this slot carries and the base does not is the base's own removal, not
    // evidence that this checkout's output was authored. So a changed declaration no longer DISCARDS those
    // outputs; it names the old setup-derived outputs it treats as disposable instead. Ignored content that is
    // NOT setup output (authored payload) still has no proof and blocks below, named alone.
    if (sameSetup.exitCode !== 0) {
      info(
        `${verb} setup declaration differs from ${base}; this old checkout's setup-derived install/build outputs are treated as disposable:`,
      )
      for (const output of generated) info(`  disposable: ${relative(worktreePath, output)}`)
    }
  }
  // The composing caller proves these independently of the vendor's setup/base.
  generated.push(...regenerates.recursive)
  const callerPaths = [...regenerates.recursive, ...exact]
  const regeneratedPath = (repository: string, path: string, expanded = false): boolean => {
    const absolute = resolve(repository, path)
    if (exact.some((output) => absolute === output || absolute.startsWith(output + sep))) {
      return !path.endsWith("/") && admittedExact.has(absolute)
    }
    return expanded
      ? !path.endsWith("/") && generated.includes(absolute)
      : generated.some((output) => absolute === output || absolute.startsWith(output + sep))
  }
  const blocked: string[] = []
  for (const { repository, paths } of ignored) {
    const payload: string[] = []
    for (const path of paths) {
      const absolute = resolve(repository, path)
      if (regeneratedPath(repository, path)) continue
      if (path.endsWith("/") && callerPaths.some((output) => output.startsWith(absolute + sep))) {
        // Git collapses ignored directories. Inspect just this directory and
        // admit only the declared leaves, even if a leaf name is used as a directory.
        const leaves = await ignoredStatusPaths(repository, path)
        if (leaves.length > 0) {
          payload.push(...leaves.filter((leaf) => !regeneratedPath(repository, leaf, true)))
          continue
        }
      }
      payload.push(path)
    }
    if (payload.length > 0) blocked.push(`${repository}: ${payload.map((path) => JSON.stringify(path)).join(", ")}`)
  }
  if (blocked.length > 0) {
    throw new Error(
      `${verb} refuses ignored content not regenerated by its setup: ${blocked.join("; ")}. Move or delete the named payload deliberately; no worktree was changed`,
    )
  }
  return inspection
}

/**
 * Reset at the exact registered path, preserving dirty and ahead state before removal.
 * Refuses from inside the target, and refuses unproven ignored payload before preservation.
 * Without force, dirty or ahead state refuses; force saves it through removeWorktree's choke point.
 */
export async function resetWorktree(name: string, options: ResetOptions = {}): Promise<void> {
  assertValidWorktreeName(name)
  const {
    force = false,
    saveAheadAs,
    retargetOrigin = false,
    install = true,
    direnv = true,
    hooks = true,
    destination,
    admitOnly = false,
    regenerates,
  } = options

  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    throw new Error("Not in a git repository")
  }

  if (destination !== undefined && !isAbsolute(destination)) {
    throw new Error(`Reset destination must be absolute: ${destination}; no worktree was changed`)
  }
  const worktreePath =
    destination === undefined
      ? resolveWorktreeTargetPath(gitRoot, name, { poolRoot: resolvePoolRoot(gitRoot) })
      : resolve(destination)
  const regenerated = callerRegeneratedOutputs(worktreePath, regenerates)

  // Refuse to operate from inside the worktree being reset — the recreate
  // would leave the shell with a missing cwd.
  const cwd = process.cwd()
  if (cwd === worktreePath || cwd.startsWith(worktreePath + "/")) {
    throw new Error(`Refusing to reset worktree from inside it: ${worktreePath}. cd to the main repo first.`)
  }
  // Refuse to operate on the main repo itself.
  if (worktreePath === gitRoot) {
    throw new Error(`Refusing to reset main repo (${gitRoot}).`)
  }

  // Admission precedes preservation and teardown: a path existing on disk is
  // not proof that this repository owns exactly one registered checkout there.
  const registered = await getWorktrees(gitRoot)
  const primary = registered[0]
  if (primary === undefined) {
    throw new Error(`Reset cannot read registered worktrees in ${gitRoot}; no worktree was changed`)
  }
  if (resolve(primary.path) === worktreePath) {
    throw new Error(`Refusing to reset main repo (${primary.path}).`)
  }
  const matches = registered.filter((entry) => resolve(entry.path) === worktreePath)
  if (matches.length > 1) {
    throw new Error(
      `Reset target ${worktreePath} is ambiguous in ${gitRoot}: ${matches.length} registrations; no worktree was changed`,
    )
  }
  if (existsSync(worktreePath) && matches.length !== 1) {
    throw new Error(`Reset target ${worktreePath} is not registered in ${gitRoot}; no worktree was changed`)
  }

  // If the directory doesn't exist, just create it fresh — `reset` is
  // idempotent against a missing slot.
  if (!existsSync(worktreePath)) {
    if (admitOnly) return
    info(`Worktree ${name} does not exist — creating fresh`)
    await createWorktree(name, undefined, {
      install,
      direnv,
      hooks,
      destination,
      excludedSubmodules: options.excludedSubmodules,
    })
    return
  }

  const mainBase = await resolveCreateBase(gitRoot, undefined, false)
  const recreateBranch = defaultWorktreeBranch(name)
  const branchName = matches[0]?.branch
  const branchState = await worktreeBranchState(gitRoot, recreateBranch)
  const survivingBranch = branchState.branchExists && !(force && branchName === recreateBranch)
  const cutsNewBranch = cutsWorktreeBranch(
    isPoolBranch(name, recreateBranch),
    survivingBranch,
    branchState.remoteBranchExists,
  )
  let base = mainBase
  if (!cutsNewBranch && !(retargetOrigin && branchName === recreateBranch && !survivingBranch)) {
    const ref = survivingBranch ? `refs/heads/${recreateBranch}` : `refs/remotes/origin/${recreateBranch}`
    const tip = await $`git -C ${gitRoot} rev-parse --verify ${ref}^{commit}`.quiet()
    base = tip.stdout.toString().trim()
  }
  const inspection = await assertIgnoredContent(
    worktreePath,
    { install, direnv, hooks },
    "Reset",
    base,
    regenerated,
    options.excludedSubmodules,
    admitOnly,
  )

  // Drift check (skipped under --force).
  if (!force) {
    const status = await getWorktreeStatus(worktreePath, { excludedSubmodules: options.excludedSubmodules })
    if (status.dirty) {
      throw new Error(
        `Worktree ${name} has uncommitted changes (${status.changes.length} file(s)). ` +
          `Use --force to preserve them to wip/<slot>-preserve-* and recreate, or commit/save first.`,
      )
    }
    const aheadResult = await safeExec($`cd ${worktreePath} && git rev-list --count ${mainBase}..HEAD 2>/dev/null`)
    const ahead = parseInt(aheadResult.stdout.trim(), 10) || 0
    if (ahead > 0) {
      throw new Error(
        `Worktree ${name} is ${ahead} commit(s) ahead of origin/main. ` +
          `Use --force to preserve them to wip/<slot>-preserve-* and recreate, or push/save first.`,
      )
    }
  }

  if (admitOnly) {
    for (const entry of inspection.notCompared) info(`${entry.path}: skipped by declaration; ${entry.message}`)
    return
  }

  // Preservation is UNIFIED into removeWorktree's preserve-first choke point
  // below (dirty working tree + submodule dirt + ahead commits, all captured to
  // a durable `wip/…` ref before the destructive remove). `saveAheadAs` is now
  // just the ref-naming label — it flows through as `preserveLabel`, so the
  // classic `wip/<slug>` name still lands. There is no separate discard path.

  // Once all admission gates pass, publish the observed main tip to the same
  // tracking ref a normal create fetch updates. Refusal above changes no refs.
  if (process.env[PREPARED_BASE_SHA_ENV] === undefined) {
    await $`git -C ${gitRoot} update-ref refs/remotes/origin/main ${mainBase}`.quiet()
  }

  // Remove the worktree. Under --force, delete only the branch being recreated
  // so it cannot reuse a stale ref. A distinct author branch is not a recreate
  // input: preserve it for its owner's archive-first retirement after success.
  info(`Resetting worktree ${name}...`)
  await removeWorktreeWithAdmission(
    worktreePath,
    {
      force: true,
      deleteBranch: force && branchName === recreateBranch,
      preserveLabel: saveAheadAs ?? `${name}-preserve-${preserveStamp()}`,
      regenerates,
      excludedSubmodules: options.excludedSubmodules,
    },
    { setup: { install, direnv, hooks }, base },
  )

  // Retarget origin/<branch> to origin/main if requested. Done AFTER remove
  // so the worktree's own ref doesn't get yanked out from under git's
  // worktree bookkeeping; done BEFORE create so the recreate picks up the
  // retargeted remote tracking branch. No-op when origin/<branch> doesn't exist.
  if (retargetOrigin && branchName && branchName !== "HEAD") {
    const remoteExists = await safeExec(
      $`cd ${gitRoot} && git show-ref --verify refs/remotes/origin/${branchName} 2>/dev/null`,
    )
    if (remoteExists.exitCode === 0) {
      info(`Retargeting origin/${branchName} to origin/main...`)
      const pushResult = await safeExec(
        $`cd ${gitRoot} && git push --force-with-lease=refs/heads/${branchName} origin ${mainBase}:refs/heads/${branchName}`,
      )
      if (pushResult.exitCode !== 0) {
        throw new Error(
          `Failed to retarget origin/${branchName}: ${pushResult.stdout || "force-with-lease rejected — refetch and retry"}`,
        )
      }
      success(`origin/${branchName} now tracks origin/main`)
    }
  }

  // Recreate. allowDirty: true because main-repo state is the caller's
  // problem, not the reset's — reset is about restoring the slot, not
  // cleaning the workspace.
  await createWorktree(name, undefined, {
    install,
    direnv,
    hooks,
    allowDirty: true,
    destination,
    excludedSubmodules: options.excludedSubmodules,
    ...(cutsNewBranch ? { base } : {}),
  })

  success(`Worktree ${name} reset`)
}

function formatBranchColor(wt: { branch: string; isDetached: boolean }): string {
  if (wt.branch === "main" || wt.branch === "master") return GREEN + wt.branch + RESET
  if (wt.isDetached) return RED + wt.branch + RESET
  return BLUE + wt.branch + RESET
}

async function printWorktreeEntry(
  wt: { path: string; branch: string; isDetached: boolean },
  gitRoot: string,
  detailed: boolean,
): Promise<void> {
  const name = basename(wt.path)
  const isMain = wt.path === gitRoot
  const status = await getWorktreeStatus(wt.path)
  const dirty = status.dirty ? YELLOW + "*" + RESET : ""
  const branchColor = formatBranchColor(wt)

  if (!detailed) {
    const marker = isMain ? CYAN + " (main)" + RESET : ""
    console.log(`  ${name.padEnd(25)} ${branchColor}${dirty}${marker}`)
    return
  }

  let submoduleDirty = ""
  const submodules = getSubmodulePaths(wt.path)
  for (const submodule of submodules) {
    const subPath = join(wt.path, submodule)
    if (!existsSync(join(subPath, ".git"))) continue
    const subStatus = await getWorktreeStatus(subPath)
    if (subStatus.dirty) {
      submoduleDirty = YELLOW + " (submodule changes)" + RESET
      break
    }
  }

  console.log(`${name.padEnd(30)} ${branchColor}${dirty}${submoduleDirty}`)
  console.log(DIM + `  ${wt.path}` + RESET)

  if (status.dirty) {
    for (const change of status.changes.slice(0, 5)) {
      console.log(DIM + `    ${change}` + RESET)
    }
    if (status.changes.length > 5) {
      console.log(DIM + `    ... and ${status.changes.length - 5} more` + RESET)
    }
  }

  // Per-submodule HEAD SHAs — shows divergence across worktrees
  if (submodules.length > 0) {
    const heads = await getSubmoduleHeads(wt.path)
    const modulesDir = isMain ? undefined : await getWorktreeModulesDir(gitRoot, name)
    const isolated = modulesDir && existsSync(modulesDir)
    const isoMarker = isMain ? "" : isolated ? GREEN + " [isolated]" + RESET : YELLOW + " [shared]" + RESET
    console.log(DIM + "  submodules" + RESET + isoMarker)
    for (const sub of submodules) {
      const sha = heads[sub]
      if (sha) {
        console.log(DIM + `    ${sub.padEnd(22)} ${sha}` + RESET)
      } else {
        console.log(DIM + `    ${sub.padEnd(22)} ` + RESET + YELLOW + "(not initialized)" + RESET)
      }
    }
  }
  console.log("")
}

export type ListWorktreesOptions = Readonly<{
  /** Machine-readable rows: name, path, branch, detached, primary, current. */
  json?: boolean
  /** Case-insensitive substring of the slot name or path. */
  name?: string
  /** Text rows to print before the cap line; defaults to DEFAULT_LIST_LIMIT. */
  limit?: number
}>

/**
 * Text mode prints at most this many slots. The pool reached 307 entries by
 * 2026-10-21, so every reader piped the whole list through grep and re-learned
 * the shape (30535): a bounded, filtered listing is the default surface.
 */
export const DEFAULT_LIST_LIMIT = 40

export async function listWorktrees(options: ListWorktreesOptions = {}): Promise<void> {
  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(1)
  }

  const worktrees = await getWorktrees(gitRoot)
  const needle = options.name?.toLowerCase()
  const matched =
    needle === undefined
      ? worktrees
      : worktrees.filter(
          (wt) => basename(wt.path).toLowerCase().includes(needle) || wt.path.toLowerCase().includes(needle),
        )

  if (options.json) {
    const currentDir = process.cwd()
    const rows = matched.map((wt) => ({
      name: basename(wt.path),
      path: wt.path,
      branch: wt.branch,
      detached: wt.isDetached,
      primary: wt.path === gitRoot,
      current: wt.path === currentDir || currentDir.startsWith(wt.path + "/"),
    }))
    console.log(JSON.stringify(rows, null, 2))
    return
  }

  const limit = options.limit ?? DEFAULT_LIST_LIMIT
  const shown = matched.slice(0, limit)

  console.log(CYAN + "Git Worktrees" + RESET)
  console.log("")

  for (const wt of shown) {
    await printWorktreeEntry(wt, gitRoot, true)
  }

  console.log("")
  console.log(DIM + `${matched.length} worktree(s)` + RESET)
  if (shown.length < matched.length) {
    // Stderr, not stdout: `bun worktree list | grep <slot>` must still find a
    // slot past the cap, and the notice must survive that pipe (30535).
    console.error(
      DIM + `showing ${shown.length} of ${matched.length}; narrow with --name <substring> or read --json` + RESET,
    )
  }
}

export async function showDefaultInfo(): Promise<void> {
  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(1)
  }

  const repoName = basename(gitRoot)
  const currentDir = process.cwd()
  const submodules = getSubmodulePaths(gitRoot)

  console.log(CYAN + BOLD + "Git Worktrees" + RESET)
  console.log(DIM + `Repository: ${repoName}` + RESET)
  if (submodules.length > 0) {
    console.log(
      DIM +
        `Submodules: ${submodules.length} (${submodules.slice(0, 3).join(", ")}${submodules.length > 3 ? "..." : ""})` +
        RESET,
    )
  }
  console.log("")

  const worktrees = await getWorktrees(gitRoot)
  const parentDir = dirname(gitRoot)

  // Tree view
  console.log(BOLD + "Worktrees" + RESET)
  console.log(parentDir + "/")

  for (let i = 0; i < worktrees.length; i++) {
    const wt = worktrees[i]
    if (!wt) continue
    // Parent-relative display keeps contained-pool slots honest (e.g.
    // `hh/.worktrees/hh-wt3`), while sibling slots stay a bare basename.
    const name = wt.path.startsWith(parentDir + "/") ? relative(parentDir, wt.path) : wt.path
    const isMain = wt.path === gitRoot
    const isCurrent = wt.path === currentDir || currentDir.startsWith(wt.path + "/")
    const isLast = i === worktrees.length - 1

    // Check for changes
    const status = await getWorktreeStatus(wt.path)

    // Tree prefix (dim lines, white directory name)
    const prefix = DIM + (isLast ? "└── " : "├── ") + RESET

    // Format branch
    let branchColor
    if (wt.branch === "main" || wt.branch === "master") {
      branchColor = GREEN + wt.branch + RESET
    } else if (wt.isDetached) {
      branchColor = RED + wt.branch + RESET
    } else {
      branchColor = BLUE + wt.branch + RESET
    }

    // Format status
    let statusStr = ""
    if (status.dirty) {
      statusStr = YELLOW + ` (${status.changes.length} changes)` + RESET
    }

    // Markers
    const currentMarker = isCurrent ? CYAN + " ◀" + RESET : ""
    const mainMarker = isMain ? DIM + " (primary)" + RESET : ""

    console.log(`${prefix}${name.padEnd(24)} ${branchColor}${statusStr}${currentMarker}${mainMarker}`)
  }

  console.log("")
  console.log(DIM + `${worktrees.length} worktree(s)` + RESET)

  // Usage section
  console.log("")
  console.log(BOLD + "Why this tool?" + RESET)
  console.log(DIM + "  Bare 'git worktree add' doesn't handle:" + RESET)
  console.log(DIM + "  • Submodules (need independent clones, not symlinks)" + RESET)
  console.log(DIM + "  • Dependencies (bun install / npm install)" + RESET)
  console.log(DIM + "  • Hooks (git hooks need reinstalling per worktree)" + RESET)
  console.log(DIM + "  • Direnv (needs 'direnv allow' per worktree)" + RESET)
  console.log(DIM + "  • Validation (uncommitted changes, unpushed submodules)" + RESET)

  console.log("")
  console.log(BOLD + "Commands" + RESET)
  const poolRoot = resolvePoolRoot(gitRoot)
  const slotBase = join(poolRoot, repoName)
  console.log(CYAN + "  bun worktree create <name>" + RESET)
  console.log(DIM + `     Create worktree at ${slotBase}-<name> on branch feat/<name>` + RESET)
  console.log(DIM + `     Example: bun worktree create bugfix  →  ${slotBase}-bugfix` + RESET)
  console.log(DIM + `     (pool root via git config worktree.poolRoot; resolve with: bun worktree path <name>)` + RESET)
  console.log("")
  console.log(CYAN + "  bun worktree create <name> <branch>" + RESET)
  console.log(DIM + "     Create worktree on specific branch" + RESET)
  console.log(DIM + "     Example: bun worktree create test main  →  track main branch" + RESET)
  console.log("")
  console.log(CYAN + "  bun worktree remove <name>" + RESET)
  console.log(DIM + "     Remove worktree (checks for uncommitted changes)" + RESET)
  console.log(
    DIM + "     Use --force to preserve dirt to wip/… then remove, --delete-branch to also delete branch" + RESET,
  )
  console.log("")
  console.log(CYAN + "  bun worktree list" + RESET)
  console.log(DIM + "     Show detailed status including file changes" + RESET)

  if (submodules.length > 0) {
    console.log("")
    console.log(BOLD + "Submodule handling" + RESET)
    console.log(DIM + "  Worktrees are created from the COMMITTED state, not working tree." + RESET)
    console.log(DIM + "  This ensures each worktree is an exact, reproducible copy." + RESET)
    console.log("")
    console.log(DIM + "  Before creating:" + RESET)
    console.log(DIM + "  • Fails if main repo has uncommitted changes" + RESET)
    console.log(DIM + "  • Fails if any submodule has uncommitted changes" + RESET)
    console.log(DIM + "  • Fails if submodule commits aren't pushed to remote" + RESET)
    console.log("")
    console.log(DIM + "  Each worktree gets isolated submodule refs and working files," + RESET)
    console.log(DIM + "  while immutable object history is borrowed from the main checkout." + RESET)
  }
}

function printHelp(): void {
  console.log(`
${BOLD}worktree${RESET} - Git worktree management with submodule support

${BOLD}USAGE${RESET}
  bun worktree                          Show worktrees and help
  bun worktree create <name> [branch]   Create worktree in the pool (see POOL ROOT)
  bun worktree create --branch <branch> Create worktree using branch as name
  bun worktree remove <name>            Remove worktree
  bun worktree reset <name> [--force]   Recreate worktree at origin/main (DCG-safe slot recovery)
  bun worktree preserve <name> [--json] [--check]
                                        Preserve a dirty or ahead slot; exit 0 preserved, 3 nothing to preserve
                                        --check: write nothing but may fast-forward origin/main to the live
                                        target (a fetch cache, hh #43474); exit 0 would preserve, 3 nothing to
                                        preserve, 4 a real preserve would refuse (its message on stderr). A check,
                                        not a promise.
  bun worktree path <name>              Print the resolved slot path (pool-aware)
  bun worktree list                     Detailed worktree status
  bun worktree gc                       Prune stale agent-isolation clones (.claude/worktrees/agent-*)

${BOLD}POOL ROOT${RESET}
  Slots are created under the pool root: <poolRoot>/<repo>-<name>.
  Default pool root is the repo's parent dir (sibling layout: ../<repo>-<name>).
  Configure a contained, git-ignored pool inside the repo with git config:
    git config worktree.poolRoot .worktrees    # → <repo>/.worktrees/<repo>-<name>
  A contained pool root MUST be git-ignored (create fails loud otherwise).
  Existing slots are found in both the configured pool and the legacy sibling
  location, so setting the config never orphans a live slot. Scripts and docs
  should resolve slot paths via \`bun worktree path <name>\`, not hardcode them.

  ${DIM}Nothing here discards work: a destructive step first preserves a dirty${RESET}
  ${DIM}or ahead slot to wip/<slot>-preserve-<UTCstamp> (submodule dirt too).${RESET}

${BOLD}CREATE OPTIONS${RESET}
  --exclude-submodule <path>  Leave a declared component unmaterialized (repeatable)
  --branch <name>   Use specific branch (also used as worktree name if no <name>)
  --base <ref>      Base a NEW branch/slot on <ref> instead of the default
                    fetch-then-origin/main (offline / deliberate escape hatch;
                    errors loud if the branch already exists)
  --destination <path>  Create at this exact absolute path instead of the pool
  --no-install      Skip dependency installation
  --no-direnv       Skip direnv allow
  --no-hooks        Skip hook installation
  --allow-dirty     Create despite uncommitted changes in the MAIN repo (they stay
                    in main; an ahead slot ref is refused before any reset)

${BOLD}REMOVE OPTIONS${RESET}
  --exclude-submodule <path>  Skip a declared empty component (repeatable)
  --admit           Read-only: check target, inputs/label, ignored content and dirt;
                    exit 0 admitted, 2 refused; no preservation or teardown
  --dry-run         Alias of --admit: the same read-only classification, no mutation
  --regenerates <json>  Caller outputs: relative paths or {path,kind:"file"|"symlink"} for exact leaves
  --delete-branch   Also delete the branch
  -f, --force       Remove despite uncommitted changes — preserves them to wip/… first

${BOLD}RESET OPTIONS${RESET}
  --exclude-submodule <path>  Skip a declared empty component (repeatable)
  --admit                Check admission only: exit 0 admitted, 2 refused; no mutation
  --dry-run              Alias of --admit: the same read-only classification, no mutation
  --regenerates <json>    Caller outputs: relative paths or {path,kind:"file"|"symlink"} for exact leaves
  -f, --force            Recreate despite dirt/ahead — PRESERVES to wip/… first (never discards)
                         Retains distinct author branches; recuts only the branch recreated
  --save-ahead-as <slug> Name the preserve ref wip/<slug> instead of wip/<slot>-preserve-<stamp>
  --retarget-origin      Force-push origin/<name> back to origin/main before recreate
  --no-install           Skip dependency install on recreate
  --no-direnv            Skip direnv allow on recreate
  --no-hooks             Skip hook install on recreate

${BOLD}LIST OPTIONS${RESET}
  --json                    Machine-readable rows: name, path, branch, detached, primary, current
  --name <substring>        Only slots whose name or path contains it (case-insensitive)
  --limit <n>               Text rows to print before the cap line (default ${DEFAULT_LIST_LIMIT})

${BOLD}GC OPTIONS${RESET}
  --root <dir>             Directory to scan (default: <gitRoot>/.claude/worktrees)
  --dry-run                Show what would be deleted, don't delete
  --min-age <hours>        Only delete clones older than this many hours (default 0)
  --include-unique-work    Compatibility no-op; unique work is always preserved

${BOLD}EXAMPLES${RESET}
  bun worktree create my-feature                           # New branch feat/my-feature
  bun worktree create bugfix fix/cursor-pos                # Specific branch
  bun worktree create --branch km-ila18-theme-inherit      # Branch as name
  bun worktree create test main                            # Track main branch
  bun worktree remove my-feature --delete-branch   # Remove and delete branch

${BOLD}HOW IT WORKS${RESET}
  Worktrees are created from COMMITTED state, not your working tree.
  A NEW branch (or pool slot) is cut from a freshly-fetched origin/main —
  never from local HEAD, which may be stale (worktree-base-origin-main);
  \`--base <ref>\` overrides. Existing branches keep their own tip.

  ${BOLD}Before creating, the tool validates:${RESET}
  1. No uncommitted changes in main repo
  2. No uncommitted changes in any submodule
  3. All submodule commits are pushed to remote

  If any check fails, you'll be prompted to commit first.
  Use --allow-dirty to bypass — those MAIN-repo changes stay in main; the new
  slot simply starts without them. Destructive ops on an EXISTING slot never
  discard: dirt + ahead commits (submodule dirt included) are preserved to
  wip/<slot>-preserve-<UTCstamp> first.

${BOLD}Submodule handling:${RESET}
  Each worktree gets independent submodule refs, config, and working files.
  Existing object history is borrowed from the matching main checkout before
  Git uses the remote, so different pins stay possible without full re-clones.

${BOLD}POST-CREATE SETUP${RESET}
  - Materializes submodules from matching local object stores (remote fallback)
  - Runs 'bun install' (or npm if no bun.lock)
  - Runs 'direnv allow' if .envrc present
  - Runs 'bun run prepare' for git hooks
`)
}

// ============================================
// Main CLI
// ============================================

/** Per-subcommand flag spec: which flags are legal, which take a value. */
interface SubcommandSpec {
  /** Max positional args (the name; create also takes an optional branch). */
  maxPositionals: number
  /** Flag → whether it consumes the next argv token as its value. */
  flags: Record<string, { value?: boolean }>
}

const SUBCOMMAND_SPECS: Record<string, SubcommandSpec> = {
  create: {
    maxPositionals: 2,
    flags: {
      "--exclude-submodule": { value: true },
      "--branch": { value: true },
      "--base": { value: true },
      "--destination": { value: true },
      "--no-install": {},
      "--no-direnv": {},
      "--no-hooks": {},
      "--allow-dirty": {},
    },
  },
  remove: {
    maxPositionals: 1,
    flags: {
      "--admit": {},
      "--dry-run": {},
      "--delete-branch": {},
      "--force": {},
      "-f": {},
      "--preserve-label": { value: true },
      "--regenerates": { value: true },
      "--exclude-submodule": { value: true },
      "--discard-attested": { value: true },
    },
  },
  rm: {
    maxPositionals: 1,
    flags: {
      "--admit": {},
      "--dry-run": {},
      "--delete-branch": {},
      "--force": {},
      "-f": {},
      "--preserve-label": { value: true },
      "--regenerates": { value: true },
      "--exclude-submodule": { value: true },
      "--discard-attested": { value: true },
    },
  },
  reset: {
    maxPositionals: 1,
    flags: {
      "--admit": {},
      "--dry-run": {},
      "--regenerates": { value: true },
      "--exclude-submodule": { value: true },
      "--force": {},
      "-f": {},
      "--save-ahead-as": { value: true },
      "--destination": { value: true },
      "--retarget-origin": {},
      "--no-install": {},
      "--no-direnv": {},
      "--no-hooks": {},
    },
  },
  preserve: { maxPositionals: 1, flags: { "--json": {}, "--check": {} } },
  path: { maxPositionals: 1, flags: {} },
  list: { maxPositionals: 0, flags: { "--json": {}, "--name": { value: true }, "--limit": { value: true } } },
  ls: { maxPositionals: 0, flags: { "--json": {}, "--name": { value: true }, "--limit": { value: true } } },
  audit: {
    maxPositionals: 0,
    flags: { "--json": {}, "--behind-threshold": { value: true }, "--stale-days": { value: true } },
  },
  gc: {
    maxPositionals: 0,
    flags: { "--root": { value: true }, "--dry-run": {}, "--min-age": { value: true }, "--include-unique-work": {} },
  },
}

/**
 * Create plan options: every toggle resolved; the base and exact destination stay optional —
 * An absent base means "fetch, then origin/main"; an absent destination keeps pool naming.
 */
export type CreatePlanOptions = Required<Omit<CreateOptions, "base" | "destination" | "excludedSubmodules">> &
  Pick<CreateOptions, "base" | "destination" | "excludedSubmodules">

export interface PreservePlanOptions {
  /** Machine receipt on stdout instead of the human line. */
  json?: boolean
  /** Validate only (33552): run every check before the first write, write nothing, exit by PRESERVE_* code. */
  check?: boolean
}

export type CliPlan =
  | { action: "help" }
  | { action: "default-info" }
  | { action: "usage-error"; message: string }
  | { action: "create"; name: string; branch: string | undefined; options: CreatePlanOptions }
  | { action: "remove"; name: string; options: RemoveOptions }
  | { action: "reset"; name: string; options: ResetOptions }
  | { action: "preserve"; name: string; options: PreservePlanOptions }
  | { action: "path"; name: string }
  | { action: "list"; options: ListWorktreesOptions }
  | { action: "audit"; options: AuditOptions }
  | { action: "gc"; options: GcOptions }

/**
 * Pure CLI planner. Guarantees: live commands treat `-h`/`--help` anywhere as
 * help, while retired commands refuse every spelling; a `-`-prefixed token can
 * never become a worktree name; unknown flags, missing flag values, and extra
 * positionals fail loud. This makes the
 * `bun worktree reset --help` → `<repo>---help` sprawl class (km bead
 * 20888-contained-worktree-pool) unrepresentable in a plan.
 */
export function planCliInvocation(argv: string[]): CliPlan {
  const command = argv[0]
  if (command === "merge") {
    return {
      action: "usage-error",
      message:
        "The worktree merge command was retired; push the branch and use the repository's authorized landing workflow.",
    }
  }
  if (argv.some((arg) => arg === "--help" || arg === "-h")) return { action: "help" }
  if (command === undefined) return { action: "default-info" }
  if (command === "help") return { action: "help" }

  const spec = SUBCOMMAND_SPECS[command]
  if (!spec) return { action: "usage-error", message: `Unknown command: ${command}` }

  const positionals: string[] = []
  const flags = new Set<string>()
  const values = new Map<string, string>()
  const excludedSubmodules: string[] = []
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    if (arg.startsWith("-")) {
      const flagSpec = spec.flags[arg]
      if (!flagSpec) return { action: "usage-error", message: `Unknown flag for ${command}: ${arg}` }
      if (flagSpec.value) {
        if (arg === "--regenerates" && values.has(arg)) {
          return { action: "usage-error", message: "--regenerates must be given once as one JSON array" }
        }
        const value = argv[i + 1]
        if (value === undefined || value.startsWith("-")) {
          return { action: "usage-error", message: `${arg} requires a value` }
        }
        if (arg === "--exclude-submodule") excludedSubmodules.push(value)
        else values.set(arg, value)
        i++
      } else {
        flags.add(arg)
      }
    } else {
      positionals.push(arg)
    }
  }
  if (positionals.length > spec.maxPositionals) {
    return {
      action: "usage-error",
      message: `Too many arguments for ${command}: ${positionals.slice(spec.maxPositionals).join(" ")}`,
    }
  }

  let regenerates: RegeneratedOutput[] | undefined
  const declaration = values.get("--regenerates")
  if (declaration !== undefined) {
    try {
      const parsed: unknown = JSON.parse(declaration)
      if (!Array.isArray(parsed) || !parsed.every(isRegeneratedOutput)) {
        return {
          action: "usage-error",
          message: "--regenerates requires a JSON array of relative paths or exact file/symlink entries",
        }
      }
      regenerates = parsed
    } catch (cause) {
      return {
        action: "usage-error",
        message: `--regenerates is malformed JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      }
    }
  }

  switch (command) {
    case "create": {
      const branchFromFlag = values.get("--branch")
      const name = positionals[0] ?? branchFromFlag
      if (!name) return { action: "usage-error", message: "Usage: bun worktree create <name> [--branch <branch>]" }
      return {
        action: "create",
        name,
        // Branch priority: --branch flag > positional > default (feat/<name>)
        branch: branchFromFlag ?? positionals[1],
        options: {
          install: !flags.has("--no-install"),
          ...(excludedSubmodules.length === 0 ? {} : { excludedSubmodules }),
          direnv: !flags.has("--no-direnv"),
          hooks: !flags.has("--no-hooks"),
          allowDirty: flags.has("--allow-dirty"),
          base: values.get("--base"),
          destination: values.get("--destination"),
        },
      }
    }
    case "remove":
    case "rm": {
      const name = positionals[0]
      if (!name) return { action: "usage-error", message: "Usage: bun worktree remove <name>" }
      const attested = values.get("--discard-attested")
      const attestedMatch = attested === undefined ? null : /^(\S+)@([0-9a-f]{40})$/u.exec(attested)
      if (attested !== undefined && attestedMatch === null) {
        return {
          action: "usage-error",
          message: `--discard-attested takes <branch>@<40-hex tip>, got ${attested}`,
        }
      }
      const discardAttested =
        attestedMatch === null ? undefined : { branch: attestedMatch[1] ?? "", tip: attestedMatch[2] ?? "" }
      return {
        action: "remove",
        name,
        options: {
          deleteBranch: flags.has("--delete-branch"),
          ...(excludedSubmodules.length === 0 ? {} : { excludedSubmodules }),
          ...(flags.has("--admit") || flags.has("--dry-run") ? { admitOnly: true } : {}),
          ...(regenerates === undefined ? {} : { regenerates }),
          force: flags.has("--force") || flags.has("-f"),
          // Optional ref-naming label; undefined → the default
          // `wip/<slot>-preserve-<UTCstamp>` name (mirrors reset's --save-ahead-as).
          preserveLabel: values.get("--preserve-label"),
          ...(discardAttested === undefined ? {} : { discardAttested }),
        },
      }
    }
    case "reset": {
      const name = positionals[0]
      if (!name) {
        return { action: "usage-error", message: "Usage: bun worktree reset <name> [--force] [--save-ahead-as <slug>]" }
      }
      return {
        action: "reset",
        name,
        options: {
          force: flags.has("--force") || flags.has("-f"),
          saveAheadAs: values.get("--save-ahead-as"),
          ...(excludedSubmodules.length === 0 ? {} : { excludedSubmodules }),
          ...(flags.has("--admit") || flags.has("--dry-run") ? { admitOnly: true } : {}),
          ...(regenerates === undefined ? {} : { regenerates }),
          ...(values.has("--destination") ? { destination: values.get("--destination") } : {}),
          retargetOrigin: flags.has("--retarget-origin"),
          install: !flags.has("--no-install"),
          direnv: !flags.has("--no-direnv"),
          hooks: !flags.has("--no-hooks"),
        },
      }
    }
    case "preserve": {
      const name = positionals[0]
      if (!name) return { action: "usage-error", message: "Usage: bun worktree preserve <name> [--json] [--check]" }
      return {
        action: "preserve",
        name,
        options: { json: flags.has("--json"), ...(flags.has("--check") ? { check: true } : {}) },
      }
    }
    case "path": {
      const name = positionals[0]
      if (!name) return { action: "usage-error", message: "Usage: bun worktree path <name>" }
      return { action: "path", name }
    }
    case "list":
    case "ls": {
      const limitRaw = values.get("--limit")
      const limit = limitRaw === undefined ? undefined : Number(limitRaw)
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return { action: "usage-error", message: "--limit must be a positive number" }
      }
      return {
        action: "list",
        options: {
          ...(flags.has("--json") ? { json: true } : {}),
          ...(values.get("--name") === undefined ? {} : { name: values.get("--name") }),
          ...(limit === undefined ? {} : { limit }),
        },
      }
    }
    case "audit": {
      let behindThreshold: number | undefined
      const behindRaw = values.get("--behind-threshold")
      if (behindRaw !== undefined) {
        behindThreshold = parseInt(behindRaw, 10)
        if (Number.isNaN(behindThreshold)) {
          return { action: "usage-error", message: "--behind-threshold must be a number" }
        }
      }
      let staleAgeDays: number | undefined
      const staleRaw = values.get("--stale-days")
      if (staleRaw !== undefined) {
        staleAgeDays = parseInt(staleRaw, 10)
        if (Number.isNaN(staleAgeDays)) return { action: "usage-error", message: "--stale-days must be a number" }
      }
      return { action: "audit", options: { json: flags.has("--json"), behindThreshold, staleAgeDays } }
    }
    case "gc": {
      let minAgeHours = 0
      const minAgeRaw = values.get("--min-age")
      if (minAgeRaw !== undefined) {
        minAgeHours = parseFloat(minAgeRaw)
        if (Number.isNaN(minAgeHours)) return { action: "usage-error", message: "--min-age must be a number (hours)" }
      }
      return {
        action: "gc",
        options: {
          root: values.get("--root"),
          dryRun: flags.has("--dry-run"),
          minAgeHours,
          includeUniqueWork: flags.has("--include-unique-work"),
        },
      }
    }
    default:
      return { action: "usage-error", message: `Unknown command: ${command}` }
  }
}

/** `preserve`'s "nothing preserved" ending: non-zero so a caller never reads a no-op as success. */
export const PRESERVE_NOTHING_EXIT = 3

/** `preserve --check`'s refusal (33552): a real preserve would refuse now; the message is the real run's. */
export const PRESERVE_REFUSED_EXIT = 4

/** The public preserve result's existing CLI receipt, shared with composing callers. */
export function preserveReceipt(slot: string, worktreePath: string, preserved: PreserveResult) {
  const reason = preserved.reason ?? (existsSync(worktreePath) ? "clean" : "no such worktree")
  return {
    schema: "bearly-worktree-preserve/1",
    slot,
    path: worktreePath,
    preserved: preserved.preserved,
    ...(preserved.checked === true ? { checked: true } : {}),
    reason,
    ref: preserved.ref ?? null,
    sha: preserved.sha ?? null,
    ...(preserved.index === undefined ? {} : { index: preserved.index }),
    submodules: preserved.submodules.map((entry) => ({
      path: entry.path,
      ref: entry.ref,
      sha: entry.sha,
      ...(entry.index === undefined ? {} : { index: entry.index }),
    })),
    // 29392: repositories shared main has no primary store for, skipped because they were clean on their recorded pin.
    skipped: (preserved.skipped ?? []).map((entry) => ({ path: entry.path, head: entry.head, reason: entry.reason })),
    // #44384: detached submodules whose commit a surviving named ref reaches, so no branch was written.
    ...(preserved.detached === undefined ? {} : { detached: preserved.detached }),
  }
}

/**
 * `preserve <slot>` — expose the ONE worktree preserve (preserveSlotState, the
 * choke point remove and reset already flow through) across the CLI boundary,
 * so a consumer outside this workspace (yrd's `env close --preserve`) reaches it
 * by subprocess instead of a workspace dependency. Never a second snapshot: the
 * verb is a thin argv-to-function mapping over preserveSlotState.
 *
 * `--json` prints a machine receipt (slot, whether anything was preserved, the
 * reason, the ref, the sha, each component's ref, and — when a path's staged
 * version diverged — the staged-index commit for the root and each component)
 * and nothing else on stdout — preserveSlotState's own loud print is suppressed
 * via `quiet`. The
 * verb exits PRESERVE_NOTHING_EXIT, with the reason on stderr, when it preserves
 * nothing, so a caller never mistakes a no-op for success.
 */
/**
 * The preserve verb's one outcome mapping, shared by this CLI and the km wrapper (33552). Without `check` it is the
 * real preserve: exit 0 preserved, PRESERVE_NOTHING_EXIT nothing to preserve, and a refusal throws as before. With
 * `check` it runs preserveSlotState's validateOnly: exit 0 would preserve (receipt `checked: true`, never
 * `preserved: true`), PRESERVE_NOTHING_EXIT nothing to preserve, PRESERVE_REFUSED_EXIT with the real message when a
 * real preserve would refuse now.
 */
export async function runPreserveVerb(
  worktreePath: string,
  slot: string,
  gitRoot: string,
  plan: PreservePlanOptions,
  opts: PreserveOptions = {},
): Promise<{ exit: number; receipt?: ReturnType<typeof preserveReceipt>; refusal?: string }> {
  let preserved: PreserveResult
  try {
    preserved = await preserveSlotState(worktreePath, slot, gitRoot, {
      ...opts,
      quiet: true,
      ...(plan.check === true ? { validateOnly: true } : {}),
    })
  } catch (caught) {
    if (plan.check !== true) throw caught
    return { exit: PRESERVE_REFUSED_EXIT, refusal: caught instanceof Error ? caught.message : String(caught) }
  }
  const receipt = preserveReceipt(slot, worktreePath, preserved)
  return { exit: preserved.preserved || preserved.checked === true ? 0 : PRESERVE_NOTHING_EXIT, receipt }
}

export async function preserveWorktreeState(name: string, options: PreservePlanOptions = {}): Promise<void> {
  const gitRoot = findGitRoot(process.cwd())
  if (!gitRoot) {
    error("Not in a git repository")
    process.exit(1)
  }
  const worktreePath = resolveWorktreeTargetPath(gitRoot, name, { poolRoot: resolvePoolRoot(gitRoot) })
  const slot = slotNameFromResolvedPath(gitRoot, worktreePath)
  const outcome = await runPreserveVerb(worktreePath, slot, gitRoot, options)
  if (outcome.receipt === undefined) {
    error(`worktree preserve --check: a real preserve of ${slot} would refuse: ${outcome.refusal}`)
    process.exit(outcome.exit)
  }
  const receipt = outcome.receipt
  if (options.json === true) console.log(JSON.stringify(receipt))
  else if (receipt.checked === true) success(`check passed: preserve would save ${receipt.reason} state of ${slot}`)
  else if (receipt.preserved) {
    success(
      `preserved ${receipt.reason} state of ${slot}: ${receipt.ref ?? "(no ref)"} (${(receipt.sha ?? "").slice(0, 12)})`,
    )
  }
  if (outcome.exit !== 0) {
    // Non-zero with the reason: the exit code alone must never say success for a no-op.
    error(`worktree preserve: nothing preserved in ${slot}: ${receipt.reason}`)
    process.exit(outcome.exit)
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const plan = planCliInvocation(argv)
  switch (plan.action) {
    case "help":
      printHelp()
      return
    case "default-info":
      await showDefaultInfo()
      return
    case "usage-error":
      error(plan.message)
      console.log(DIM + "Run `bun worktree --help` for usage." + RESET)
      process.exit(
        ["reset", "remove", "rm"].includes(argv[0] ?? "") && (argv.includes("--admit") || argv.includes("--dry-run"))
          ? 2
          : 1,
      )
      break
    case "path": {
      const gitRoot = findGitRoot(process.cwd())
      if (!gitRoot) {
        error("Not in a git repository")
        process.exit(1)
      }
      console.log(resolveWorktreeTargetPath(gitRoot, plan.name, { poolRoot: resolvePoolRoot(gitRoot) }))
      return
    }
    case "create":
      await createWorktree(plan.name, plan.branch, plan.options)
      return
    case "remove":
      try {
        await removeWorktree(plan.name, plan.options)
      } catch (e) {
        error(e instanceof Error ? e.message : String(e))
        process.exit(plan.options.admitOnly ? 2 : 1)
      }
      return
    case "reset":
      try {
        await resetWorktree(plan.name, plan.options)
      } catch (e) {
        error(e instanceof Error ? e.message : String(e))
        process.exit(plan.options.admitOnly ? 2 : 1)
      }
      return
    case "preserve":
      await preserveWorktreeState(plan.name, plan.options)
      return
    case "list":
      await listWorktrees(plan.options)
      return
    case "audit": {
      const findings = await auditWorktrees(plan.options)
      // Exit 1 if any error-severity findings (CI-friendly).
      if (findings.some((f) => f.severity === "error")) process.exit(1)
      return
    }
    case "gc":
      await gcAgentClones(plan.options)
      // A census read the kernel never answers keeps the runtime alive; the result is written, so exit (hh 26990).
      process.exit(process.exitCode ?? 0)
  }
}

if (import.meta.main) {
  void main()
}
