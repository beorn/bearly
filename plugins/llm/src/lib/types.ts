/**
 * LLM types and schemas for multi-model research.
 *
 * The registry is split into two frozen tables:
 *
 *   1. SKUS (user-facing identity) — modelId, displayName, costTier, pricing,
 *      latency, isDeepResearch, reasoning config. Stable across provider API
 *      churn — our `gpt-5.4-pro` outlives OpenAI's `gpt-5-pro-2025-10-06`
 *      snapshots rolling forward.
 *
 *   2. PROVIDER_ENDPOINTS (dispatch contract) — { provider, apiModelId,
 *      capabilities }. Capabilities (webSearch, backgroundApi, vision,
 *      deepResearch) replace `provider === "openai"` magic strings in the
 *      routing layer — adding a new provider with the same capabilities
 *      doesn't require editing dispatch logic.
 *
 * Public surface:
 *   - getSku(id)              → SkuConfig | undefined
 *   - getEndpoint(id)         → ProviderEndpoint | undefined
 *   - getModel(id)            → Model | undefined  (legacy facade; SKU + endpoint flattened)
 *   - MODELS                  → readonly Model[]  (legacy view; do not mutate)
 *
 * Pricing is overlaid at process start by `applyCachedPricing()` — the SKU
 * defaults are frozen, the cache provides current values without mutating
 * the source-of-truth array.
 */

import { z } from "zod"
import { resolveCost, type ModelRates } from "./cost.ts"
import type {
  ProviderAvailabilityFact,
  ProviderAvailabilityStatus,
  ProviderRefusalKind,
} from "./provider-availability.ts"

// ============================================================================
// Provider identifiers
// ============================================================================

export const ProviderSchema = z.enum(["openai", "anthropic", "google", "xai", "perplexity", "ollama", "openrouter"])
export type Provider = z.infer<typeof ProviderSchema>

// ============================================================================
// SKU — user-facing model identity (stable across provider API churn)
// ============================================================================

/** Reasoning-model knobs. See SkuConfig.reasoning JSDoc for field semantics.
 *
 *  NOTE: `openaiEffort` and `anthropicBudget` are SOFT-DEPRECATED — prefer the
 *  typed-union `reasoningParam` on the ProviderEndpoint (see below). They are
 *  still honored by `queryModel` for back-compat: when the endpoint omits
 *  `reasoningParam`, the legacy SKU fields drive `providerOptions`. When both
 *  are set, `reasoningParam` wins. */
export const ReasoningConfigSchema = z.object({
  // Max total output tokens (reasoning + content) the ENDPOINT will accept in
  // one completion. For OpenRouter SKUs this is `top_provider
  // .max_completion_tokens` from https://openrouter.ai/api/v1/models, read
  // 2026-09-11; it is a property of the route, not of our preferences, so
  // re-read it from there rather than estimating one.
  maxOutputTokens: z.number().optional(),
  // COMBINED context window (input + output) in tokens. Bounds how much room
  // is left for output after the prompt — never how large a completion the
  // endpoint accepts. Those are different limits and `computeMaxOutputTokens`
  // takes the MIN of both; setting only this one asks for the whole remaining
  // window on every call, which is bead 22972.
  contextWindow: z.number().optional(),
  /** @deprecated Set `reasoningParam: { kind: "openai-effort", defaultLevel: ... }`
   *  on the ProviderEndpoint instead. Kept for back-compat — still honored when
   *  the endpoint has no `reasoningParam`. */
  openaiEffort: z.enum(["low", "medium", "high"]).optional(),
  /** @deprecated Set `reasoningParam: { kind: "anthropic-budget", defaultTokens: ... }`
   *  on the ProviderEndpoint instead. Kept for back-compat — still honored when
   *  the endpoint has no `reasoningParam`. */
  anthropicBudget: z.number().optional(),
})
export type ReasoningConfig = z.infer<typeof ReasoningConfigSchema>

// ============================================================================
// Reasoning param — typed-union for provider-specific reasoning knobs
// ============================================================================

/** Provider-specific reasoning parameter declared at the ProviderEndpoint
 *  level. Each provider exposes a *fundamentally different* mechanism (tokens
 *  vs. effort vs. depth vs. boolean) with different pricing and latency
 *  profiles — squashing them into a generic "low | medium | high" loses the
 *  superpower. This typed union is the dispatch contract: routing reads
 *  `endpoint.reasoningParam.kind` instead of string-matching the provider name.
 *
 *  `defaultX` fields seed the per-call value when the caller doesn't override.
 *  The dispatch path in research.ts maps each kind to the correct
 *  `providerOptions` shape for the Vercel AI SDK. */
export const ReasoningParamSchema = z.discriminatedUnion("kind", [
  // OpenAI o-series + GPT-5.x reasoning models: `reasoning_effort` enum.
  z.object({
    kind: z.literal("openai-effort"),
    defaultLevel: z.enum(["low", "medium", "high"]).optional(),
  }),
  // Anthropic Claude 4.5+ extended thinking: `thinking.budget_tokens` (numeric).
  z.object({
    kind: z.literal("anthropic-budget"),
    defaultTokens: z.number().optional(),
  }),
  // Google Gemini "deep search" / depth knob — wired when the SDK exposes it.
  z.object({
    kind: z.literal("google-depth"),
    defaultMode: z.enum(["standard", "deep"]).optional(),
  }),
  // DeepSeek `<think>`-block toggle — boolean, no level.
  z.object({
    kind: z.literal("deepseek-thinking"),
    defaultEnabled: z.boolean().optional(),
  }),
])
export type ReasoningParam = z.infer<typeof ReasoningParamSchema>

export const SkuSchema = z.object({
  /** Internal alias used by the CLI and across the codebase. Stable across
   *  provider API churn — e.g. `gpt-5.4-pro` outlives OpenAI's
   *  `gpt-5-pro-2025-10-06` snapshot rolling forward. */
  modelId: z.string(),
  displayName: z.string(),
  isDeepResearch: z.boolean().default(false),
  costTier: z.enum(["local", "low", "medium", "high", "very-high"]),
  // Pricing per 1M tokens (USD). Defaults are frozen; runtime cache overlay
  // provides current values without mutating this array.
  inputPricePerM: z.number().optional(),
  outputPricePerM: z.number().optional(),
  // Typical response time
  typicalLatencyMs: z.number().optional(),
  /** Reasoning-model metadata. Thinking models burn tokens on chain-of-thought
   *  before emitting visible output — fields are composable (a model can declare
   *  both a cap AND an effort level). Absent field means the feature isn't
   *  used for this model. */
  reasoning: ReasoningConfigSchema.optional(),
})
export type SkuConfig = z.infer<typeof SkuSchema>

// ============================================================================
// Provider endpoint — how a SKU is dispatched and what it can do
// ============================================================================

/** Capabilities that drive routing decisions. Adding a new capability is a
 *  one-line schema change + a routing branch — never a name-match. */
export const CapabilitiesSchema = z.object({
  /** Routes through the OpenAI Responses API with `web_search_preview` for
   *  research-style queries. NOT a generic "model has web search" flag —
   *  Perplexity Sonar has internal web search but routes through plain
   *  `generateText`, so it stays false here. Adding a second provider that
   *  implements an analogous tool-based search route would extend this to
   *  a routing table; for now it's effectively "OpenAI Responses API". */
  webSearch: z.boolean().default(false),
  /** Supports background create + poll for recoverability. Routing:
   *  `askAndFinish` (and dual-pro) uses queryOpenAIBackground for these so a
   *  long Pro call survives SIGINT. Currently OpenAI-only — when other
   *  providers ship comparable mechanisms, the dispatch function selection
   *  becomes a per-endpoint table. */
  backgroundApi: z.boolean().default(false),
  /** Accepts image inputs (multimodal). */
  vision: z.boolean().default(false),
  /** Dedicated deep-research model (slow, heavy, expensive). Marks
   *  isDeepResearch SKUs that go through provider-specific deep-research
   *  dispatch (queryOpenAIDeepResearch / queryGeminiDeepResearch). */
  deepResearch: z.boolean().default(false),
})
export type Capabilities = z.infer<typeof CapabilitiesSchema>

