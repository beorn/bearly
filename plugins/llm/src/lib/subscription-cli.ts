/**
 * Subscription-backed CLI routes for OpenAI and Google second opinions.
 *
 * A seat with a ChatGPT-subscribed `codex` login (or an Antigravity `agy`
 * login) can answer an OpenAI / Gemini question WITHOUT any billing API key:
 * we shell out to the provider's own one-shot CLI and read its final message.
 * The CLI is preferred when present; the paid API-key route is the explicit
 * fallback (see `providers.ts` `isProviderRoutable`), and every dispatch names
 * which route ran, so a route is never switched silently.
 *
 * Route table (provider → CLI):
 *   openai → `codex exec`   (the codex CLI login — a ChatGPT subscription or
 *                            whatever provider the seat's CODEX_HOME names)
 *   google → `agy`          (Antigravity Ultra subscription)
 *
 * Both CLIs are run with an EXPLICIT model (`codex exec -m …`, `agy --model …`)
 * so the answer is not quietly served by whatever model the CLI's own config
 * happens to name. The model that answered is reported on the response as
 * `servedBy`; a SKU the CLI cannot serve is refused by name BEFORE spawn, never
 * answered by a substitute.
 *
 * The CLIs own their own authentication (CODEX_HOME profile, agy OAuth). We
 * neither read nor require any `*_API_KEY`; a missing/expired CLI login is a
 * loud failure carrying the CLI's own stderr, never a silent fallback.
 *
 * Sandbox note: a codex second opinion runs as an AGENT with read-only sandbox
 * access to the seat's filesystem (unlike the API-key route, which sends only
 * the prompt). A question may therefore make it explore; the caller's leg
 * timeout bounds that.
 */

import { spawn, spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { safeRemoveSync } from "removely"
import { homedir, tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import type { Model, ModelResponse, Provider, ServedBy } from "./types"

export type SubscriptionCliId = "codex" | "agy"

interface SubscriptionCliSpec {
  /** Executable name resolved on PATH. */
  bin: string
  /** Name of the subscription the CLI spends, for loud error/report text. */
  subscription: string
}

const SPECS: Record<SubscriptionCliId, SubscriptionCliSpec> = {
  codex: { bin: "codex", subscription: "codex CLI login (ChatGPT subscription or the seat's CODEX_HOME provider)" },
  agy: { bin: "agy", subscription: "Antigravity Ultra subscription (agy)" },
}

/** Which provider a subscription CLI can answer for. */
const ROUTE_BY_PROVIDER: Partial<Record<Provider, SubscriptionCliId>> = {
  openai: "codex",
  google: "agy",
}

/**
 * Antigravity model used for every Gemini SKU routed through the subscription.
 * The operator selected Argon-high for second opinions (bead 29140). agy 1.5.21
 * (2026-12-01) retired the Argon family: `agy models` lists gemini-4-neon,
 * -carbon and -hydrogen, and `--model gemini-4-argon-high` is refused as not a
 * known model. Neon-high keeps the selected high tier and answered a one-word
 * prompt in 13 s. A Gemini SKU routed over the subscription is served by it and
 * the substitution is named on stderr.
 */
const AGY_SUBSCRIPTION_MODEL = "gemini-4-neon-high"

/**
 * Declared map: the plugin OpenAI SKU a caller selected → the codex model slug
 * handed to `codex exec -m`, and the reasoning effort handed as
 * `-c model_reasoning_effort=`.
 *
 * Codex answers from ITS OWN catalog, so a SKU the plugin can select is not
 * necessarily one codex serves. Without an explicit `-m`, codex silently
 * answers with ~/.codex/config.toml's model while the envelope records the
 * requested SKU — the silent substitution this module exists to prevent. Each
 * row below names a codex model codex's catalog lists (the union of
 * `codex models` and the migration table), and the requested SKU stays the
 * SLOT's identity while `servedBy.model` reports who answered.
 *
 * The SKUs here are exactly those the plugin's mode table (types.ts
 * `BEST_MODELS`) selects for openai: default/deep/debate use gpt-5.4, pro uses
 * gpt-5.4-pro, quick uses the cheap OpenAI id (#45953: gpt-5-nano was shut). A SKU with no row is REFUSED by name
 * before spawn (see {@link resolveSubscriptionRoute}), never answered by a
 * substitute. `gpt-5.5` is codex's current OpenAI workhorse (codex migrates it
 * to gpt-5.6-sol); the rows map each plugin SKU to it explicitly rather than
 * letting codex guess. Effort is part of the identity too (N3): without it the
 * stock profile's "high" would turn a quick `gpt-5-nano` call into a thinking
 * call, so pro tiers run high, the default tier medium, nano low.
 */
export interface CodexSubscriptionRow {
  /** The codex model slug passed as `-m`. */
  model: string
  /** Reasoning effort passed as `-c model_reasoning_effort=<effort>`. */
  effort: "low" | "medium" | "high"
}

/**
 * The codex slug a ChatGPT login serves (37260). It is NOT `gpt-5.5`: an authenticated ChatGPT account refuses that slug
 * outright ("The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account"), while the same profile
 * answers on `gpt-6.2-sol`. The requested SKU stays the slot's identity; `servedBy.model` reports who answered.
 */
const CODEX_SUBSCRIPTION_ANSWER_MODEL = "gpt-6.2-sol"

export const CODEX_SUBSCRIPTION_MODEL: Record<string, CodexSubscriptionRow> = {
  "gpt-6.1-terra": { model: "gpt-6.1-terra", effort: "low" },
  "gpt-5.5": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "medium" },
  "gpt-5.5-pro": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "high" },
  "gpt-5.4": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "medium" },
  "gpt-5.4-pro": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "high" },
  "gpt-5.2-pro": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "high" },
  "gpt-5-nano": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "low" },
  "o3-pro": { model: CODEX_SUBSCRIPTION_ANSWER_MODEL, effort: "high" },
}

