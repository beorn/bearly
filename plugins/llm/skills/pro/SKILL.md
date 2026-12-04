---
description: "Multi-leg dual-pro dispatch (config-driven fleet: mainstays + split-test slots) — second opinions, code reviews, architectural advice. Parallel models judged on a rubric. Heavier than /ask."
argument-hint: ["<question>" | review [<package>] [--deep]]
---

# /pro — multi-leg second opinion + code review

Parallel multi-model dispatch with a cheap judge — for hard problems where one model isn't enough. **Use `/ask` for quick single-model questions (~$0.02). Use `/pro` for frontier disagreement and judged review** — cost tracks the configured fleet (all-OpenRouter configs run well under $1/round; the baked OpenAI fallback ~$5-15; every run prints its actual cost).

The fleet is CONFIG-DRIVEN: `~/.config/llm/dual-pro-config.json` (documented inline — mainstays, split-test pool, judge) is the source of truth; this file must not assert model names. With no config the baked fallback is `gpt-5.4-pro` + `moonshotai/kimi-k2.6`. Verify with `bun --no-env-file llm pro --help` before relying on cost or model claims.

**Keywords**: pro, /pro, ask pro, second opinion, code review, dual-pro, multi-leg

## Decision table

| User says                  | Mode                       | Command                                                                         |
| -------------------------- | -------------------------- | ------------------------------------------------------------------------------- |
| `/pro "question"`          | multi-leg dispatch + judge | `bun --no-env-file llm pro -y --no-recover --context-file <ctx> "question"`                   |
| `pro, <question>`          | multi-leg dispatch + judge | same — casual form                                                              |
| `/pro review <pkg>`        | code review (fast)         | `bun --no-env-file llm pro -y --no-recover --context-file <pkg-ctx> "review <pkg>"`           |
| `/pro review --deep <pkg>` | code review (deep)         | add `--deep` to the above — promotes to `/deep` semantics                       |
| `/pro review` (no arg)     | discover + cost            | see [discover.md](discover.md) — package scan + cost estimate + AskUserQuestion |
| `/pro "q" --no-challenger` | cheaper 2-leg mode         | skips the rotating challenger                                                   |

## Cost guidance

- Direct query (mainstays + split-test slots from the config): cost tracks the configured fleet — all-OpenRouter configs run **well under $1/round**; the baked OpenAI fallback is **~$5-15**
- Before expensive legs fire, `/pro` runs one cheap quota/auth probe per provider and fails loud with the key or billing fix. Each leg has a 15-minute ceiling; set `LLM_LEG_TIMEOUT_MS` to override it.
- Use `--no-challenger` or a single `--model <id>` when a cheaper review is enough.
- Single-model override (`--model <id>`): pricing of that one model
- Fast code review: usually same 3-leg cost unless you override model/challenger
- Deep code review (`--deep`): ~$2-5 (uses `/deep` infrastructure)

## Context-file rules

- **Always `--context-file`, never `--context`** — backticks, `$(...)`, and unmatched quotes in source code break shell quoting.
- **Pass full files, not snippets** — the trimmed-out section is often where the bug is.
- **Always include the silvery positioning brief** for any silvery-related question: `--context-file docs/silvery-positioning-brief.md` (or paste the "What silvery is" paragraph).
- For code reviews: include source + types + callers + test code + exact error output.

## Recovery

- `--no-recover` by default — avoid stale recovered responses from prior unrelated calls.
- For `--deep` runs (fire-and-forget, exit ~5s): recover with `bun --no-env-file llm recover <id>` (interactive) or `bun --no-env-file llm await <id>` (silent block, prints final file path — better for background tasks).
- Never restart an interrupted deep run — it continues server-side at OpenAI. Just recover.

## Incomplete reviews