export const ProviderEndpointSchema = z.object({
  provider: ProviderSchema,
  /** Override for the string sent to the provider API. When unset, the
   *  provider receives the SKU's `modelId`. Used for OpenAI Pro tiers where
   *  our internal alias (`gpt-5.4-pro`) doesn't match OpenAI's API ID
   *  (`gpt-5-pro` / `gpt-5-pro-2025-10-06`). */
  apiModelId: z.string().optional(),
  capabilities: CapabilitiesSchema,
  /** Provider-specific reasoning knob. Routing inspects `kind` instead of
   *  string-matching the provider name, so adding a new reasoning provider is
   *  a registry edit + a switch case — never a name match in dispatch. See
   *  `ReasoningParamSchema` for the union. */
  reasoningParam: ReasoningParamSchema.optional(),
})
export type ProviderEndpoint = z.infer<typeof ProviderEndpointSchema>

// ============================================================================
// Legacy facade — flattened SKU + endpoint, used by call sites that haven't
// migrated to capability-based dispatch yet.
// ============================================================================

/** Legacy `Model` shape. Composed from SkuConfig + ProviderEndpoint at
 *  registry-build time. New routing code should prefer `getEndpoint(id)` and
 *  inspect `endpoint.capabilities` directly — `provider` is preserved here so
 *  callers can migrate incrementally without a per-call `getEndpoint` lookup
 *  just to learn which provider dispatches a SKU. */
export const ModelSchema = SkuSchema.extend({
  provider: ProviderSchema,
})
export type Model = z.infer<typeof ModelSchema>

// ============================================================================
// Thinking levels (tiered cost/quality)
// ============================================================================

export const ThinkingLevelSchema = z.enum([
  "quick", // Level 1: Single fast model (~$0.01)
  "standard", // Level 2: Single strong model (~$0.10)
  "research", // Level 3: Single deep research model (~$2-5)
  "consensus", // Level 4: Multiple models + synthesis (~$1-3)
  "deep", // Level 5: All deep research models + consolidation (~$15-30)
])
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>

// ============================================================================
// Response & options schemas
// ============================================================================