/** The codex row that serves a plugin OpenAI SKU, or undefined if none. */
export function codexSubscriptionRow(skuId: string): CodexSubscriptionRow | undefined {
  return CODEX_SUBSCRIPTION_MODEL[skuId]
}

/** The codex model slug that serves a plugin OpenAI SKU, or undefined if none. */
export function codexSubscriptionModel(skuId: string): string | undefined {
  return CODEX_SUBSCRIPTION_MODEL[skuId]?.model
}

/** The CLI that answers for a provider, or undefined when none applies. */
export function subscriptionCliFor(provider: Provider): SubscriptionCliId | undefined {
  return ROUTE_BY_PROVIDER[provider]
}

/**
 * Subscription routing is on by default. `LLM_SUBSCRIPTION_CLI=0` (or `false`)
 * forces every provider back onto its API-key route — the escape hatch for a
 * host where the CLI login is broken and the key route is the only one.
 */
export function subscriptionCliEnabled(): boolean {
  const value = process.env.LLM_SUBSCRIPTION_CLI
  return value !== "0" && value !== "false"
}

const onPathCache = new Map<string, boolean>()

/** True when `bin` is an executable on this process's PATH. Cached. */
export function cliOnPath(bin: string): boolean {
  const cached = onPathCache.get(bin)
  if (cached !== undefined) return cached
  const path = process.env.PATH ?? ""
  let found = false
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    try {
      accessSync(join(dir, bin), constants.X_OK)
      found = true
      break
    } catch (error) {
      // A missing path component or non-executable candidate does not answer this probe.
      // silent-fallback-allow: a missing or non-executable PATH candidate is the
      // expected miss of a lookup scan, not a swallowed failure.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES") throw error
    }
  }
  onPathCache.set(bin, found)
  return found
}

/** Clear the cached PATH probe. Test-only. */
export function resetSubscriptionCliProbe(): void {
  onPathCache.clear()
  codexProfileCache = undefined
}

/** True when this provider can be answered by its CLI right now. */
export function subscriptionCliAvailable(provider: Provider): boolean {
  if (!subscriptionCliEnabled()) return false
  const id = subscriptionCliFor(provider)
  if (id === undefined || !cliOnPath(SPECS[id].bin)) return false
  // The codex route exists only when the seat's profile is a ChatGPT login; a
  // profile that routes to a gateway is not the subscription (N1).
  if (id === "codex" && !codexProfile().subscription) return false
  return true
}

