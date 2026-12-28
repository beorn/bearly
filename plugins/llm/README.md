# @bearly/llm

Multi-LLM research and dispatch. Get second opinions, deep research with web search, multi-model consensus, and a champion-challenger framework that pits frontier models against each other and tracks results in a leaderboard. Works with OpenAI, Anthropic, Google, xAI, OpenRouter (Kimi, DeepSeek, …), Perplexity, and local Ollama models.

Originally built for Claude Code, now usable as a standalone CLI and library.

## Install

```bash
# Standalone (npm)
npm install @bearly/llm

# As a Claude Code plugin
claude plugin install llm@bearly
```

## Use without Claude Code

`@bearly/llm` works standalone — no Claude Code required.

```bash
npm install @bearly/llm
export OPENAI_API_KEY=sk-...
export OPENROUTER_API_KEY=sk-or-...

npx bearly-llm "what's the capital of France"
npx bearly-llm pro "review this code"        # multi-leg + pairwise judge
npx bearly-llm --deep "TUI testing best practices 2026"
```

State (config + history) lives in `~/.config/llm/` by default. Override
the location with `LLM_DIR=/path/to/dir` (or `BEARLY_LLM_MEMORY_DIR`).

Output files (the per-call response transcript) land in `os.tmpdir()` by
default. Override with `BEARLY_LLM_OUTPUT_DIR=/path/to/dir`.

To install the skill markdowns into Claude Code's skill dir so the
`/ask`, `/pro`, `/deep`, `/fresh`, `/big` slash commands work:

```bash
npx bearly-llm install-skills              # → ~/.claude/skills/
npx bearly-llm install-skills --yes        # overwrite without prompting
npx bearly-llm install-skills /custom/dir  # custom target
```

For the per-project Claude Code experience (where `ab-pro.jsonl` is
scoped per project), set `CLAUDE_PROJECT_DIR=$PWD` and `@bearly/llm`
follows the existing `~/.claude/projects/<encoded-cwd>/memory/`
convention. This is the default Claude Code wires up.

The `📚 Similar past queries` hint surfaces only when `@bearly/recall` is
installed (`npm install @bearly/recall`). Without it, the hint is
silently skipped — `@bearly/llm` runs standalone without crashing.

**Provider health is evidence, not key presence.** Real dispatches and Ollama's
free `/api/tags` endpoint record expiring `available` or `refusing` observations
under `~/.cache/bearly-llm/providers/<provider>.json`; no billed preflight call
is added. Missing credentials override cached evidence, stale or absent evidence
is `unknown`, and corrupt files return a loud unknown fact naming the path. An
expired refusal therefore becomes the zero-probe half-open state: the next
ordinary dispatch may try that provider and record whether it recovered.

```ts
import { createProviderObservationStore, getCheapModels, readProviderAvailability, selectModels } from "@bearly/llm"

const candidates = getCheapModels(6)
const providers = [...new Set(candidates.map((model) => model.provider))]
const store = createProviderObservationStore()
const facts = await Promise.all(
  providers.map((provider) => readProviderAvailability(provider, { store, now: Date.now() })),
)

const result = selectModels({ candidates, facts, now: Date.now(), limit: 2 })
console.log(result.selected) // available first, then unknown; fastest within each band
console.log(result.excluded) // provider status, kind, reason, and evidence age
```

`selectModels` is pure and accepts facts explicitly. Persistence writes are
atomic and throw with their path on failure; unreadable observations never
collapse to `null` or healthy. `getCheapModel`, `getCheapModels`, and
`isProviderAvailable` retain their existing behavior, but the boolean helper is
deprecated for new selection because it reports configuration presence only.
`LLM_NO_CACHE=1` bypasses both response-cache and provider-observation reads
and writes; provider facts then report an explicit cache-disabled `unknown`.
Runtime-invalid provider identifiers, observations, facts, candidates,
exclusions, and non-finite times throw before I/O or selection. A continuously
unreadable observation file emits one warning per process until a successful
read or write proves recovery.