const ModelResponseBaseSchema = z.object({
  model: ModelSchema,
  content: z.string(),
  /** Terminal facts reported by the provider, absent when the route cannot supply them. */
  finishReason: z.string().optional(),
  rawFinishReason: z.string().optional(),
  /** Output bound actually applied to this request, including context-limit corrections. */
  appliedMaxOutputTokens: z.number().optional(),
  responseId: z.string().optional(),
  reasoning: z.string().optional(),
  /** Validated stated API-key charge, independent of token-based estimates. */
  cost_usd: z.number().nonnegative().optional(),
  /** Replayed original facts do not establish a charge for this cache lookup. */
  cacheHit: z.boolean().optional(),
  citations: z
    .array(
      z.object({
        title: z.string().optional(),
        url: z.string(),
        snippet: z.string().optional(),
      }),
    )
    .optional(),
  usage: z
    .object({
      promptTokens: z.number().optional(),
      completionTokens: z.number().optional(),
      totalTokens: z.number().optional(),
      estimatedCost: z.number().optional(),
      /** Disjoint priced classes; reasoning is a subset of output. */
      classes: z.record(z.string(), z.number()).optional(),
      /** Original provider usage facts, including unsupported extras. */
      raw: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  durationMs: z.number(),
  error: z.string().optional(),
  /** Structured facts behind `error`, when a dispatch failure carried them
   *  (27038). The message names them as prose; these let a caller branch
   *  without parsing it. Absent when the provider supplied none. */
  failure: z
    .object({
      httpStatus: z.number().optional(),
      providerCode: z.string().optional(),
    })
    .optional(),
  /** Who actually answered, when it differs from the SKU's own provider API —
   *  today the subscription CLI routes (bead 29147). The SKU stays the slot's
   *  identity; this says which CLI and which CLI model produced the answer, so
   *  a CLI substitution is never silent. */
  servedBy: z
    .object({
      route: z.literal("subscription-cli"),
      cli: z.string(),
      model: z.string(),
      /** agy only (29475): the conversation agy persisted for this one-shot and what became of it —
       *  `removed` (brain directory and conversation db gone), `absent` (nothing to remove),
       *  `no-conversation-id` (the stream named none) or `failed: <why>`. A one-shot keeps no
       *  conversation; this says so per call instead of leaving a silent leftover. */
      oneShot: z.object({ conversationId: z.string().nullable(), cleanup: z.string() }).optional(),
    })
    .optional(),
  /** Rate-limit headers from this call (km-bearly.llm-quota-tracking).
   *  Captured opportunistically — `undefined` when the provider didn't
   *  ship `x-ratelimit-*` headers on the response. The CLI exposes this
   *  via the `--quota` flag on the JSON envelope; the runtime cache is
   *  updated unconditionally so `bun llm quota` always has fresh data. */
  quota: z
    .object({
      remainingRequests: z.number().optional(),
      requestsPerWindow: z.number().optional(),
      remainingTokens: z.number().optional(),
      tokensPerWindow: z.number().optional(),
      resetRequestsAt: z.string().optional(),
      resetTokensAt: z.string().optional(),
    })
    .optional(),
})
export const ModelResponseSchema = ModelResponseBaseSchema.extend({
  /** Physical provider calls, including failed SDK/context retries; original final facts remain above. */
  calls: z
    .array(
      ModelResponseBaseSchema.pick({ usage: true, cost_usd: true, error: true }).extend({
        model: ModelSchema.pick({ provider: true, modelId: true }),
        responseBody: z.string().optional(),
      }),
    )
    .optional(),
})
export type ModelResponse = z.infer<typeof ModelResponseSchema>
/** The `servedBy` shape's ONE home (bead 29147, N4): the zod schema above owns
 *  it, and every other module references this alias instead of restating the
 *  literal. */
export type ServedBy = NonNullable<ModelResponse["servedBy"]>

export const ConsensusResultSchema = z.object({
  level: ThinkingLevelSchema,
  question: z.string(),
  responses: z.array(ModelResponseSchema),
  synthesisResponse: ModelResponseSchema.optional(),
  synthesis: z.string().optional(),
  agreements: z.array(z.string()).optional(),
  disagreements: z.array(z.string()).optional(),
  confidence: z.number().min(0).max(1).optional(),
  cost_usd: z.number().nonnegative().optional(),
  cost_usd_reason: z.string().optional(),
  list_equivalent_usd: z.number().nonnegative().optional(),
  list_equivalent_reason: z.string().optional(),
  list_equivalent_basis: z.array(
    z.object({
      rateSource: z.enum(["litellm", "sku", "unrecorded"]),
      rateDate: z.string().optional(),
      matchedModelId: z.string().optional(),
    }),
  ),
  totalDurationMs: z.number(),
})
export type ConsensusResult = z.infer<typeof ConsensusResultSchema>

export const AskOptionsSchema = z.object({
  question: z.string(),
  level: ThinkingLevelSchema.default("standard"),
  models: z.array(z.string()).optional(),
  maxCost: z.number().default(5),
  stream: z.boolean().default(true),
  json: z.boolean().default(false),
})
export type AskOptions = z.infer<typeof AskOptionsSchema>

export const ResearchOptionsSchema = z.object({
  topic: z.string(),
  models: z.array(z.string()).optional(),
  maxCost: z.number().default(10),
  stream: z.boolean().default(true),
  json: z.boolean().default(false),
})
export type ResearchOptions = z.infer<typeof ResearchOptionsSchema>

export const ConsensusOptionsSchema = z.object({
  question: z.string(),
  models: z.array(z.string()).optional(),
  synthesize: z.boolean().default(true),
  maxCost: z.number().default(5),
  stream: z.boolean().default(true),
  json: z.boolean().default(false),
})
export type ConsensusOptions = z.infer<typeof ConsensusOptionsSchema>

export const CompareOptionsSchema = z.object({
  question: z.string(),
  models: z.array(z.string()).min(2),
  stream: z.boolean().default(true),
  json: z.boolean().default(false),
})
export type CompareOptions = z.infer<typeof CompareOptionsSchema>

// ============================================================================
// SKU registry — frozen, user-facing model identities
// ============================================================================

const SKUS_DATA: SkuConfig[] = [
  // OpenAI - GPT-6.1 series (2026-10-26)
  {
    modelId: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 1.0,
    outputPricePerM: 5.0,
    typicalLatencyMs: 5000,
  },
  // OpenAI - GPT-5.5 "Spud" series (announced 2026-04-23)
  {
    modelId: "gpt-5.5",
    displayName: "GPT-5.5",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 5.0,
    outputPricePerM: 30.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gpt-5.5-pro",
    displayName: "GPT-5.5 Pro",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 30.0,
    outputPricePerM: 180.0,
    // Pro tier "thinks" before responding. Empirically 5-15+ minutes on
    // complex review prompts (was claimed 15s — that was just the initial
    // API call, not end-to-end). Bumped so the cost-aware leaderboard
    // penalizes correctly and dispatch UX sets accurate expectations.
    typicalLatencyMs: 600000,
  },
  // OpenAI - GPT-5.4 series (2026-03-05)
  {
    modelId: "gpt-5.4",
    displayName: "GPT-5.4",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 2.5,
    outputPricePerM: 15.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gpt-5.4-pro",
    displayName: "GPT-5.4 Pro",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 25.0,
    outputPricePerM: 200.0,
    // See gpt-5.5-pro note above — Pro tier routinely takes 5-15+ minutes.
    typicalLatencyMs: 600000,
  },
  // OpenAI - GPT-5.3 series
  {
    modelId: "gpt-5.3-codex",
    displayName: "GPT-5.3 Codex",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 1.5,
    outputPricePerM: 12.0,
    typicalLatencyMs: 5000,
  },
  // OpenAI - GPT-5.2 series
  {
    modelId: "gpt-5.2",
    displayName: "GPT-5.2",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 1.75,
    outputPricePerM: 14.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gpt-5.2-pro",
    displayName: "GPT-5.2 Pro",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 21.0,
    outputPricePerM: 168.0,
    // Pro tier — see gpt-5.5-pro note above.
    typicalLatencyMs: 600000,
  },
  // OpenAI - GPT-5.1 series
  {
    modelId: "gpt-5.1-codex-max",
    displayName: "GPT-5.1 Codex Max",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 10.0,
    outputPricePerM: 40.0,
    typicalLatencyMs: 10000,
  },
  {
    modelId: "gpt-5.1-codex",
    displayName: "GPT-5.1 Codex",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 1.25,
    outputPricePerM: 10.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gpt-5.1-codex-mini",
    displayName: "GPT-5.1 Codex Mini",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 0.3,
    outputPricePerM: 1.2,
    typicalLatencyMs: 2000,
  },
  {
    modelId: "gpt-5",
    displayName: "GPT-5",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 1.25,
    outputPricePerM: 10.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gpt-5-codex",
    displayName: "GPT-5 Codex",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 1.25,
    outputPricePerM: 10.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gpt-5-mini",
    displayName: "GPT-5 Mini",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 0.25,
    outputPricePerM: 2.0,
    typicalLatencyMs: 2000,
  },
  {
    modelId: "gpt-5-nano",
    displayName: "GPT-5 Nano",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.1,
    outputPricePerM: 0.4,
    typicalLatencyMs: 1000,
  },
  // OpenAI - GPT-4 series
  {
    modelId: "gpt-4o-mini",
    displayName: "GPT-4o Mini",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.15,
    outputPricePerM: 0.6,
    typicalLatencyMs: 1500,
  },
  {
    modelId: "gpt-4o",
    displayName: "GPT-4o",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 2.5,
    outputPricePerM: 10.0,
    typicalLatencyMs: 3000,
  },
  {
    modelId: "gpt-4.1",
    displayName: "GPT-4.1",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 2.0,
    outputPricePerM: 8.0,
    typicalLatencyMs: 3000,
  },
  // OpenAI - O-series reasoning
  {
    modelId: "o3",
    displayName: "O3",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 2.0,
    outputPricePerM: 8.0,
    typicalLatencyMs: 10000,
    reasoning: { openaiEffort: "medium" },
  },
  {
    modelId: "o3-pro",
    displayName: "O3 Pro",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 10.0,
    outputPricePerM: 40.0,
    typicalLatencyMs: 20000,
    reasoning: { openaiEffort: "high", maxOutputTokens: 32768 },
  },
  {
    modelId: "o3-mini",
    displayName: "O3 Mini",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 0.55,
    outputPricePerM: 2.2,
    typicalLatencyMs: 3000,
    reasoning: { openaiEffort: "medium" },
  },
  {
    modelId: "o4-mini",
    displayName: "O4 Mini",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 1.1,
    outputPricePerM: 4.4,
    typicalLatencyMs: 3000,
    reasoning: { openaiEffort: "medium" },
  },
  // OpenAI - Deep Research
  {
    modelId: "o3-deep-research-2025-06-26",
    displayName: "O3 Deep Research",
    isDeepResearch: true,
    costTier: "very-high",
    inputPricePerM: 10.0,
    outputPricePerM: 40.0,
    typicalLatencyMs: 180000,
  },
  {
    modelId: "o4-mini-deep-research-2025-06-26",
    displayName: "O4 Mini Deep Research",
    isDeepResearch: true,
    costTier: "high",
    inputPricePerM: 2.0,
    outputPricePerM: 8.0,
    typicalLatencyMs: 60000,
  },

  // Anthropic - Claude Fable 5.2, the fleet's strongest critique model.
  // Served through OpenRouter, like every other leg on a host with no Anthropic
  // API key: the endpoint carries the provider's own id, which spells 5.2 with
  // a dot (`anthropic/claude-fable-5.2`), so the alias here is the fleet's
  // spelling and the endpoint is the API's.
  {
    modelId: "claude-fable-5-2",
    displayName: "Claude Fable 5.2",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 8.0,
    outputPricePerM: 40.0,
    typicalLatencyMs: 15000,
    // The route advertises a 1M window, so it needs the same two bounds every
    // other 1M route here carries: without maxOutputTokens the output budget
    // reads the window as the ceiling and asks for everything (22972).
    reasoning: { contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  },
  // Anthropic - Claude 4.6 series (latest)
  {
    modelId: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 15.0,
    outputPricePerM: 75.0,
    typicalLatencyMs: 15000,
    reasoning: { anthropicBudget: 16384 },
  },
  {
    modelId: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    typicalLatencyMs: 5000,
    reasoning: { anthropicBudget: 8192 },
  },
  // Anthropic - Claude 4.5 series
  {
    modelId: "claude-opus-4-5-20251101",
    displayName: "Claude Opus 4.5",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 15.0,
    outputPricePerM: 75.0,
    typicalLatencyMs: 15000,
  },
  {
    modelId: "claude-sonnet-4-5-20250929",
    displayName: "Claude Sonnet 4.5",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    typicalLatencyMs: 5000,
  },
  // Anthropic - Claude 4.1 / 4 series
  {
    modelId: "claude-opus-4-1-20250805",
    displayName: "Claude Opus 4.1",
    isDeepResearch: false,
    costTier: "very-high",
    inputPricePerM: 15.0,
    outputPricePerM: 75.0,
    typicalLatencyMs: 12000,
  },
  {
    modelId: "claude-opus-4-20250514",
    displayName: "Claude Opus 4",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 15.0,
    outputPricePerM: 75.0,
    typicalLatencyMs: 12000,
  },
  {
    modelId: "claude-sonnet-4-20250514",
    displayName: "Claude Sonnet 4",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    typicalLatencyMs: 4000,
  },
  // Anthropic - Claude Haiku
  {
    modelId: "claude-haiku-4-5-20251001",
    displayName: "Claude Haiku 4.5",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.8,
    outputPricePerM: 4.0,
    typicalLatencyMs: 1500,
  },
  {
    modelId: "claude-3-haiku-20240307",
    displayName: "Claude 3 Haiku",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.25,
    outputPricePerM: 1.25,
    typicalLatencyMs: 1000,
  },

  // Google
  {
    modelId: "gemini-3-pro-preview",
    displayName: "Gemini 3 Pro",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 1.25,
    outputPricePerM: 5.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 1.25,
    outputPricePerM: 5.0,
    typicalLatencyMs: 4000,
  },
  {
    modelId: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.15,
    outputPricePerM: 0.6,
    typicalLatencyMs: 1500,
  },
  {
    modelId: "gemini-2.0-flash",
    displayName: "Gemini 2.0 Flash",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.1,
    outputPricePerM: 0.4,
    typicalLatencyMs: 1000,
  },
  {
    modelId: "gemini-2.0-flash-lite",
    displayName: "Gemini 2.0 Flash Lite",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.05,
    outputPricePerM: 0.2,
    typicalLatencyMs: 800,
  },
  // Google - Deep Research
  {
    modelId: "deep-research-pro-preview-12-2025",
    displayName: "Gemini Deep Research",
    isDeepResearch: true,
    costTier: "high",
    inputPricePerM: 1.25,
    outputPricePerM: 10.0,
    typicalLatencyMs: 300000,
  },

  // xAI (Grok)
  {
    modelId: "grok-4",
    displayName: "Grok 4",
    isDeepResearch: false,
    costTier: "high",
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "grok-4-1-fast-reasoning",
    displayName: "Grok 4.1 Fast",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.2,
    outputPricePerM: 0.5,
    typicalLatencyMs: 3000,
  },
  {
    modelId: "grok-3",
    displayName: "Grok 3",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 1.0,
    outputPricePerM: 5.0,
    typicalLatencyMs: 3000,
  },
  {
    modelId: "grok-3-fast",
    displayName: "Grok 3 Fast",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.2,
    outputPricePerM: 1.0,
    typicalLatencyMs: 1500,
  },

  // OpenRouter — Moonshot Kimi
  // Kimi K2.6 released 2026-04-13: 1T MoE (32B active), 262K context, reasoning model.
  // Reasoning is heavy and counts against the output cap — `reasoning.contextWindow`
  // (262K) lets queryModel compute max_tokens dynamically as
  // `contextWindow − estimatedInput − safetyMargin`, eliminating the static-cap
  // tradeoff between short-query headroom and long-review safety.
  {
    modelId: "moonshotai/kimi-k2.6",
    displayName: "Kimi K2.6",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.95,
    outputPricePerM: 4.0,
    typicalLatencyMs: 15000,
    reasoning: { contextWindow: 262144, maxOutputTokens: 235929 },
  },

  // Kimi K3 (2026): 1M context reasoning model; supports reasoning_effort.
  {
    modelId: "moonshotai/kimi-k3",
    displayName: "Kimi K3",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    typicalLatencyMs: 20000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 943718 },
  },

  // DeepSeek R1 — reasoning frontier via OpenRouter. Strong at deliberate
  // multi-step reasoning; slow (10–30s typical) due to <think>-block emission.
  // Routed for the "punch through intellectual issues" mainstay role.
  {
    modelId: "deepseek/deepseek-r1",
    displayName: "DeepSeek R1",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.55,
    outputPricePerM: 2.19,
    typicalLatencyMs: 30000,
    reasoning: { contextWindow: 163840, maxOutputTokens: 16000 },
  },
  // DeepSeek Chat V3 — general-purpose, fast, cheap. Pool member, not
  // mainstay. Use when reasoning isn't required.
  {
    modelId: "deepseek/deepseek-chat",
    displayName: "DeepSeek Chat V3",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.27,
    outputPricePerM: 1.1,
    typicalLatencyMs: 5000,
    // Route limit: top_provider.context_length (model-wide is 163840).
    // OpenRouter public catalog, 2026-10-06: https://openrouter.ai/api/v1/models
    reasoning: { contextWindow: 128000, maxOutputTokens: 16000 },
  },

  // OpenRouter — six further families so split-test rotation isn't limited to
  // the Moonshot/DeepSeek pair. Prices are the live-catalog per-token rates
  // ×1M at registration; latencies are pre-measurement estimates the pricing
  // overlay refines from real calls. All eight support the OpenRouter
  // `reasoning` parameter; `reasoning.contextWindow` carries each catalog
  // context length for dynamic max_tokens.
  {
    modelId: "qwen/qwen3.7-flash",
    displayName: "Qwen3.7 Flash",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.03,
    outputPricePerM: 0.13,
    typicalLatencyMs: 8000,
    reasoning: { contextWindow: 1000000, maxOutputTokens: 65536 },
  },
  {
    modelId: "google/gemini-3.6-flash",
    displayName: "Gemini 3.6 Flash",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 1.5,
    outputPricePerM: 7.5,
    typicalLatencyMs: 12000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 65536 },
  },
  {
    modelId: "google/gemini-3-flash-preview",
    displayName: "Gemini 3 Flash Preview",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.5,
    outputPricePerM: 3.0,
    typicalLatencyMs: 8000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 65536 },
  },
  // Same weights as the google-direct "gemini-2.5-pro" SKU — this row is the
  // OpenRouter route for when the direct Google key is unavailable.
  {
    modelId: "google/gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro (OpenRouter)",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 1.25,
    outputPricePerM: 10.0,
    typicalLatencyMs: 15000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 65536 },
  },
  // OpenRouter route for Gemini 4 Argon (released 2026-10-13; 1M input+output,
  // top_provider max_completion 65536). Live-catalog rates 2026-10-13:
  // $2/M input, $10/M output. The direct google SKU is unavailable while our
  // Gemini API key is refused, so this is the reachable /ask route.
  {
    modelId: "google/gemini-4-argon",
    displayName: "Gemini 4 Argon (OpenRouter)",
    isDeepResearch: false,
    costTier: "medium",
    inputPricePerM: 2.0,
    outputPricePerM: 10.0,
    typicalLatencyMs: 12000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 65536 },
  },
  {
    modelId: "poolside/laguna-s-2.1",
    displayName: "Laguna S 2.1",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.09,
    outputPricePerM: 0.18,
    typicalLatencyMs: 8000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 131072 },
  },
  {
    modelId: "meituan/longcat-2.0",
    displayName: "LongCat 2.0",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.3,
    outputPricePerM: 1.2,
    typicalLatencyMs: 8000,
    reasoning: { contextWindow: 1048756, maxOutputTokens: 262144 },
  },
  {
    modelId: "thinkingmachines/inkling",
    displayName: "Inkling",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 1.0,
    outputPricePerM: 4.05,
    typicalLatencyMs: 20000,
    reasoning: { contextWindow: 1048576, maxOutputTokens: 32768 },
  },
  {
    modelId: "moonshotai/kimi-k2.7-code",
    displayName: "Kimi K2.7 Code",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 0.73,
    outputPricePerM: 3.5,
    typicalLatencyMs: 15000,
    reasoning: { contextWindow: 262144, maxOutputTokens: 235929 },
  },

  // OpenRouter research route; token headline rates exclude search/reasoning charges.
  {
    modelId: "perplexity/sonar-deep-research",
    displayName: "Perplexity Sonar Deep Research (OpenRouter)",
    isDeepResearch: true,
    costTier: "high",
    inputPricePerM: 2,
    outputPricePerM: 8,
    reasoning: { contextWindow: 128000, maxOutputTokens: 115200 },
  },

  // Perplexity
  {
    modelId: "sonar",
    displayName: "Perplexity Sonar",
    isDeepResearch: false,
    costTier: "low",
    inputPricePerM: 1.0,
    outputPricePerM: 1.0,
    typicalLatencyMs: 2000,
  },
  {
    modelId: "sonar-pro",
    displayName: "Perplexity Sonar Pro",
    isDeepResearch: true,
    costTier: "medium",
    inputPricePerM: 3.0,
    outputPricePerM: 15.0,
    typicalLatencyMs: 5000,
  },
  {
    modelId: "sonar-deep-research",
    displayName: "Perplexity Deep Research",
    isDeepResearch: true,
    costTier: "high",
    inputPricePerM: 5.0,
    outputPricePerM: 20.0,
    typicalLatencyMs: 120000,
  },
]