/**
 * Pure route decision: should `provider` be answered by its subscription CLI?
 *
 * SUBSCRIPTION-FIRST (operator, via @chief 2026-10-13): when the CLI is
 * available it wins, whether or not a billing API key exists — the whole point
 * is to spend the subscription, not the key. The key route runs only when the
 * CLI is absent, when an image attachment rules the text-only CLI out, or when
 * `LLM_SUBSCRIPTION_CLI=0` disables the route, and two model SHAPES are refused
 * outright so the decision names the key rather than promising a CLI that will
 * not answer: a deep-research SKU (its own SDK/web-search path, not a text
 * one-shot) and an OpenAI SKU with no `CODEX_SUBSCRIPTION_MODEL` row (codex
 * cannot serve it). Returns the CLI id or undefined; no I/O beyond the cached
 * PATH probe.
 */
export function resolveSubscriptionRoute(model: Model, context: { hasImage?: boolean }): SubscriptionCliId | undefined {
  if (!subscriptionCliEnabled()) return undefined
  if (context.hasImage) return undefined
  // Deep research uses its own Responses/Interactions path with web_search; the
  // subscription CLI is a plain text one-shot and cannot serve it.
  if (model.isDeepResearch) return undefined
  const id = subscriptionCliFor(model.provider)
  if (!id) return undefined
  // OpenAI SKUs are served only when codex has a declared model for them.
  if (id === "codex" && codexSubscriptionModel(model.modelId) === undefined) return undefined
  if (!subscriptionCliAvailable(model.provider)) return undefined
  return id
}

/**
 * The CODEX_HOME profile's routing, cached for the process. A profile with no
 * top-level `model_provider` uses the default OpenAI provider — the ChatGPT
 * subscription login. A profile whose `model_provider` names a gateway (e.g. a
 * LunaRoute profile) is NOT a ChatGPT login, so the codex route must report
 * itself unavailable rather than 401 at dispatch (N1).
 */
export type CodexLogin = "chatgpt" | "api-key" | "none" | "unknown"

export interface CodexProfile {
  /** Absolute path to the config.toml that decides the route. */
  path: string
  /** Top-level `model_provider`, when the profile names one. */
  modelProvider?: string
  /** What the CLI's own login status says about this profile (37260: an absent profile is not a login). */
  login: CodexLogin
  /** The CLI's first status line, for a loud refusal that names the profile. */
  loginDetail: string
  /** True when the profile is a plain ChatGPT (default-provider) login that the CLI reports as logged in. */
  subscription: boolean
}

/** How the profile's login status is read; injected in tests, the real CLI otherwise. */
export type CodexLoginStatusRunner = (home: string) => { status: number | null; stdout: string; stderr: string }