## Commands

Provider keys come from the launch environment or the file explicitly named by
`HAB_ENV_FILE` for this command. The file loader imports only provider keys and
preserves keys already supplied by the launcher. It does not search checkouts
or ancestor directories. Run Bun from your trusted installation directory.
Use `bun --no-env-file llm` to skip local environment files. This flag still
allows Bun to read the working directory's `bunfig.toml`.

```bash
# Quick question (~$0.02)
bun --no-env-file tools/llm.ts "question"

# Pro review — champion + runner-up + rotating challenger, judged (~$0.50–$15)
bun --no-env-file tools/llm.ts pro --context-file ./src/module.ts "Review this"

# Deep research with web search (~$2–5)
bun --no-env-file tools/llm.ts --deep -y "topic"

# Second opinion from another model (~$0.02)
bun --no-env-file tools/llm.ts opinion "Is this approach reasonable?"

# Multi-model debate with synthesis (~$1–3)
bun --no-env-file tools/llm.ts debate -y "Monorepo vs polyrepo?"
```

### Pro admin (champion-challenger leaderboard)

```bash
bun --no-env-file tools/llm.ts pro --leaderboard      # ranked table from ab-pro.jsonl
bun --no-env-file tools/llm.ts pro --promote-review   # interactive promotion flow w/ samples
bun --no-env-file tools/llm.ts pro --backtest         # replay history; OLD vs NEW config
```

Cost dials: `--no-challenger` (skip leg C), `--no-judge` (skip rubric scoring),
`--challenger <id>` (override rotation). Backtest dials: `--sample N`,
`--quick` (cheap judge), `--no-old-fire` (only fire NEW; less honest, half cost).

### Auto-discovery: keep the model registry fresh

New models ship constantly. The registry in `src/lib/types.ts` is hand-curated
on purpose — pricing is frozen, capabilities encode dispatch behaviour, and a
wrong entry can silently route Pro calls to a non-existent model. The
auto-discovery flow keeps the curation cheap:

```bash
# Stage 1 — discovery (free, runs as a side-effect of pricing-update)
bun --no-env-file tools/llm.ts update-pricing
# → writes ~/.cache/bearly-llm/new-models.json with candidates +
#   capability hints scraped from provider docs

# Stage 2 — LLM-gated promotion (~$0.02 per scan)
bun --no-env-file tools/llm.ts pro --discover-models
# → prints a markdown decision table (yes / no / needs-review per candidate)

bun --no-env-file tools/llm.ts pro --discover-models --apply
# → writes /tmp/llm-new-models.patch (unified diff for the `yes` decisions)

git apply /tmp/llm-new-models.patch   # human reviews and applies
```

The classifier (`gpt-6.1-terra`) filters obvious noise — dated snapshots that
should map via `apiModelId`, deprecated/private-beta entries, garbage pricing.
`needs-review` items appear under a `## Pending review` heading so the human
can act on them without them entering the diff. Run weekly via `/sop infra`
or cron.

## Cost semantics (canonical)

One usage/cost contract for every consumer of this plugin (the `llm` CLI, the
/ask · /pro · /deep · /fresh skills, and external apps). Implemented in
`src/lib/cost.ts` + `src/lib/litellm.ts`; km bead 19899.

- **Usage classes are an open map** with OTel-aligned token naming: `input`
  (always NON-CACHED input), `output`, `cache_read`, `cache_write`, and
  `reasoning` (informational — a subset of `output` on every provider that
  reports it; never priced separately). The map is the input to `resolveCost`:
  `input` is always non-cached input, and the cache classes are disjoint.
- **Two independent amounts.** `resolveCost()` returns `charged` and
  `listEquivalent`, each containing either `usd` or an explicit `reason`.
  A stated charge, including zero, never replaces the token-based estimate.
  Unknown usage or prices remain unknown. Arithmetic keeps full precision;
  rounding happens only when formatting.