/** Frozen SKU registry. Source-of-truth identity for every supported model.
 *  Pricing values are defaults — `applyCachedPricing()` overlays the runtime
 *  cache for current values without mutating this array. */
export const SKUS: readonly SkuConfig[] = Object.freeze(SKUS_DATA.map((s) => Object.freeze({ ...s })))

// ============================================================================
// Provider-endpoint registry — capability-keyed dispatch contract
// ============================================================================

/** Defaults: all-false. We override only the capabilities a SKU actually has,
 *  so adding a new endpoint is a one-liner that explicitly enumerates what
 *  the SKU can do. */
const NO_CAPS: Capabilities = { webSearch: false, backgroundApi: false, vision: false, deepResearch: false }

const ENDPOINTS_DATA: Record<string, ProviderEndpoint> = {
  // OpenAI — GPT-6.1
  "gpt-6.1-terra": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  // OpenAI — GPT-5.5
  "gpt-5.5": { provider: "openai", capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true } },
  "gpt-5.5-pro": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  // OpenAI — GPT-5.4 (apiModelId override: our internal alias → OpenAI's API ID)
  "gpt-5.4": {
    provider: "openai",
    apiModelId: "gpt-5",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  "gpt-5.4-pro": {
    provider: "openai",
    apiModelId: "gpt-5-pro",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  // OpenAI — GPT-5.3 / 5.2 / 5.1 / 5 / 4.x
  "gpt-5.3-codex": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true } },
  "gpt-5.2": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  "gpt-5.2-pro": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  "gpt-5.1-codex-max": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true } },
  "gpt-5.1-codex": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true } },
  "gpt-5.1-codex-mini": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true } },
  "gpt-5": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  "gpt-5-codex": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true } },
  "gpt-5-mini": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, backgroundApi: true, vision: true },
  },
  "gpt-5-nano": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true } },
  "gpt-4o-mini": {
    provider: "openai",
    capabilities: { ...NO_CAPS, backgroundApi: true, vision: true },
  },
  "gpt-4o": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true, vision: true } },
  "gpt-4.1": { provider: "openai", capabilities: { ...NO_CAPS, backgroundApi: true, vision: true } },
  // OpenAI — O-series (reasoning, supports background API). The reasoning
  // SKUs declare `reasoningParam: { kind: "openai-effort", ... }` — dispatch
  // reads this to wire `providerOptions.openai.reasoningEffort` without a
  // provider-name string match.
  o3: {
    provider: "openai",
    capabilities: { ...NO_CAPS, backgroundApi: true },
    reasoningParam: { kind: "openai-effort", defaultLevel: "medium" },
  },
  "o3-pro": {
    provider: "openai",
    capabilities: { ...NO_CAPS, backgroundApi: true },
    reasoningParam: { kind: "openai-effort", defaultLevel: "high" },
  },
  "o3-mini": {
    provider: "openai",
    capabilities: { ...NO_CAPS, backgroundApi: true },
    reasoningParam: { kind: "openai-effort", defaultLevel: "medium" },
  },
  "o4-mini": {
    provider: "openai",
    capabilities: { ...NO_CAPS, backgroundApi: true },
    reasoningParam: { kind: "openai-effort", defaultLevel: "medium" },
  },
  // OpenAI — Deep Research (uses queryOpenAIDeepResearch with web_search_preview)
  "o3-deep-research-2025-06-26": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, deepResearch: true },
  },
  "o4-mini-deep-research-2025-06-26": {
    provider: "openai",
    capabilities: { ...NO_CAPS, webSearch: true, deepResearch: true },
  },

  // Anthropic — 4.6 series ships extended thinking; the param is a numeric
  // `budget_tokens`, semantically a different beast from OpenAI's effort enum.
  // OpenRouter-hosted Anthropic SKU: the alias above is the fleet's name, and
  // this is the id OpenRouter serves (`anthropic/claude-fable-5.2`). No
  // `reasoningParam`: the Anthropic budget knob is a direct-API field, and this
  // route takes OpenRouter's own `reasoning_effort` instead.
  "claude-fable-5-2": {
    provider: "openrouter",
    apiModelId: "anthropic/claude-fable-5.2",
    capabilities: { ...NO_CAPS, vision: true },
  },
  "claude-opus-4-6": {
    provider: "anthropic",
    capabilities: { ...NO_CAPS, vision: true },
    reasoningParam: { kind: "anthropic-budget", defaultTokens: 16384 },
  },
  "claude-sonnet-4-6": {
    provider: "anthropic",
    capabilities: { ...NO_CAPS, vision: true },
    reasoningParam: { kind: "anthropic-budget", defaultTokens: 8192 },
  },
  "claude-opus-4-5-20251101": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },
  "claude-sonnet-4-5-20250929": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },
  "claude-opus-4-1-20250805": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },
  "claude-opus-4-20250514": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },
  "claude-sonnet-4-20250514": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },
  "claude-haiku-4-5-20251001": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },
  "claude-3-haiku-20240307": { provider: "anthropic", capabilities: { ...NO_CAPS, vision: true } },

  // Google — Gemini Pro tiers expose a depth knob (standard vs deep search).
  // The Vercel AI SDK doesn't yet plumb this through `providerOptions.google`
  // for plain chat — wiring is gated behind a TODO in research.ts. Declaring
  // the intent here lets dispatch pick it up the moment the SDK supports it,
  // and keeps the registry honest about what each model can do.
  "gemini-3-pro-preview": {
    provider: "google",
    capabilities: { ...NO_CAPS, vision: true },
    reasoningParam: { kind: "google-depth", defaultMode: "standard" },
  },
  "gemini-2.5-pro": {
    provider: "google",
    capabilities: { ...NO_CAPS, vision: true },
    reasoningParam: { kind: "google-depth", defaultMode: "standard" },
  },
  "gemini-2.5-flash": { provider: "google", capabilities: { ...NO_CAPS, vision: true } },
  "gemini-2.0-flash": { provider: "google", capabilities: { ...NO_CAPS, vision: true } },
  "gemini-2.0-flash-lite": { provider: "google", capabilities: { ...NO_CAPS, vision: true } },
  // Gemini Deep Research has its own search tool, but it routes through the
  // Gemini Interactions API (queryGeminiDeepResearch), NOT the OpenAI
  // Responses API. `webSearch` capability flags the latter — leaving it false
  // here is what tells the dispatcher to pick the Gemini deep path instead of
  // the OpenAI one. `deepResearch + provider==='google'` is the routing key.
  "deep-research-pro-preview-12-2025": {
    provider: "google",
    capabilities: { ...NO_CAPS, deepResearch: true },
  },

  // xAI
  "grok-4": { provider: "xai", capabilities: NO_CAPS },
  "grok-4-1-fast-reasoning": { provider: "xai", capabilities: NO_CAPS },
  "grok-3": { provider: "xai", capabilities: NO_CAPS },
  "grok-3-fast": { provider: "xai", capabilities: NO_CAPS },

  // OpenRouter — DeepSeek R1 emits `<think>` blocks that count against the
  // output cap (handled via `reasoning.contextWindow` on the SKU). The
  // reasoningParam declaration is the routing-level intent: when the SDK
  // exposes a `thinking_enabled` toggle for OpenRouter→DeepSeek, dispatch
  // wires it without a name match.
  "moonshotai/kimi-k2.6": { provider: "openrouter", capabilities: NO_CAPS },
  "moonshotai/kimi-k3": { provider: "openrouter", capabilities: NO_CAPS },
  "deepseek/deepseek-r1": {
    provider: "openrouter",
    capabilities: NO_CAPS,
    reasoningParam: { kind: "deepseek-thinking", defaultEnabled: true },
  },
  "deepseek/deepseek-chat": {
    provider: "openrouter",
    capabilities: NO_CAPS,
    reasoningParam: { kind: "deepseek-thinking", defaultEnabled: false },
  },
  "qwen/qwen3.7-flash": { provider: "openrouter", capabilities: NO_CAPS },
  "google/gemini-3.6-flash": { provider: "openrouter", capabilities: NO_CAPS },
  "google/gemini-3-flash-preview": { provider: "openrouter", capabilities: NO_CAPS },
  "google/gemini-2.5-pro": { provider: "openrouter", capabilities: NO_CAPS },
  "google/gemini-4-argon": { provider: "openrouter", capabilities: NO_CAPS },
  "poolside/laguna-s-2.1": { provider: "openrouter", capabilities: NO_CAPS },
  "meituan/longcat-2.0": { provider: "openrouter", capabilities: NO_CAPS },
  "thinkingmachines/inkling": { provider: "openrouter", capabilities: NO_CAPS },
  "moonshotai/kimi-k2.7-code": { provider: "openrouter", capabilities: NO_CAPS },

  "perplexity/sonar-deep-research": {
    provider: "openrouter",
    capabilities: { ...NO_CAPS, deepResearch: true },
  },

  // Perplexity Sonar has internal web search, but dispatch goes through the
  // standard Vercel AI SDK path (generateText) — `webSearch` capability flags
  // models that route through the OpenAI Responses API web_search_preview tool,
  // which Sonar doesn't use. Tagging deep-research variants so the deep path
  // can pick them up; non-deep Sonar stays on the plain chat route.
  sonar: { provider: "perplexity", capabilities: NO_CAPS },
  "sonar-pro": { provider: "perplexity", capabilities: { ...NO_CAPS, deepResearch: true } },
  "sonar-deep-research": {
    provider: "perplexity",
    capabilities: { ...NO_CAPS, deepResearch: true },
  },
}