const defaultLoginStatus: CodexLoginStatusRunner = (home) => {
  const result = spawnSync("codex", ["login", "status"], {
    env: { ...process.env, CODEX_HOME: home },
    encoding: "utf8",
    timeout: 5000,
  })
  if (result.error) {
    // A host without the CLI cannot carry a ChatGPT login. That is a fact about the profile, named
    // in `loginDetail`, so only a binary that exists and cannot run is a failed probe.
    if ((result.error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: null, stdout: "", stderr: "codex is not on PATH" }
    }
    throw new Error(`codex login status in ${home} failed to run: ${result.error.message}`)
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

/** Classify the CLI's login status. Only an explicit ChatGPT login counts as the subscription (37260). */
export function codexLoginFromStatus(result: { status: number | null; stdout: string; stderr: string }): {
  login: CodexLogin
  detail: string
} {
  const text = `${result.stdout}\n${result.stderr}`.trim()
  const detail =
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "codex login status printed nothing"
  if (result.status !== 0) return { login: "none", detail }
  if (/chatgpt/iu.test(text)) return { login: "chatgpt", detail }
  if (/api[\s-]*key/iu.test(text)) return { login: "api-key", detail }
  return { login: "unknown", detail }
}

let codexProfileCache: CodexProfile | undefined

/** Read (and cache) the CODEX_HOME profile's routing decision, including whether the CLI is logged in. */
export function codexProfile(loginStatus: CodexLoginStatusRunner = defaultLoginStatus): CodexProfile {
  if (codexProfileCache) return codexProfileCache
  const home =
    process.env.CODEX_HOME && process.env.CODEX_HOME.length > 0 ? process.env.CODEX_HOME : join(homedir(), ".codex")
  const path = join(home, "config.toml")
  let modelProvider: string | undefined
  try {
    const text = readFileSync(path, "utf8")
    // Only the TOP-LEVEL section sets the route. A `model_provider` key inside
    // an inactive `[profiles.x]` table is not the active provider, so match the
    // text before the first table header (`[`) only (N1 fold-in).
    const boundary = text.search(/^[ \t]*\[/mu)
    const topLevel = boundary === -1 ? text : text.slice(0, boundary)
    const match = topLevel.match(/^\s*model_provider\s*=\s*"([^"]+)"/mu)
    if (match) modelProvider = match[1]
  } catch (error) {
    // Only an absent optional config uses the default OpenAI provider.
    // silent-fallback-allow: an absent optional codex config means codex uses its
    // default provider; the absence itself is what sets the route.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof Error) error.message += ` (reading ${path})`
      throw error
    }
  }
  const { login, detail } = codexLoginFromStatus(loginStatus(home))
  codexProfileCache = {
    path,
    ...(modelProvider === undefined ? {} : { modelProvider }),
    login,
    loginDetail: detail,
    subscription: modelProvider === undefined && login === "chatgpt",
  }
  return codexProfileCache
}

/**
 * Why the subscription route does NOT apply to `model` even though its CLI is
 * on PATH, or undefined when it does apply. Names the cause so the gate can
 * report it beside the missing key (N5) the same way the image note does.
 */
/**
 * Why the metered route for `model` would be a SILENT substitution (37260): the codex CLI is on PATH and has a declared
 * model for this OpenAI SKU, but the selected profile carries no ChatGPT login. Returning a string makes the dispatch
 * refuse before it spends an API key; a gateway profile and an unservable SKU stay on their own routes.
 */
export function codexNoLoginRefusal(model: Model): string | undefined {
  if (!subscriptionCliEnabled()) return undefined
  if (subscriptionCliFor(model.provider) !== "codex") return undefined
  if (codexSubscriptionModel(model.modelId) === undefined) return undefined
  if (!cliOnPath(SPECS.codex.bin)) return undefined
  const profile = codexProfile()
  if (profile.modelProvider !== undefined || profile.subscription) return undefined
  return `codex profile ${profile.path} has no ChatGPT login (${profile.loginDetail}); the metered OpenAI key is not spent in its place — log in there or set CODEX_HOME to an authorized codex profile`
}

export function subscriptionRouteNote(model: Model): string | undefined {
  const id = subscriptionCliFor(model.provider)
  if (id === undefined || !cliOnPath(SPECS[id].bin)) return undefined
  if (id === "codex") {
    const profile = codexProfile()
    if (profile.modelProvider !== undefined) {
      return `codex profile ${profile.path} routes to ${profile.modelProvider}, not a ChatGPT login`
    }
    if (!profile.subscription) {
      return `codex profile ${profile.path} has no ChatGPT login (${profile.loginDetail}); set CODEX_HOME to an authorized codex profile`
    }
    if (codexSubscriptionRow(model.modelId) === undefined) {
      return `codex has no declared model for OpenAI SKU ${model.modelId}`
    }
  }
  return undefined
}

export interface SubscriptionQueryOptions {
  question: string
  systemPrompt?: string
  onToken?: (token: string) => void
  abortSignal?: AbortSignal
}

interface CliRunResult {
  code: number | null
  stdout: string
  stderr: string
  aborted: boolean
}

/** Run a CLI to completion, feeding `prompt` on stdin; `cwd` is the one-shot's own scratch directory when given. */
function runCli(
  bin: string,
  args: string[],
  prompt: string,
  abortSignal?: AbortSignal,
  cwd?: string,
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], ...(cwd === undefined ? {} : { cwd }) })
    let stdout = ""
    let stderr = ""
    let aborted = false
    const onAbort = () => {
      aborted = true
      child.kill("SIGTERM")
    }
    if (abortSignal) {
      if (abortSignal.aborted) onAbort()
      else abortSignal.addEventListener("abort", onAbort, { once: true })
    }
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => reject(error))
    child.on("close", (code) => {
      abortSignal?.removeEventListener("abort", onAbort)
      resolve({ code, stdout, stderr, aborted })
    })
    child.stdin.on("error", () => {
      // The CLI may close stdin early; that surfaces through the exit code.
    })
    child.stdin.end(prompt)
  })
}