- **The estimate names its basis.** `listEquivalentBasis` retains each
  actual matched model, rate source and recorded date. Missing dates or model
  identities remain unrecorded. JSON uses `cost_usd` or `cost_usd_reason`,
  `list_equivalent_usd` or `list_equivalent_reason`, and
  `list_equivalent_basis`.
- **Cache classes are priced at their own rates** (`cache_read` /
  `cache_write` per-M rates from the price map); a missing cache rate falls
  back to the input rate (LiteLLM's convention). Cache reads never count
  toward a context-window gauge.
- **One price source, zero hand-typed prices.** The community-maintained
  LiteLLM `model_prices_and_context_window.json` map is THE price source:
  `llm update-pricing` fetches it deterministically (no page scraping, no LLM
  extraction), diffs it against the registry behind a 10× outlier guard, and
  persists per-model rates (including cache classes) to the pricing cache.
  Skill prose uses qualitative tiers (cheap/moderate/expensive), never
  dollar literals.
- **Every invoked call counts.** `resolveResponseCost()` prices retained
  physical `calls`, including failed SDK and context retries. A missing
  constituent makes that column's total unknown; bases and original usage
  remain available. Judges, synthesis and abandoned race calls follow the
  same rule through `aggregateCosts()`. Subscription routes do not state an
  API-key charge, and cache replay does not restate the original bill.

## --json envelope

Every command supports `--json` for pipe-friendly output. JSON line on stdout,
all progress on stderr:

```bash
bun --no-env-file tools/llm.ts "ping" --json | jq .file
```

Pro panels report `completed` only when every requested opinion and required
judge pair returned. A missing opinion or judge produces `incomplete` and
exit 1; no returned opinions produce `failed` and exit 1. Returned opinions
and available verdicts remain in the report and A/B log before that exit.

The envelope's `completion` record names the requested slots and models,
returned slots, missing slots with causes, and required, returned, or failed
judge pairs. `--no-judge` waives judge pairs while still requiring every opinion.
An explicit `--model` call requests one model and can complete on its own.

The last stderr line includes the report path and a targeted follow-up command
for missing work. That command reuses the saved report rather than paying for
the whole panel again. A partial review can instead be handed on with its
returned/requested count and judge state stated explicitly.

## Quota tracking

Surface key allowances, usage, and rate limits per provider. An ordinary
OpenRouter key exposes its allowance, while wallet credit remains unknown.
Two layers, both opt-in.

### `bun --no-env-file tools/llm.ts quota` — one-shot snapshot

```
Provider         Allowance / Usage   Rate Limit         Last Used
---------------------------------------------------------------
OpenAI           $300 / $700/mo     50K TPM, 500 RPM   2026-04-27 07:43
OpenRouter       $48 key allowance remaining; wallet unknown   100 RPM   (live)
Anthropic        (header-only)       100K TPM           2026-04-27 02:30
Google Gemini    (no quota API)      —                  —
xAI (Grok)       (no quota API)      —                  —
```

- **OpenRouter** — live `GET /api/v1/auth/key` (no admin key needed). Reports key limit, remaining key allowance, and key usage; a null limit means no key limit. These values do not reveal wallet credit or monthly spending.
- **OpenAI** — tries `/v1/organization/usage/completions` (admin key required); falls back to cached rate-limit headers
- **Anthropic** — header-only (no balance endpoint); shows the most recent `anthropic-ratelimit-*` headers from cache
- **Google / xAI / Perplexity** — no quota API; row says so
- **Ollama** — skipped (local)

`--json` emits a structured envelope:

```bash
bun --no-env-file tools/llm.ts quota --json | jq .snapshots
```

### `--quota` flag on existing commands

Captures rate-limit headers from THE call you just made and drops them into
the JSON envelope. Zero extra HTTP — the headers were already on the
response. The runtime cache (`~/.cache/bearly-llm/last-quota-by-provider.json`)
is updated unconditionally so `bun --no-env-file llm quota` always has fresh fallback data
even when `--quota` wasn't set.

```bash
bun --no-env-file tools/llm.ts "ping" --model gpt-6.1-terra --json --quota | jq .quota
# {
#   "remainingRequests": 487,
#   "remainingTokens": 145000,
#   "resetRequestsAt": "2026-04-27T08:00:00Z",
#   "resetTokensAt": "2026-04-27T07:45:00Z"
# }
```

**Why opt-in**: rate-limit headers bloat default JSON output for callers
that don't care. `--quota` keeps the canonical envelope tidy; the cache
update is unconditional for the on-demand `bun --no-env-file llm quota` view.

## Context

```bash
# From string
bun --no-env-file tools/llm.ts --context "relevant code" "question"

# From file
bun --no-env-file tools/llm.ts --context-file ./src/module.ts "Review this"

# Include session history
bun --no-env-file tools/llm.ts --with-history "topic"
```

## Output

Response always written to a file. JSON metadata on stdout (more fields with
`--json`):

```json
{
  "file": "llm-abc12345.txt",
  "model": "GPT-5.4",
  "tokens": { "prompt": 1234, "completion": 567 },
  "cost": 0.02,
  "durationMs": 3200,
  "responseId": "resp_abc",
  "status": "completed"
}
```

`status` ∈ `completed | failed | background | recovered`. Dual-pro emits
per-leg `a`, `b`, and (when `--challenger` enabled) `c` envelopes plus a
`judge` block with rubric scores. Read the output file — streaming tokens go
to stderr only in interactive terminals.

When pairwise judging fails to parse, both returned opinions remain available
without a ranking. Stderr names the pair, model/provider, parsing or schema
cause, and a `<output-file>.judge-<pair>.json` artifact. The artifact retains
the complete normalized judge response (including content and available usage,
reasoning and response ID), the full parser cause, and explicit names of
metadata unavailable from the adapter. It is not a capture of the provider's
wire response. Empty content, missing JSON objects, malformed JSON and schema
failures are distinguished. A failed artifact write is reported explicitly.

### `file` field — relativized by default

The `file` field is relativized to avoid leaking absolute `/tmp` paths
(which carry username, hostname, and project hashes embedded in temp dir
names) into CI logs and log aggregators (Splunk, Datadog, etc.).

- **Default**: basename only (or cwd-relative path when the file lives
  under cwd). E.g. `/tmp/llm-abc.txt` → `llm-abc.txt`,
  `<cwd>/out/llm-x.txt` → `out/llm-x.txt`.
- **`--full-paths`**: restores the absolute path verbatim. Use this when a
  consumer needs to `cat` the file from a different cwd, or for debugging.

```bash
bun --no-env-file tools/llm.ts "ping" --json | jq .file              # "llm-abc.txt"
bun --no-env-file tools/llm.ts "ping" --json --full-paths | jq .file # "/tmp/llm-abc.txt"
```

The actual file location is unchanged — only the envelope's surface
representation. The output dir is still `os.tmpdir()` by default
(`BEARLY_LLM_OUTPUT_DIR` overrides). To resolve the basename back to a
full path: `path.join(os.tmpdir(), envelope.file)`.

## API Keys

Set the API keys for providers you want to use:

```bash
export OPENAI_API_KEY="sk-..."
export GOOGLE_GENERATIVE_AI_API_KEY="..."
export XAI_API_KEY="..."
export PERPLEXITY_API_KEY="pplx-..."
```

## Environment Variables

- `LLM_DUAL_PRO_B=<modelId>` — swap leg B of dual-pro (default `moonshotai/kimi-k2.6`). Use for head-to-head A/B sprints; e.g. `LLM_DUAL_PRO_B=gpt-5.5-pro` pairs two frontier Pros and logs both to `ab-pro.jsonl`.
- `LLM_RECOVER_MAX_ATTEMPTS=<n>` — deep-research recovery poll ceiling (default 600 = 50 min).

## License

MIT