/** Frozen provider-endpoint registry. */
export const PROVIDER_ENDPOINTS: Readonly<Record<string, ProviderEndpoint>> = Object.freeze(
  Object.fromEntries(
    Object.entries(ENDPOINTS_DATA).map(([k, v]) => [
      k,
      Object.freeze({
        ...v,
        capabilities: Object.freeze({ ...v.capabilities }),
        ...(v.reasoningParam ? { reasoningParam: Object.freeze({ ...v.reasoningParam }) } : {}),
      }),
    ]),
  ),
)

// ============================================================================
// Pricing overlay — runtime cache merged with frozen SKU defaults
// ============================================================================

/** Per-modelId pricing overlay. Set via `setPricingOverlay()` (called by
 *  pricing.ts at startup with the JSON cache contents). Reads merge over
 *  the frozen SKUS values without mutating them.
 *
 *  Keeping this private + module-scoped (no global) avoids the previous
 *  in-place-mutation pattern and gives tests a clean reset hook
 *  (`resetPricingOverlay()`).
 */
const pricingOverlay = new Map<
  string,
  { inputPricePerM?: number; outputPricePerM?: number; typicalLatencyMs?: number }
>()

export function setPricingOverlay(
  entries: Record<string, { inputPricePerM: number; outputPricePerM: number; typicalLatencyMs?: number }>,
): void {
  pricingOverlay.clear()
  for (const [id, v] of Object.entries(entries)) {
    pricingOverlay.set(id, { ...v })
  }
}