/** Compose the single prompt text handed to a CLI. */
function composePrompt(options: SubscriptionQueryOptions): string {
  const parts: string[] = []
  if (options.systemPrompt) parts.push(options.systemPrompt)
  parts.push(options.question)
  return parts.join("\n\n---\n\n")
}

interface CodexEvent {
  type?: string
  message?: string
  error?: { message?: string }
  /** Some codex versions name the model on thread.started / turn.started. */
  model?: string
  item?: { type?: string; text?: string }
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number }
}

interface CodexParse {
  text: string
  usage?: ModelResponse["usage"]
  failure?: string
  /** The model codex named as the one running, when its JSONL reports one. */
  model?: string
}

/** Parse `codex exec --json` JSONL: last agent_message is the answer. */
function parseCodexJsonl(jsonl: string): CodexParse {
  let text = ""
  let usage: ModelResponse["usage"]
  let failure: string | undefined
  let model: string | undefined
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event: CodexEvent
    try {
      event = JSON.parse(trimmed) as CodexEvent
    } catch {
      continue // Non-JSON chatter on stdout is not the answer; ignore.
    }
    if (event.type === "thread.started" || event.type === "turn.started") {
      if (typeof event.model === "string" && event.model) model = event.model
    } else if (event.type === "item.completed" && event.item?.type === "agent_message") {
      if (typeof event.item.text === "string") text = event.item.text
    } else if (event.type === "turn.completed" && event.usage) {
      const u = event.usage
      usage = {
        ...(u.input_tokens === undefined ? {} : { promptTokens: u.input_tokens }),
        ...(u.output_tokens === undefined ? {} : { completionTokens: u.output_tokens }),
        ...(u.cached_input_tokens === undefined
          ? {}
          : {
              classes: {
                ...(u.input_tokens === undefined ? {} : { input: u.input_tokens - u.cached_input_tokens }),
                ...(u.output_tokens === undefined ? {} : { output: u.output_tokens }),
                cache_read: u.cached_input_tokens,
              },
            }),
        raw: { ...u },
      }
    } else if (event.type === "error" && typeof event.message === "string") {
      failure = event.message
    } else if (event.type === "turn.failed") {
      failure = event.error?.message ?? "codex exec turn failed"
    }
  }
  return { text, usage, failure, model }
}

async function queryCodex(model: Model, options: SubscriptionQueryOptions): Promise<ModelResponse> {
  const startedAt = Date.now()
  const row = codexSubscriptionRow(model.modelId)
  if (row === undefined) {
    return {
      model,
      content: "",
      durationMs: Date.now() - startedAt,
      error: `no codex model is declared for OpenAI SKU ${model.modelId} (subscription route refused before spawn)`,
    }
  }
  const workdir = mkdtempSync(join(tmpdir(), "llm-codex-"))
  const lastMessageFile = join(workdir, "last-message.txt")
  try {
    const args = [
      "exec",
      "--json",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "--ephemeral",
      "--color",
      "never",
      "-C",
      workdir,
      "-m",
      row.model,
      "-c",
      `model_reasoning_effort=${row.effort}`,
      "-o",
      lastMessageFile,
    ]
    const run = await runCli(SPECS.codex.bin, args, composePrompt(options), options.abortSignal)
    const parsed = parseCodexJsonl(run.stdout)
    // `-o` is the authoritative final message; the JSONL mirror is the fallback.
    let content = parsed.text
    try {
      const written = readFileSync(lastMessageFile, "utf8")
      if (written.trim()) content = written
    } catch (error) {
      // Only an absent -o file (turn failed before any message) permits the JSONL answer.
      // silent-fallback-allow: an absent -o file only means the turn failed before writing
      // any message; the JSONL mirror already carries the answer.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (error instanceof Error) error.message += ` (reading ${lastMessageFile})`
        throw error
      }
    }
    if (run.aborted || run.code !== 0 || parsed.failure) {
      const detail = parsed.failure ?? run.stderr.trim().split("\n").slice(-3).join(" | ")
      return {
        model,
        content: "",
        durationMs: Date.now() - startedAt,
        error:
          `codex CLI (${SPECS.codex.subscription}) failed for ${model.displayName}` +
          `${run.aborted ? " (aborted)" : ` (exit ${run.code ?? "signal"})`}: ${detail || "no stderr"}`,
      }
    }
    if (!content.trim()) {
      return {
        model,
        content: "",
        durationMs: Date.now() - startedAt,
        error: `codex CLI (${SPECS.codex.subscription}) returned an empty answer for ${model.displayName}`,
      }
    }
    // codex's JSONL usually does not name the answering model; when it does
    // (thread.started/turn.started), prefer it over the slug we requested (N2).
    const servedBy: ServedBy = { route: "subscription-cli", cli: "codex", model: parsed.model ?? row.model }
    return { model, content, usage: parsed.usage, durationMs: Date.now() - startedAt, servedBy }
  } finally {
    safeRemoveSync(workdir, { within: tmpdir(), allowMissing: true })
  }
}

