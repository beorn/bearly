/** Provider credentials come only from launch environment or an explicit file. */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  currentSeat,
  safeCurrentSeat,
  declaredHabitatEnvFile,
  ensureProviderKeysLoaded,
  missingApiKeyError,
  parseEnvFile,
  getLoadedEnvFile,
  getEnvLoadFailure,
} from "../src/lib/env-preflight"
import { readProviderAvailability } from "../src/lib/provider-availability"

function git(args: string[], cwd: string): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  ).trim()
}

/** A throwaway repo with one commit. */
function scratchRepo(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `env-preflight-${label}-`))
  git(["init", "-q", "."], dir)
  writeFileSync(join(dir, "seed.txt"), "seed\n")
  git(["add", "."], dir)
  git(["commit", "-qm", "init"], dir)
  return dir
}

/** Clear every provider credential so "no env file loaded" is reachable. */
function clearProviderKeys(): Record<string, string> {
  const saved: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (name.endsWith("_API_KEY") && value !== undefined) {
      saved[name] = value
      delete process.env[name]
    }
  }
  return saved
}

let saved: Record<string, string> = {}
const seatVariables = [
  "SEAT",
  "TENT_SEAT",
  "TRIBE_NAME",
  "HAB_ENV_FILE",
  "HH_CONTAINER_ROOT",
  "LLM_NO_ENV_AUTOLOAD",
  "DATABASE_URL",
] as const
let savedSeatVariables: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = clearProviderKeys()
  // Seat cases declare their own identity; inherited managed-seat values conflict with those fixtures.
  savedSeatVariables = Object.fromEntries(seatVariables.map((name) => [name, process.env[name]]))
  for (const name of seatVariables) delete process.env[name]
  ensureProviderKeysLoaded(process.cwd(), { reset: true })
})