/** @internal — for tests. */
export function resetPricingOverlay(): void {
  pricingOverlay.clear()
}

function applyOverlay(sku: SkuConfig): SkuConfig {
  const o = pricingOverlay.get(sku.modelId)
  if (!o) return sku
  return {
    ...sku,
    inputPricePerM: o.inputPricePerM ?? sku.inputPricePerM,
    outputPricePerM: o.outputPricePerM ?? sku.outputPricePerM,
    typicalLatencyMs: o.typicalLatencyMs ?? sku.typicalLatencyMs,
  }
}

// ============================================================================
// Public lookup API
// ============================================================================

/** Look up a SKU by id or display-name (case-insensitive, kebab variants). */
export function getSku(idOrName: string): SkuConfig | undefined {
  const lower = idOrName.toLowerCase()
  const sku = SKUS.find(
    (s) =>
      s.modelId.toLowerCase() === lower ||
      s.displayName.toLowerCase() === lower ||
      s.displayName.toLowerCase().replace(/\s+/g, "-") === lower,
  )
  return sku ? applyOverlay(sku) : undefined
}

/** Look up the dispatch endpoint for a SKU id. */
export function getEndpoint(idOrName: string): ProviderEndpoint | undefined {
  const sku = SKUS.find(
    (s) =>
      s.modelId.toLowerCase() === idOrName.toLowerCase() ||
      s.displayName.toLowerCase() === idOrName.toLowerCase() ||
      s.displayName.toLowerCase().replace(/\s+/g, "-") === idOrName.toLowerCase(),
  )
  if (!sku) return undefined
  return PROVIDER_ENDPOINTS[sku.modelId]
}

/** Build the legacy `Model` facade (SKU + endpoint flattened). */
function buildModel(sku: SkuConfig, endpoint: ProviderEndpoint): Model {
  return {
    ...applyOverlay(sku),
    provider: endpoint.provider,
  }
}

/** Legacy lookup — flattens SKU + endpoint into the historical `Model` shape. */
export function getModel(idOrName: string): Model | undefined {
  const sku = getSku(idOrName)
  if (!sku) return undefined
  const endpoint = PROVIDER_ENDPOINTS[sku.modelId]
  if (!endpoint) return undefined
  return buildModel(sku, endpoint)
}

/** Legacy view of the registry — flattened SKU + endpoint per row. Built once
 *  at module load; pricing-overlay reads happen at access via
 *  `Object.defineProperty` so callers always see current overlay values
 *  without rebuild.
 *
 *  Marked `readonly` at the type level — mutation is a runtime no-op (entries
 *  are frozen objects), and assignment through the type is rejected by tsc.
 *  Use `setPricingOverlay()` to update runtime pricing. */
export const MODELS: readonly Model[] = Object.freeze(
  SKUS.filter((s) => PROVIDER_ENDPOINTS[s.modelId]).map((s) => {
    const endpoint = PROVIDER_ENDPOINTS[s.modelId]
    if (!endpoint) throw new Error(`Provider endpoint disappeared while building model registry: ${s.modelId}`)
    // Build a getter-backed Model so reads of inputPricePerM / etc. always see
    // the current overlay. Avoids "frozen at module load" pricing while
    // keeping the surface immutable to writes.
    const target: Model = {
      ...s,
      provider: endpoint.provider,
    }
    Object.defineProperty(target, "inputPricePerM", {
      get: () => pricingOverlay.get(s.modelId)?.inputPricePerM ?? s.inputPricePerM,
      enumerable: true,
      configurable: false,
    })
    Object.defineProperty(target, "outputPricePerM", {
      get: () => pricingOverlay.get(s.modelId)?.outputPricePerM ?? s.outputPricePerM,
      enumerable: true,
      configurable: false,
    })
    Object.defineProperty(target, "typicalLatencyMs", {
      get: () => pricingOverlay.get(s.modelId)?.typicalLatencyMs ?? s.typicalLatencyMs,
      enumerable: true,
      configurable: false,
    })
    return Object.freeze(target)
  }),
)

const MODEL_REGISTRY_ORDER = new Map(MODELS.map((model, index) => [`${model.provider}:${model.modelId}`, index]))

// ============================================================================
// Selection helpers
// ============================================================================

export function getModelsForLevel(level: ThinkingLevel): Model[] {
  switch (level) {
    case "quick":
      return MODELS.filter((m) => m.costTier === "low" && !m.isDeepResearch).slice(0, 1)
    case "standard":
      return MODELS.filter((m) => m.costTier === "medium" && !m.isDeepResearch).slice(0, 1)
    case "research":
      return MODELS.filter((m) => m.isDeepResearch).slice(0, 1)
    case "consensus":
      return MODELS.filter((m) => !m.isDeepResearch && m.costTier !== "low").reduce((acc, m) => {
        if (!acc.find((x) => x.provider === m.provider)) acc.push(m)
        return acc
      }, [] as Model[])
    case "deep":
      return MODELS.filter((m) => m.isDeepResearch)
    default: {
      const first = MODELS[0]
      return first ? [first] : []
    }
  }
}

export function getModelsByProvider(provider: Provider): Model[] {
  return MODELS.filter((m) => m.provider === provider)
}

export function getDeepResearchModels(): Model[] {
  return MODELS.filter((m) => m.isDeepResearch)
}

/** Per-M rates from an (overlay-aware) SKU, or null when the model is unpriced. */
export function skuRates(model: Model | SkuConfig): ModelRates | null {
  if (model.inputPricePerM === undefined || model.outputPricePerM === undefined) return null
  return { inputPerM: model.inputPricePerM, outputPerM: model.outputPricePerM }
}

export function formatCost(cost: number): string {
  if (cost < 0.01) return `$${(cost * 100).toFixed(2)}¢`
  if (cost < 1) return `$${cost.toFixed(3)}`
  return `$${cost.toFixed(2)}`
}

