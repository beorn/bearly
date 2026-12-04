/** Provider credentials come from the launch environment or an explicitly declared file. */

import { readFileSync } from "node:fs"

/**
 * Resolve current seat identity for loud error reporting.
 *
 * Takes identity from explicit launch environment (SEAT, TENT_SEAT, or TRIBE_NAME).
 * Identity is never inferred from cwd, worktree path, or decoded tokens.
 */
export function currentSeat(): string {
  const declared: Array<{ name: string; value: string }> = []
  if (process.env.SEAT) declared.push({ name: "SEAT", value: process.env.SEAT })
  if (process.env.TENT_SEAT) declared.push({ name: "TENT_SEAT", value: process.env.TENT_SEAT })
  if (process.env.TRIBE_NAME) declared.push({ name: "TRIBE_NAME", value: process.env.TRIBE_NAME })

  if (declared.length === 0) return "seat: none declared"

  const first = declared[0]
  if (!first) return "seat: none declared"
  const disagreement = declared.find((d) => d.value !== first.value)
  if (disagreement !== undefined) {
    const details = declared.map((d) => `${d.name}="${d.value}"`).join(", ")
    throw new Error(`declared seat sources disagree: ${details}`)
  }

  return first.value
}

/**
 * Safe wrapper around currentSeat() for error builders.
 *
 * When declared seat sources disagree, currentSeat() throws so that caller logic
 * cannot silently proceed with an ambiguous seat. But when constructing an error
 * message (e.g. missing API key or unavailable model), throwing aborts error construction
 * and replaces the primary missing-key/model error with the seat conflict.
 * safeCurrentSeat() catches the disagreement and folds it in as
 * `<conflict: declared seat sources disagree: ...>` so both facts appear in the error.
 */
export function safeCurrentSeat(): string {
  try {
    return currentSeat()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return `<conflict: ${msg}>`
  }
}

/**
 * Provider credentials managed by @bearly/llm.
 * Only these keys are loaded from declared env files into process.env.
 */
export const PROVIDER_KEY_NAMES: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "PERPLEXITY_API_KEY",
  "OPENROUTER_API_KEY",
])

/**
 * Parse standard KEY=VALUE lines from an .env file without external dependencies.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match || !match[1] || match[2] === undefined) continue
    const key = match[1]
    let val = match[2].trim()
    const doubleQuoted = val.match(/^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/)
    const singleQuoted = val.match(/^'([^']*)'(?:\s+#.*)?$/)
    if (doubleQuoted && doubleQuoted[1] !== undefined) {
      val = doubleQuoted[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\")
    } else if (singleQuoted && singleQuoted[1] !== undefined) {
      val = singleQuoted[1]
    } else {
      const commentIdx = val.indexOf(" #")
      if (commentIdx !== -1) {
        val = val.slice(0, commentIdx).trim()
      }
    }
    result[key] = val
  }
  return result
}

/** Name the declared file without discovering or inventing a path. */
export function declaredHabitatEnvFile(_cwd: string = process.cwd()): string {
  return process.env.HAB_ENV_FILE || "no env file declared"
}

let envLoaded = false
let loadedEnvFilePath: string | null = null
let envLoadFailure: { path: string; error: string } | null = null

export function getLoadedEnvFile(): string | null {
  return loadedEnvFilePath
}

export function getEnvLoadFailure(): { path: string; error: string } | null {
  return envLoadFailure
}

/**
 * Ensure provider credentials from the declared habitat env file are loaded
 * into process.env if they were not already present in the launch environment.
 */
export function ensureProviderKeysLoaded(
  _cwd: string = process.cwd(),
  options?: { reload?: boolean; reset?: boolean },
): boolean {
  if (options?.reload || options?.reset) {
    envLoaded = false
    loadedEnvFilePath = null
    envLoadFailure = null
    if (options?.reset) return false
  }
  if (envLoadFailure) {
    throw new Error(`Cannot load declared provider env file (${envLoadFailure.path}): ${envLoadFailure.error}`)
  }
  if (envLoaded) return true
  const target = process.env.HAB_ENV_FILE
  if (!target) return false

  let content: string
  try {
    content = readFileSync(target, "utf8")
  } catch (err) {
    envLoadFailure = { path: target, error: err instanceof Error ? err.message : String(err) }
    throw new Error(`Cannot load declared provider env file (${target}): ${envLoadFailure.error}`)
  }
  for (const [key, val] of Object.entries(parseEnvFile(content))) {
    if (PROVIDER_KEY_NAMES.has(key) && (process.env[key] === undefined || process.env[key] === "")) {
      process.env[key] = val
    }
  }
  if (process.env.GEMINI_API_KEY && !process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = process.env.GEMINI_API_KEY
  }
  loadedEnvFilePath = target
  envLoaded = true
  return true
}

/** Keep the greppable key prefix and report only observed credential provenance. */
export function missingApiKeyError(envVar: string, _cwd: string = process.cwd()): Error {
  const seat = safeCurrentSeat()
  const seatDesc = seat.startsWith("seat:") ? seat : `seat ${seat}`
  const failure = getEnvLoadFailure()
  if (failure) {
    return new Error(
      `${envVar} not set for ${seatDesc} — cannot load declared provider env file (${failure.path}): ${failure.error}.`,
    )
  }
  const file = getLoadedEnvFile() ?? process.env.HAB_ENV_FILE
  const source = file
    ? `Check the launch environment and declared provider env file (${file}).`
    : "No env file declared. Supply the key in this consumer's launch environment or set HAB_ENV_FILE to its provider env file."
  return new Error(`${envVar} not set for ${seatDesc}. ${source}`)
}