afterEach(() => {
  ensureProviderKeysLoaded(process.cwd(), { reset: true })
  clearProviderKeys()
  for (const [name, value] of Object.entries(saved)) process.env[name] = value
  for (const name of seatVariables) {
    const value = savedSeatVariables[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe("missingApiKeyError", () => {
  it("does not infer file provenance from an inherited provider key", () => {
    process.env.OPENAI_API_KEY = "synthetic-inherited"
    const message = missingApiKeyError("OPENROUTER_API_KEY").message
    expect(message).toContain("OPENROUTER_API_KEY not set")
    expect(message).toContain("launch environment")
    expect(message).toContain("HAB_ENV_FILE")
    expect(message).not.toContain("an env file did load")
    expect(message).not.toContain("misspelled")
  })

  it("never discovers cwd, ancestor, main-checkout or habitat env files", () => {
    const root = scratchRepo("explicit-only")
    const worktree = join(root, "worktree")
    git(["worktree", "add", "-q", "--detach", worktree], root)
    const cwd = join(worktree, "consumer")
    mkdirSync(cwd)
    for (const dir of [root, worktree, cwd]) {
      writeFileSync(join(dir, ".env"), "OPENROUTER_API_KEY=synthetic-forbidden\n")
    }
    writeFileSync(join(root, "hh.hab.tsx"), "// synthetic habitat marker\n")
    process.env.HH_CONTAINER_ROOT = root
    expect(declaredHabitatEnvFile(cwd)).toBe("no env file declared")
    expect(ensureProviderKeysLoaded(cwd)).toBe(false)
    expect(getLoadedEnvFile()).toBeNull()
    expect(getEnvLoadFailure()).toBeNull()
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined()
    const message = missingApiKeyError("OPENROUTER_API_KEY", cwd).message
    expect(message).toContain("HAB_ENV_FILE")
    expect(message).not.toContain(root)
    expect(message).not.toMatch(/direnv|main checkout|\.envrc|loaded no env file/)
  })

  it("keeps the greppable `<VAR> not set` prefix in every branch", () => {
    const dir = mkdtempSync(join(tmpdir(), "env-preflight-prefix-"))

    expect(missingApiKeyError("XAI_API_KEY", dir).message.startsWith("XAI_API_KEY not set")).toBe(true)

    process.env.OPENAI_API_KEY = "sk-test-openai"
    expect(missingApiKeyError("XAI_API_KEY", dir).message.startsWith("XAI_API_KEY not set")).toBe(true)
  })

  it("names the current seat and declared env file in missingApiKeyError", () => {
    const dir = mkdtempSync(join(tmpdir(), "env-preflight-seat-"))
    process.env.SEAT = "@dev/4"
    process.env.HAB_ENV_FILE = join(dir, "declared-llm")
    try {
      const message = missingApiKeyError("OPENROUTER_API_KEY", dir).message
      expect(message).toContain("for seat @dev/4")
      expect(message).toContain(join(dir, "declared-llm"))
    } finally {
      delete process.env.SEAT
    }
  })

  it("folds seat conflict into missingApiKeyError when declared seat sources disagree", () => {
    const dir = mkdtempSync(join(tmpdir(), "env-preflight-conflict-"))
    const savedSeat = process.env.SEAT
    const savedTentSeat = process.env.TENT_SEAT
    try {
      process.env.SEAT = "@dev/9"
      process.env.TENT_SEAT = "@dev/5"

      // Must not throw synchronously; instead returns an Error containing BOTH facts:
      // 1. The missing key check (e.g. OPENAI_API_KEY not set)
      // 2. The seat conflict details
      const err = missingApiKeyError("OPENAI_API_KEY", dir)
      expect(err.message).toContain("OPENAI_API_KEY not set")
      expect(err.message).toContain("declared seat sources disagree")
      expect(err.message).toContain('SEAT="@dev/9"')
      expect(err.message).toContain('TENT_SEAT="@dev/5"')
    } finally {
      if (savedSeat !== undefined) process.env.SEAT = savedSeat
      else delete process.env.SEAT
      if (savedTentSeat !== undefined) process.env.TENT_SEAT = savedTentSeat
      else delete process.env.TENT_SEAT
    }
  })

  it("parses .env content accurately", () => {
    const content = `
# Comment line
OPENROUTER_API_KEY=sk-or-v1-test
export OPENAI_API_KEY="sk-proj-test"
XAI_API_KEY='xai-test' # inline comment
UNQUOTED=val # trailing comment
QUOTED_HASH="value with # hash inside quotes"
`
    const parsed = parseEnvFile(content)
    expect(parsed.OPENROUTER_API_KEY).toBe("sk-or-v1-test")
    expect(parsed.OPENAI_API_KEY).toBe("sk-proj-test")
    expect(parsed.XAI_API_KEY).toBe("xai-test")
    expect(parsed.UNQUOTED).toBe("val")
    expect(parsed.QUOTED_HASH).toBe("value with # hash inside quotes")
  })

  it("resolves current seat from SEAT, TENT_SEAT, TRIBE_NAME, or returns none declared", () => {
    const savedSeat = process.env.SEAT
    const savedTentSeat = process.env.TENT_SEAT
    const savedTribeName = process.env.TRIBE_NAME
    try {
      process.env.SEAT = "@dev/9"
      expect(currentSeat()).toBe("@dev/9")

      delete process.env.SEAT
      process.env.TENT_SEAT = "@dev/5"
      expect(currentSeat()).toBe("@dev/5")

      delete process.env.TENT_SEAT
      process.env.TRIBE_NAME = "@dev/review-adhoc5"
      expect(currentSeat()).toBe("@dev/review-adhoc5")

      delete process.env.TRIBE_NAME
      expect(currentSeat()).toBe("seat: none declared")
    } finally {
      if (savedSeat !== undefined) process.env.SEAT = savedSeat
      else delete process.env.SEAT
      if (savedTentSeat !== undefined) process.env.TENT_SEAT = savedTentSeat
      else delete process.env.TENT_SEAT
      if (savedTribeName !== undefined) process.env.TRIBE_NAME = savedTribeName
      else delete process.env.TRIBE_NAME
    }
  })

  it("refuses by name when declared seat sources disagree", () => {
    const savedSeat = process.env.SEAT
    const savedTentSeat = process.env.TENT_SEAT
    const savedTribeName = process.env.TRIBE_NAME
    try {
      process.env.SEAT = "@dev/9"
      process.env.TENT_SEAT = "@dev/5"
      expect(() => currentSeat()).toThrow('declared seat sources disagree: SEAT="@dev/9", TENT_SEAT="@dev/5"')

      process.env.TRIBE_NAME = "@dev/review-adhoc5"
      expect(() => currentSeat()).toThrow(
        'declared seat sources disagree: SEAT="@dev/9", TENT_SEAT="@dev/5", TRIBE_NAME="@dev/review-adhoc5"',
      )
    } finally {
      if (savedSeat !== undefined) process.env.SEAT = savedSeat
      else delete process.env.SEAT
      if (savedTentSeat !== undefined) process.env.TENT_SEAT = savedTentSeat
      else delete process.env.TENT_SEAT
      if (savedTribeName !== undefined) process.env.TRIBE_NAME = savedTribeName
      else delete process.env.TRIBE_NAME
    }
  })

  it("accepts multiple declared seat sources when they agree", () => {
    const savedSeat = process.env.SEAT
    const savedTentSeat = process.env.TENT_SEAT
    const savedTribeName = process.env.TRIBE_NAME
    try {
      process.env.SEAT = "@dev/8"
      process.env.TENT_SEAT = "@dev/8"
      process.env.TRIBE_NAME = "@dev/8"
      expect(currentSeat()).toBe("@dev/8")
    } finally {
      if (savedSeat !== undefined) process.env.SEAT = savedSeat
      else delete process.env.SEAT
      if (savedTentSeat !== undefined) process.env.TENT_SEAT = savedTentSeat
      else delete process.env.TENT_SEAT
      if (savedTribeName !== undefined) process.env.TRIBE_NAME = savedTribeName
      else delete process.env.TRIBE_NAME
    }
  })

  it("safeCurrentSeat returns resolved seat when valid and conflict string on disagreement", () => {
    const savedSeat = process.env.SEAT
    const savedTentSeat = process.env.TENT_SEAT
    try {
      process.env.SEAT = "@dev/8"
      delete process.env.TENT_SEAT
      expect(safeCurrentSeat()).toBe("@dev/8")

      process.env.TENT_SEAT = "@dev/3"
      expect(safeCurrentSeat()).toBe('<conflict: declared seat sources disagree: SEAT="@dev/8", TENT_SEAT="@dev/3">')
    } finally {
      if (savedSeat !== undefined) process.env.SEAT = savedSeat
      else delete process.env.SEAT
      if (savedTentSeat !== undefined) process.env.TENT_SEAT = savedTentSeat
      else delete process.env.TENT_SEAT
    }
  })

  it("loads unset provider keys from declared habitat .env file into process.env, ignoring non-provider keys", () => {
    ensureProviderKeysLoaded(process.cwd(), { reset: true })
    delete process.env.OPENROUTER_API_KEY
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
    delete process.env.DATABASE_URL
    const habDir = mkdtempSync(join(tmpdir(), "env-preflight-hab-"))
    const envPath = join(habDir, ".env")
    writeFileSync(
      envPath,
      "OPENROUTER_API_KEY=sk-loaded-test\nOPENAI_API_KEY=synthetic-file\nGEMINI_API_KEY=gem-test\nDATABASE_URL=postgres://synthetic\n",
    )
    const savedHabEnv = process.env.HAB_ENV_FILE
    process.env.HAB_ENV_FILE = envPath
    process.env.LLM_NO_ENV_AUTOLOAD = "1"
    process.env.OPENAI_API_KEY = "synthetic-inherited"
    try {
      expect(process.env.OPENROUTER_API_KEY).toBeUndefined()
      expect(process.env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined()
      expect(process.env.DATABASE_URL).toBeUndefined()

      const loaded = ensureProviderKeysLoaded(habDir)
      expect(loaded).toBe(true)
      expect(process.env.OPENAI_API_KEY).toBe("synthetic-inherited")
      expect(process.env.OPENROUTER_API_KEY).toBe("sk-loaded-test")
      // GEMINI_API_KEY aliases to GOOGLE_GENERATIVE_AI_API_KEY
      expect(process.env.GOOGLE_GENERATIVE_AI_API_KEY).toBe("gem-test")
      // Non-provider keys must NOT be loaded into process.env
      expect(process.env.DATABASE_URL).toBeUndefined()
    } finally {
      ensureProviderKeysLoaded(process.cwd(), { reset: true })
      delete process.env.OPENROUTER_API_KEY
      delete process.env.GEMINI_API_KEY
      delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
      if (savedHabEnv !== undefined) process.env.HAB_ENV_FILE = savedHabEnv
      else delete process.env.HAB_ENV_FILE
    }
  })

  it.each(["missing", "directory"])("fails loudly and repeatedly for a %s declared file", (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "env-preflight-failure-"))
    const envPath = kind === "directory" ? dir : join(dir, "missing")
    process.env.HAB_ENV_FILE = envPath
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => ensureProviderKeysLoaded(dir)).toThrow(envPath)
    }
    expect(getLoadedEnvFile()).toBeNull()
    expect(getEnvLoadFailure()?.path).toBe(envPath)
    expect(missingApiKeyError("OPENROUTER_API_KEY", dir).message).toContain(envPath)
  })

  it("loads the explicit file before process credential availability, keeping injected env reads pure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "env-preflight-availability-"))
    const file = join(dir, "declared-llm")
    writeFileSync(file, "OPENROUTER_API_KEY=synthetic-availability\n")
    process.env.HAB_ENV_FILE = file
    const store = {
      pathFor: () => "synthetic-store",
      read: async () => ({ status: "absent" as const, path: "synthetic-store" }),
      write: async () => {},
    }
    const injected = await readProviderAvailability("openrouter", { store, now: 1, env: {} })
    expect(injected).toMatchObject({ status: "refusing", kind: "credential-missing" })
    expect(process.env.OPENROUTER_API_KEY).toBeUndefined()
    const implicit = await readProviderAvailability("openrouter", { store, now: 1 })
    expect(implicit).toMatchObject({ status: "unknown", source: "observation-store" })
    expect(process.env.OPENROUTER_API_KEY).toBe("synthetic-availability")
  })
})