interface AgyResultEvent {
  event?: string
  /** `init` names the conversation agy persists for this run; `result` repeats the id (agy 1.3.5). */
  conversation_id?: string
  result?: {
    conversation_id?: string
    status?: string
    response?: string
    error?: string
    denied_actions?: { action: string; display_name?: string }[]
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }
  }
}

interface AgyParse {
  text: string
  deniedActions: string[]
  status?: string
  error?: string
  usage?: ModelResponse["usage"]
  /** The conversation agy persisted for this one-shot, from `init` or `result`; absent when neither named one. */
  conversationId?: string
}

/** Where agy persists every print-mode run (29475): the transcript `ag transcript` catalogs, and the conversation store. */
export function defaultAgyHome(): string {
  return join(homedir(), ".gemini", "antigravity-cli")
}

const AGY_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** The two artifacts a one-shot leaves that outlive it: the brain directory (its transcript) and the conversation db. */
export function agyConversationPaths(home: string, conversationId: string): { brain: string; conversation: string } {
  if (!AGY_CONVERSATION_ID.test(conversationId)) {
    throw new Error(`agy conversation id is not a UUID: ${JSON.stringify(conversationId)}`)
  }
  return {
    brain: join(home, "brain", conversationId),
    conversation: join(home, "conversations", `${conversationId}.db`),
  }
}

export type AgyOneShotCleanup = "removed" | "absent" | "no-conversation-id" | `failed: ${string}`

/**
 * A one-shot keeps no conversation (29475): agy offers no flag to skip persisting a print-mode run, so the caller
 * removes the conversation it created. Says what happened by name and never throws past the answer; the result
 * travels on `servedBy.oneShot` so a leftover is visible per call, not silent.
 */