export function formatLatency(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(0)}s`
  return `${(ms / 60000).toFixed(1)}min`
}

export function getCheapModel(): Model | undefined {
  return MODELS.find((m) => m.costTier === "low" && m.provider === "openai") || MODELS.find((m) => m.costTier === "low")
}

/**
 * True when `candidate` should REPLACE `current` as the representative
 * "cheap" model for their shared provider.
 *
 * `costTier` is a PRICE label with no latency dimension — a heavy reasoning
 * model (Kimi K2.6: `reasoning: {...}`, `typicalLatencyMs: 15000`, burns
 * ~178 reasoning tokens to say "hi") and a fast non-reasoning model
 * (DeepSeek Chat V3: explicit thinking disabled, `typicalLatencyMs: 5000`) can
 * both be "low" cost, and array order alone used to decide which one wins
 * for a provider — hiding the non-reasoning option behind pure accident of
 * registration order, structurally unreachable for latency-sensitive
 * callers (recall's synthesis race) no matter how fast or cheap it is.
 *
 * Deliberately narrow: only intervenes when reasoning-ness DIFFERS —
 * `current` reasons and `candidate` doesn't. When both are the same (both
 * reasoning, or both not — the case for every non-OpenRouter provider
 * today, none of whose "low"-tier SKUs declare `reasoning`), the first one
 * registered keeps winning, unchanged from before. This is what keeps the
 * fix scoped to the reasoning-vs-non-reasoning problem it targets instead
 * of also re-ranking same-shape candidates by raw `typicalLatencyMs` (which
 * would silently prefer an OLDER/lesser model — e.g. Claude 3 Haiku over
 * Claude Haiku 4.5 — for a few hundred ms, a regression nobody asked for).
 */
function isBetterCheapPick(candidate: Model, current: Model): boolean {
  const candidateIntent = getEndpoint(candidate.modelId)?.reasoningParam
  const currentIntent = getEndpoint(current.modelId)?.reasoningParam
  // Explicit endpoint intent wins; legacy SKU metadata remains the fallback.
  // Output/context capacity alone must not override disabled thinking.
  const candidateReasons = candidateIntent
    ? candidateIntent.kind !== "deepseek-thinking" || candidateIntent.defaultEnabled !== false
    : candidate.reasoning !== undefined
  const currentReasons = currentIntent
    ? currentIntent.kind !== "deepseek-thinking" || currentIntent.defaultEnabled !== false
    : current.reasoning !== undefined
  return currentReasons && !candidateReasons
}

/**
 * The "low" cost-tier model per provider, non-reasoning preferred over
 * reasoning (see `isBetterCheapPick`) — not simply whichever happened to be
 * registered first for a provider, which used to hide a strictly better
 * (as fast, as cheap, no hidden chain-of-thought latency) option behind
 * pure array-order accident.
 *
 * Provider ORDER in the result is unchanged from before — first-appearance
 * order in MODELS — only which model represents a given provider can change,
 * and only for providers that register both a reasoning and a non-reasoning
 * "low"-tier SKU (OpenRouter today; every other provider's pick is
 * byte-for-byte the same as before this function existed).
 */
function getCheapProviderRepresentatives(models: readonly Model[]): Model[] {
  const bestPerProvider = new Map<string, Model>()
  for (const m of models) {
    if (m.costTier !== "low" || m.isDeepResearch) continue
    const current = bestPerProvider.get(m.provider)
    if (!current || isBetterCheapPick(m, current)) {
      bestPerProvider.set(m.provider, m)
    }
  }

  const seen = new Set<string>()
  const result: Model[] = []
  for (const m of models) {
    if (m.costTier !== "low" || m.isDeepResearch || seen.has(m.provider)) continue
    seen.add(m.provider)
    const picked = bestPerProvider.get(m.provider)
    if (picked) result.push(picked)
  }
  return result
}

export function getCheapModels(max = 2): Model[] {
  const result: Model[] = []
  for (const model of getCheapProviderRepresentatives(MODELS)) {
    result.push(model)
    if (result.length >= max) break
  }
  return result
}

export interface ModelSelectionEvidence {
  provider: Provider
  status: ProviderAvailabilityStatus
  source: string
  reason: string
  kind?: ProviderRefusalKind
  observedAt?: number
  expiresAt?: number
  retryAt?: number
  ageMs?: number
}

export interface ModelSelectionExclusion extends Omit<ModelSelectionEvidence, "status"> {
  model: Model
  status: "refusing" | "excluded"
}

export interface ModelSelectionResult {
  candidates: Model[]
  selected: Model[]
  excluded: ModelSelectionExclusion[]
  evidence: ModelSelectionEvidence[]
}

export interface SelectModelsOptions {
  candidates?: readonly Model[]
  facts: readonly ProviderAvailabilityFact[]
  now: number
  exclude?: Iterable<Provider>
  distinctProviders?: boolean
  limit: number
}

function selectionEvidence(
  provider: Provider,
  fact: ProviderAvailabilityFact | undefined,
  now: number,
): ModelSelectionEvidence {
  if (!fact) {
    return {
      provider,
      status: "unknown",
      source: "caller",
      reason: `no provider fact supplied for ${provider}`,
    }
  }
  const ageMs = fact.observedAt === undefined ? undefined : Math.max(0, now - fact.observedAt)
  if (fact.expiresAt !== undefined && fact.expiresAt <= now) {
    return {
      provider,
      status: "unknown",
      source: fact.source,
      reason: `last ${fact.status} observation is stale (age ${ageMs ?? 0}ms): ${fact.reason}`,
      ...(fact.kind !== undefined ? { kind: fact.kind } : {}),
      ...(fact.observedAt !== undefined ? { observedAt: fact.observedAt, ageMs } : {}),
      expiresAt: fact.expiresAt,
      ...(fact.retryAt !== undefined ? { retryAt: fact.retryAt } : {}),
    }
  }
  return {
    provider,
    status: fact.status,
    source: fact.source,
    reason: fact.reason,
    ...(fact.kind !== undefined ? { kind: fact.kind } : {}),
    ...(fact.observedAt !== undefined ? { observedAt: fact.observedAt, ageMs } : {}),
    ...(fact.expiresAt !== undefined ? { expiresAt: fact.expiresAt } : {}),
    ...(fact.retryAt !== undefined ? { retryAt: fact.retryAt } : {}),
  }
}

const PERSISTED_REFUSAL_KINDS = new Set<ProviderRefusalKind>([
  "auth",
  "quota",
  "rate-limited",
  "transport",
  "server-error",
])

function isFiniteOptional(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value))
}

function isValidProviderFact(value: unknown): value is ProviderAvailabilityFact {
  if (!value || typeof value !== "object") return false
  const fact = value as Record<string, unknown>
  if (!ProviderSchema.safeParse(fact.provider).success) return false
  if (typeof fact.source !== "string" || fact.source.trim().length === 0) return false
  if (typeof fact.reason !== "string" || fact.reason.trim().length === 0) return false
  if (!isFiniteOptional(fact.observedAt) || !isFiniteOptional(fact.expiresAt) || !isFiniteOptional(fact.retryAt)) {
    return false
  }
  if (typeof fact.observedAt === "number" && typeof fact.expiresAt === "number" && fact.expiresAt < fact.observedAt) {
    return false
  }

  if (fact.status === "available") {
    return (
      fact.kind === undefined &&
      fact.retryAt === undefined &&
      typeof fact.observedAt === "number" &&
      typeof fact.expiresAt === "number"
    )
  }
  if (fact.status === "unknown") {
    return fact.kind === undefined || PERSISTED_REFUSAL_KINDS.has(fact.kind as ProviderRefusalKind)
  }
  if (fact.status !== "refusing") return false
  if (fact.kind === "credential-missing") {
    return fact.observedAt === undefined && fact.expiresAt === undefined && fact.retryAt === undefined
  }
  return (
    PERSISTED_REFUSAL_KINDS.has(fact.kind as ProviderRefusalKind) &&
    typeof fact.observedAt === "number" &&
    typeof fact.expiresAt === "number"
  )
}

/**
 * Select models from explicit provider facts without I/O. Availability is the
 * first ordering band; static registry latency only orders within a band.
 */
export function selectModels(options: SelectModelsOptions): ModelSelectionResult {
  if (!Number.isSafeInteger(options.limit) || options.limit <= 0) {
    throw new Error(`selectModels limit must be a positive safe integer; received ${String(options.limit)}`)
  }
  if (!Number.isFinite(options.now)) {
    throw new Error(`selectModels now must be finite; received ${String(options.now)}`)
  }

  const candidates = options.candidates ? [...options.candidates] : getCheapProviderRepresentatives(MODELS)
  for (const [index, candidate] of candidates.entries()) {
    if (!ModelSchema.safeParse(candidate).success) {
      throw new Error(`selectModels received invalid candidate at index ${index}`)
    }
  }
  const excludedProviderList = [...(options.exclude ?? [])]
  for (const [index, provider] of excludedProviderList.entries()) {
    if (!ProviderSchema.safeParse(provider).success) {
      throw new Error(`selectModels received invalid excluded provider at index ${index}`)
    }
  }
  const excludedProviders = new Set(excludedProviderList)
  const factsByProvider = new Map<Provider, ProviderAvailabilityFact>()
  for (const [index, fact] of options.facts.entries()) {
    if (!isValidProviderFact(fact)) {
      throw new Error(`selectModels received invalid provider fact at index ${index}`)
    }
    if (factsByProvider.has(fact.provider)) {
      throw new Error(`selectModels received duplicate facts for provider ${fact.provider}`)
    }
    factsByProvider.set(fact.provider, fact)
  }

  const excluded: ModelSelectionExclusion[] = []
  const evidenceByProvider = new Map<Provider, ModelSelectionEvidence>()
  const eligible: Array<{
    model: Model
    evidence: ModelSelectionEvidence
    candidateIndex: number
    registryIndex: number
  }> = []

  for (const [index, model] of candidates.entries()) {
    if (excludedProviders.has(model.provider)) {
      excluded.push({
        model,
        provider: model.provider,
        status: "excluded",
        source: "caller",
        reason: "excluded by caller",
      })
      continue
    }

    const evidence = selectionEvidence(model.provider, factsByProvider.get(model.provider), options.now)
    evidenceByProvider.set(model.provider, evidence)
    if (evidence.status === "refusing") {
      excluded.push({ ...evidence, model, status: "refusing" })
      continue
    }
    eligible.push({
      model,
      evidence,
      candidateIndex: index,
      registryIndex: MODEL_REGISTRY_ORDER.get(`${model.provider}:${model.modelId}`) ?? MODELS.length + index,
    })
  }

  eligible.sort((left, right) => {
    const leftBand = left.evidence.status === "available" ? 0 : 1
    const rightBand = right.evidence.status === "available" ? 0 : 1
    if (leftBand !== rightBand) return leftBand - rightBand
    const leftLatency = left.model.typicalLatencyMs ?? Number.POSITIVE_INFINITY
    const rightLatency = right.model.typicalLatencyMs ?? Number.POSITIVE_INFINITY
    if (leftLatency !== rightLatency) return leftLatency - rightLatency
    if (left.registryIndex !== right.registryIndex) return left.registryIndex - right.registryIndex
    return left.candidateIndex - right.candidateIndex
  })

  const distinctProviders = options.distinctProviders ?? true
  const seen = new Set<Provider>()
  const selected: Model[] = []
  for (const candidate of eligible) {
    if (distinctProviders && seen.has(candidate.model.provider)) continue
    seen.add(candidate.model.provider)
    selected.push(candidate.model)
    if (selected.length >= options.limit) break
  }

  return { candidates, selected, excluded, evidence: [...evidenceByProvider.values()] }
}

export function requiresConfirmation(model: Model | SkuConfig, threshold = 0.1): boolean {
  const estimate = resolveCost({ usage: { input: 500, output: 1000 }, rates: skuRates(model) }).listEquivalent
  return ("usd" in estimate && estimate.usd > threshold) || model.costTier === "very-high" || model.isDeepResearch
}

// ============================================================================
// Best-models curation per mode
// ============================================================================

/**
 * The cheap OpenAI tier every cheap slot points at (#45953).
 *
 * GPT-6.1 Terra, $1 in and $5 out per million tokens. Id and price read on
 * 2026-12-24 at https://developers.openai.com/api/docs/models/gpt-6.1-terra (#48196).
 */
export const CHEAP_OPENAI_MODEL = "gpt-6.1-terra"

/** The current Gemini Pro id; gemini-2.5-pro was deprecated and rerouted 2026-12-01 (#45953). */
export const CURRENT_GEMINI_PRO = "gemini-3-pro-preview"

export const BEST_MODELS = {
  default: ["gpt-5.4", CURRENT_GEMINI_PRO, "claude-sonnet-4-6", "grok-4-1-fast-reasoning"],
  // Curated Deep order shared by CLI and library; native routes remain explicit fallbacks.
  deep: [
    "perplexity/sonar-deep-research",
    "gpt-5.4",
    "o3-deep-research-2025-06-26",
    "deep-research-pro-preview-12-2025",
    "sonar-deep-research",
  ],
  opinion: [CURRENT_GEMINI_PRO, "gpt-5.4", "grok-4-1-fast-reasoning"],
  debate: ["gpt-5.4", CURRENT_GEMINI_PRO, "grok-4-1-fast-reasoning", "claude-sonnet-4-6"],
  quick: [CHEAP_OPENAI_MODEL, "gemini-2.0-flash-lite", "grok-3-fast", "claude-haiku-4-5-20251001"],
  // Pro - dual-pro mode (CLI `pro` keyword, no --model override) runs the
  // first two entries in parallel: GPT-5.4 Pro + Kimi K2.6.
  pro: ["gpt-5.4-pro", "moonshotai/kimi-k2.6", "gpt-5.5-pro", "o3-pro", "claude-opus-4-6", "gpt-5.2-pro"],
}

export type ModelMode = keyof typeof BEST_MODELS

export function getBestAvailableModel(
  mode: ModelMode,
  isProviderAvailable: (provider: Provider) => boolean,
): { model: Model | undefined; warning: string | undefined } {
  const candidates = BEST_MODELS[mode]
  const firstCandidate = candidates[0]
  const globalBest = firstCandidate ? getModel(firstCandidate) : undefined

  for (const modelId of candidates) {
    const model = getModel(modelId)
    if (model && isProviderAvailable(model.provider)) {
      let warning: string | undefined
      if (globalBest && model.modelId !== globalBest.modelId) {
        const envVar = getProviderEnvVar(globalBest.provider)
        warning = `Best model for ${mode}: ${globalBest.displayName} (set ${envVar} to enable)`
      }
      return { model, warning }
    }
  }

  // Preserve the library's existing high-tier fallthrough in the shared selector.
  if (mode === "deep") {
    const model = MODELS.find(
      (candidate) =>
        !candidate.isDeepResearch && candidate.costTier === "high" && isProviderAvailable(candidate.provider),
    )
    if (model) return { model, warning: `No curated Deep model available; using ${model.displayName}` }
  }

  const envVars = candidates
    .map((id) => getModel(id))
    .filter((model): model is Model => model !== undefined)
    .map((model) => `${model.displayName}: ${getProviderEnvVar(model.provider)}`)
    .slice(0, 3)
    .join(", ")

  return {
    model: undefined,
    warning: `No models available for ${mode}. Set one of: ${envVars}`,
  }
}

export function getBestAvailableModels(
  mode: ModelMode,
  isProviderAvailable: (provider: Provider) => boolean,
  count: number = 3,
): { models: Model[]; warning: string | undefined } {
  const candidates = BEST_MODELS[mode]
  const available: Model[] = []
  const unavailable: Model[] = []

  for (const modelId of candidates) {
    const model = getModel(modelId)
    if (!model) continue

    if (isProviderAvailable(model.provider)) {
      if (!available.find((m) => m.provider === model.provider)) {
        available.push(model)
      }
    } else {
      unavailable.push(model)
    }

    if (available.length >= count) break
  }

  let warning: string | undefined
  if (unavailable.length > 0 && available.length < count) {
    const missing = unavailable
      .slice(0, 2)
      .map((m) => `${m.displayName} (${getProviderEnvVar(m.provider)})`)
      .join(", ")
    warning = `More models available: ${missing}`
  }

  return { models: available, warning }
}

/** Map a Provider to the env var name that activates it. */
export function getProviderEnvVar(provider: Provider): string {
  switch (provider) {
    case "openai":
      return "OPENAI_API_KEY"
    case "anthropic":
      return "ANTHROPIC_API_KEY"
    case "google":
      return "GOOGLE_GENERATIVE_AI_API_KEY"
    case "xai":
      return "XAI_API_KEY"
    case "perplexity":
      return "PERPLEXITY_API_KEY"
    case "openrouter":
      return "OPENROUTER_API_KEY"
    case "ollama":
      return "OLLAMA_HOST (or localhost:11434)"
    default:
      return `${(provider as string).toUpperCase()}_API_KEY`
  }
}