- Read Pro's JSON line on stdout even after exit 1. `incomplete` means a requested opinion or required judge pair is missing; `failed` means no opinion returned. The envelope's `file` field points to the separate text report. Missing or unreadable JSON is an error, never completion.
- The saved report and A/B log retain returned opinions and available verdicts. The envelope's `completion` record names requested models, returned opinions, missing causes, and required, returned, or failed judge pairs.
- With `--no-judge`, all requested opinions yield `completed`, exit 0, with judging waived; a missing opinion still yields `incomplete`, exit 1. A `--model` result completes only its own one-model request. Neither result supplies the judging needed for a multi-model judged approval.
- Recover only missing work with the targeted command on the last stderr line, which reuses the saved report. Do not rerun the whole paid panel.
- Or hand on a partial review: give the returned/requested count, list missing models and judge pairs, and say `unjudged` if no verdict exists or judging is unfinished. Example: `partial, 1 of 2 opinions, unjudged; missing model B`. Keep available scores with that qualification.
- A targeted follow-up writes a separate result; it does not edit the original report or completion record. Collect retained and new results in the approval packet. If approval requires a complete judged review, wait until that packet contains every required opinion and judge result.

## Dual-pro mode (multi-leg dispatch)

`bun --no-env-file llm pro "..."` fires **the config's mainstays plus split-test slots** in parallel by default. A judge model rates all legs on a rubric (specificity / actionability / correctness / depth). A/B log at `~/.claude/projects/<project>/memory/ab-pro.jsonl`.

**Cost dials**: `--no-challenger` (skip leg C, back to 2-leg mainstays only), `--no-judge` (skip rubric scoring), `--challenger <id>` (override rotation), `--exclude <id>` (remove one challenger), or `--model <id>` for a single-model call. `--json` gives a pipe-friendly envelope.

The 4-leg shape (2 mainstays + 2 split-test slots: slot C explores the pool, slot D re-faces the most recent winner) is live when `dual-pro-config.json` defines a split-test pool; each slot is documented inline in the config.

**Admin** (read-only or interactive — no API spend unless `--backtest` fires):

- `bun --no-env-file llm pro --leaderboard` — ranked table from ab-pro.jsonl
- `bun --no-env-file llm pro --promote-review` — interactive promotion flow with sample queries
- `bun --no-env-file llm pro --backtest [--quick] [--no-old-fire] [--sample N]` — replay history through OLD vs NEW config; apples-to-apples promotion gate

## Anti-patterns

- Using `/pro` for a quick question → use `/ask` (~$0.02). `/pro` is for hard problems where you want 3 models to disagree.
- Using `/ask` for code review → use `/pro review <pkg>` so the rubric judge anchors quality.
- Skipping the positioning brief on silvery questions → answers default to "TUI library author" framing.
- Using `--context` instead of `--context-file` → shell quoting breaks on backticks / `$(...)` in source.
- Forgetting `--no-recover` → stale results waste money.
- Restarting an interrupted `--deep` call → wastes $2-5, response is still completing remotely.
- Assuming this doc's fleet is current → the CONFIG is the truth (`~/.config/llm/dual-pro-config.json`). Check `bun --no-env-file llm pro --help`, and use `--no-challenger` / `--model` when cost matters.

## Companion docs (multi-package review rounds)

Daily usage (`/pro "question"`, `/pro review <pkg>`) is fully covered by the decision table above. For the deeper PM-shaped flow — review all packages, triage findings, dashboard history — load these:

- [discover.md](discover.md) — package scan, cost estimate, history check, AskUserQuestion selection
- [review.md](review.md) — context-file building, fast vs deep dispatch, parallel execution patterns
- [triage.md](triage.md) — P0/P1/P2/P3 classification, per-package + per-finding bead creation
- [history.md](history.md) — `history.jsonl` schema, staleness detection, recurring-pattern aggregation

These helpers were briefly removed in a 2026-04-27 simplification pass (@hh/tooling/12145-pro-skill-strip) and restored after the regression was caught — the `history.jsonl` file has real entries, the workflow is in active use.