export function removeAgyConversation(home: string, conversationId: string | undefined): AgyOneShotCleanup {
  if (conversationId === undefined) return "no-conversation-id"
  try {
    const paths = agyConversationPaths(home, conversationId)
    const present = [paths.brain, paths.conversation].filter((path) => existsSync(path))
    if (present.length === 0) return "absent"
    for (const path of present) safeRemoveSync(path, { within: home, allowedRoots: [home], allowMissing: true })
    return "removed"
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

const AGY_ERROR_PREFIX = "AGY_ERROR: "

/**
 * 34692: agy's quota failure, read from its `AGY_ERROR: {json}` stderr line. It returns
 * ", quota reached 429[, resets in <d>h<m>m<s>s]" when the line's own `status` and `error_code` fields say
 * RESOURCE_EXHAUSTED / 429, and "" otherwise. The reset is copied only when it matches the strict duration grammar, so
 * no free text leaves agy's output. Without this clause, an exhausted quota read as "a non-success status" (2026-11-17).
 * A missing or unparsable line adds nothing: the exit code still fails the call, loudly.
 */
export function agyQuotaClause(stderr: string): string {
  for (const line of stderr.split("\n")) {
    if (!line.startsWith(AGY_ERROR_PREFIX)) continue
    const fields = parseJsonObject(line.slice(AGY_ERROR_PREFIX.length))
    // The code is compared as a number, so a "429" string (a future agy shape) still names the quota.
    if (fields?.status !== "RESOURCE_EXHAUSTED" || Number(fields.error_code) !== 429) continue
    const reset =
      typeof fields.short_error === "string"
        ? /\bResets in ((?:\d{1,4}h)?(?:\d{1,2}m)?(?:\d{1,2}s)?)\.?$/u.exec(fields.short_error)?.[1]
        : undefined
    return `, quota reached 429${reset ? `, resets in ${reset}` : ""}`
  }
  return ""
}

/**
 * 37776: agy says it has no usable OAuth login in two shapes, both measured on agy 1.5.14 on 2026-11-22:
 *
 *   - no cached login: STDERR "Authentication required. Please visit the URL to log in: <url>", then a wait the
 *     caller's signal has to end (`--print-timeout` does not bound it);
 *   - a login that expired: STDERR "Error: authentication required. Run 'agy' to log in, then retry." and, on STDOUT,
 *     a result event with status ERROR and error "authentication failed or timed out", exit 1 in under a second.
 *
 * The first shape alone was not enough: recall's live run took the fast shape and still read "a non-success status".
 * Matched case-insensitively anywhere in the line, on STDERR and on the result event's own error, because "Error: "
 * prefixes it. A login is a fact about the route, so it is stated as one.
 */
const AGY_AUTH_REQUIRED = /authentication required\b/iu

/** True when agy's stderr says it needs a sign-in before it can answer. */
export function agyAuthRequired(stderr: string): boolean {
  return AGY_AUTH_REQUIRED.test(stderr)
}

/** One JSON object, or undefined when the text is not one (a value agy wrote, so its shape is never assumed). */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // silent-fallback-allow: an AGY_ERROR line that is not JSON names no quota, so no quota clause is added; the agy
    // failure it sits beside still fails the call loudly with its exit code and status.
    return undefined
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Parse `agy --input-format stream-json --output-format stream-json` NDJSON. */
function parseAgyStreamJson(ndjson: string): AgyParse {
  let text = ""
  let deniedActions: string[] = []
  let status: string | undefined
  let error: string | undefined
  let usage: ModelResponse["usage"]
  let conversationId: string | undefined
  for (const line of ndjson.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event: AgyResultEvent
    try {
      event = JSON.parse(trimmed) as AgyResultEvent
    } catch {
      continue // Non-JSON chatter (banners) is not the answer; ignore.
    }
    if (event.event === "init" && typeof event.conversation_id === "string") conversationId = event.conversation_id
    if (event.event !== "result" || !event.result) continue
    if (typeof event.result.conversation_id === "string") conversationId = event.result.conversation_id
    status = event.result.status
    text = event.result.response ?? ""
    deniedActions = (event.result.denied_actions ?? []).map(({ action, display_name }) =>
      display_name ? `${action} (${display_name})` : action,
    )
    error = event.result.error
    const u = event.result.usage
    if (u) {
      usage = {
        ...(u.input_tokens === undefined ? {} : { promptTokens: u.input_tokens }),
        ...(u.output_tokens === undefined ? {} : { completionTokens: u.output_tokens }),
        ...(u.total_tokens === undefined ? {} : { totalTokens: u.total_tokens }),
        raw: { ...u },
      }
    }
  }
  return { text, deniedActions, status, error, usage, ...(conversationId === undefined ? {} : { conversationId }) }
}

async function queryAgy(model: Model, options: SubscriptionQueryOptions): Promise<ModelResponse> {
  const startedAt = Date.now()
  const workdir = mkdtempSync(join(tmpdir(), "llm-agy-"))
  try {
    // Question-only one-shots have no workspace work to perform; keep their agent config inside this call's cwd.
    const agentDir = join(workdir, ".agents", "agents", "bearly-llm-text")
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(agentDir, "agent.md"),
      `---
name: bearly-llm-text
description: Answer a supplied question from its supplied context without workspace tools.
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: []
---
Answer the user question directly using the supplied context. If context is insufficient, say what is missing. Do not inspect files or invoke tools.
`,
    )
    // The prompt travels on STDIN via stream-json, NOT as a `-p <prompt>` argv
    // string: a single argv argument over MAX_ARG_STRLEN (131072 bytes on Linux)
    // dies with E2BIG, and a /pro context file is routinely larger. stream-json
    // also reports token usage, which `-p` does not.
    const args = [
      "--model",
      AGY_SUBSCRIPTION_MODEL,
      "--agent",
      "bearly-llm-text",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ]
    const input = `${JSON.stringify({
      event: "user",
      message: { role: "user", content: [{ type: "text", text: composePrompt(options) }] },
    })}\n`
    // The scratch workdir is the run's cwd (29475): agy records its cwd as the conversation's workspace, and a
    // one-shot has no business recording the caller's checkout as one.
    const run = await runCli(SPECS.agy.bin, args, input, options.abortSignal, workdir)
    const parsed = parseAgyStreamJson(run.stdout)
    // The one-shot keeps no conversation: remove what agy persisted for it, answer or error alike (29475). The
    // outcome is built here, before any return, so a failed run or an empty answer still reports it.
    const cleanup = removeAgyConversation(defaultAgyHome(), parsed.conversationId)
    const servedBy: ServedBy = {
      route: "subscription-cli",
      cli: "agy",
      model: AGY_SUBSCRIPTION_MODEL,
      oneShot: { conversationId: parsed.conversationId ?? null, cleanup },
    }
    const failedStatus = parsed.status !== undefined && parsed.status !== "SUCCESS"
    // Keep the provider's cause, without turning its permission-grant advice into our remedy.
    const detail = (parsed.error ?? run.stderr.trim().split("\n").slice(-3).join(" | "))
      .replace(/(?:Add an allow-rule|Alternatively, re-run with --dangerously-skip-permissions)[\s\S]*$/u, "")
      .trim()
    if (run.aborted || run.code !== 0 || failedStatus) {
      // 37776: name a missing login as a missing login. The generic branch renders agy's own wording only as
      // "a non-success status", so a route that cannot answer until someone signs in read as a broken tool. The
      // OAuth URL agy prints expires with that run, so the remedy names the action, never the URL.
      if (agyAuthRequired(run.stderr) || agyAuthRequired(parsed.error ?? "")) {
        return {
          model,
          content: "",
          durationMs: Date.now() - startedAt,
          error: `agy CLI (${SPECS.agy.subscription}) is not authenticated for ${model.displayName}: run agy in a terminal and complete the sign-in it prints`,
          servedBy,
        }
      }
      const exit = run.aborted
        ? " (aborted)"
        : ` (exit ${run.code ?? "signal"}${failedStatus ? `, status ${parsed.status}` : ""}${agyQuotaClause(run.stderr)})`
      return {
        model,
        content: "",
        durationMs: Date.now() - startedAt,
        error: `agy CLI (${SPECS.agy.subscription}) failed for ${model.displayName}${exit}: ${detail || "no stderr"}`,
        servedBy,
      }
    }
    const content = parsed.text.trim()
    if (!content) {
      const denial = parsed.deniedActions.length ? ` (denied: ${parsed.deniedActions.join(", ")})` : ""
      return {
        model,
        content: "",
        durationMs: Date.now() - startedAt,
        error: `agy CLI (${SPECS.agy.subscription}) returned an empty answer for ${model.displayName}${denial}${detail ? `: ${detail}` : ""}`,
        servedBy,
      }
    }
    return { model, content, usage: parsed.usage, durationMs: Date.now() - startedAt, servedBy }
  } finally {
    safeRemoveSync(workdir, { within: tmpdir(), allowMissing: true })
  }
}

/**
 * Answer `model` through its subscription CLI. The caller must have confirmed
 * {@link subscriptionCliAvailable}; this throws rather than falling back so a
 * broken route is loud, never a silent switch to another provider.
 */
export async function querySubscriptionCli(model: Model, options: SubscriptionQueryOptions): Promise<ModelResponse> {
  const id = subscriptionCliFor(model.provider)
  if (!id) {
    throw new Error(`No subscription CLI route for provider ${model.provider}`)
  }
  const response = id === "codex" ? await queryCodex(model, options) : await queryAgy(model, options)
  if (response.content && options.onToken) options.onToken(response.content)
  return response
}

/** Human-readable description of the route a dispatch took, for the loud route line. */
export function describeSubscriptionRoute(model: Model): string {
  const id = subscriptionCliFor(model.provider)
  if (!id) return "no subscription route"
  if (id === "codex") {
    const row = codexSubscriptionRow(model.modelId)
    const target = row ? `, model ${row.model} (effort ${row.effort})` : ""
    // Name the profile that decides the route, so a luna seat is visible.
    return `codex CLI one-shot (${SPECS.codex.subscription}); profile ${codexProfile().path}${target}`
  }
  return `agy CLI one-shot (${SPECS.agy.subscription}), model ${AGY_SUBSCRIPTION_MODEL}`
}
