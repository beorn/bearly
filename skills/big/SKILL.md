---
name: big
effort: max
description: "Route structural reframing, decision option analysis, stuck-work research, and the context audit before design through distinct branches."
# prettier-ignore
triggers: ["/big", "think bigger", "reframe", "fix feels wrong", "same area keeps breaking", "complete staff work", "options", "analysis", "decision", "tradeoffs", "compare", "which approach", "how should we", "stuck", "fresh perspective", "step back", "rethink", "going in circles", "each fix breaks something", "tried everything", "context", "expand", "prior art", "review-before-design", "have you reviewed the API", "did you check existing primitives", "/prime", "$prime", "/plat", "plat", "plateau", "quality gap", "lens", "/prime-the-user", "prime the user", "prime me", "same vocabulary", "taxonomy", "object model", "context before coding", "verification commands", "/discuss", "discuss", "pause implementation"]
argument-hint: "[decide <question> | unstuck <problem> | audit <topic> | <problem to reframe>]"
benefits-from: [recall, arch, tent, gbrain]
escalate-to:
  { spec: "reframing reveals a missing abstraction, layer boundary or a design decision to ratify", silvery: "root cause is in the rendering pipeline design" }
---

# /big - Think Before Building

`/big` has four distinct branches: structural reframing, decision option analysis, stuck-work research, and the
context audit before design. It is not an LLM tool. Choose the branch before following a protocol.

## Branch selection

1. Explicit `/prime <topic>` is an alias for `/big audit <topic>`. Explicit `/big decide <question>` reads [the decision protocol](references/decision.md) and returns its option
   matrix. `/big unstuck <problem>` reads [the unstuck protocol](references/unstuck.md) and returns its research
   packet. `/big audit <topic>` reads [the context audit](references/context-audit.md) and returns its evidence note. The three absorbed modes keep their own protocols: [plat](references/plat.md) is the inside quality-lens pass, [prime-the-user](references/prime-the-user.md) the user-facing alignment note, [discuss](references/discuss.md) the pause-and-capture mode.
   Bare `/big` runs the reframe loop below.
2. Without an explicit command, select `decide` for unambiguous option-analysis intent, `unstuck` for unambiguous
   stuck-implementation intent, and `audit` when the question is *"does this already exist, and what does it
   constrain?"* before a new interface, type, primitive or redesign. If two fit, ask which output is needed before
   running either. Otherwise use the reframe loop.
3. Start the user-facing answer with exactly `Branch: decide`, `Branch: unstuck`, `Branch: audit`, or
   `Branch: reframe`, so the chosen protocol is visible.

## Resolver

### Always Read

- [[#Branch selection]] - select one output protocol before work.
- [[#Operating Loop]] - the required reframe loop for the reframe branch.
- [[#Final Shape]] - the required synthesis format for the reframe branch.
- [[../agent-system/references/resolver|resolver quality plateau]] - use when this change alters routing or ownership.

### By Intent

- [[#Fan Out]] - use when many hypotheses can be checked independently.
- [[#External Review]] - use before trusting your own frame.
- [[#Context Audit]] - use before designing on a surface you have not audited.
- [Decision protocol](references/decision.md) - read for the `decide` branch.
- [Unstuck protocol](references/unstuck.md) - read for the `unstuck` branch.
- [Context audit](references/context-audit.md) - read for the `audit` branch.
- [[#Reframe Vs Unstuck]] - use when choosing between design reframe and implementation unsticking.

## Problem

$ARGUMENTS

For the reframe branch, if no arguments are supplied, infer the problem from the recent conversation: what kept
breaking, what felt fragile, or what the user just rejected. Do not ask what to think about.

## Principles

- Stop patching long enough to name the design that would make the bug impossible.
- Generate hypotheses before exploring any single one. Breadth first, depth second.
- Hypotheses are framings, not fixes: missing abstraction, wrong owner, missing invariant, wrong layer, deletion,
  inversion, composition, unification, lifecycle/API shape, prior art.
- Ground every surviving hypothesis in code, command output, history, or a concrete external view.
- **Audit the surface before designing on it.** Before inventing a primitive, inspect the existing API,
  implementation, callers, accepted decisions and canonical design; the audit prevents rebuilding an existing
  concept or designing from an unverified claim of absence.
- End with action: DO the obvious low-risk work; ASK for architectural or product-direction calls.

## Operating Loop

### 1. Frame Five Ways

Write 1-2 sentences for each:

1. User words: what they literally saw or said.
2. System invariant: what state transition or guarantee failed.
3. Architecture: which layer boundary leaked, crossed, or was missing.
4. History: run `@in -- bun recall "<keywords>"`; summarize recurrence and prior attempts.
5. Counterfactual: in a well-designed system, why would this problem be impossible?

### 2. Generate Round 1

Write 10-20 numbered hypotheses before exploring any of them. Force breadth across these categories: missing
abstraction, wrong ownership, missing invariant, unnecessary complexity/deletion, wrong layer, prior art, inverse
design, composition, unification, and lifecycle/API shape.

### 3. Validate

For each hypothesis, spend 2-5 minutes:

- grep/read the relevant files or docs;
- estimate blast radius and whether the change is additive, replacement, or rewrite;
- mark it `NARROW` (this bug only), `BROAD` (bug class), or `REFRAME` (invalid state becomes impossible).

### 4. External Review

Get at least one outside view unless the user explicitly said not to or the tool is unavailable. Lead with
symptoms, include full relevant files when possible, and ask discovery questions instead of confirmation questions.

- `/pro` - design review with multiple legs and a judge.
- `/ask` - quick prior art or second opinion.
- `/deep` - web/prior-art research with citations.
- `/big decide` - internal option matrix when no external call is warranted.

For silvery/km/ag topics, include `/hh/docs/silvery-positioning-brief.md` in `/pro`, `/ask`, or `/deep` context.

### 5. Synthesize

Write 3-5 sentences: which hypotheses survived, what pattern they share, which new question appeared, and which
frame now looks wrong or too small.

Repeat one more generate -> validate -> synthesize round if no high-confidence `REFRAME` or `BROAD` option has
emerged. Stop when the synthesis stops changing or a clear reframe wins.

### 6. Act

Classify outcomes:

- DO now: narrow fix with tests, missing invariant, dead-code deletion, or a reframe bead with a strong first
  paragraph.
- ASK: changes touching 3+ packages, public API/user behavior, product direction, or conflicts with in-flight work.

Do not stall on ASK items when a low-risk DO item is already clear.

## Context Audit

Use the `audit` branch — [the context audit](references/context-audit.md) — before any new interface, type,
primitive or public name, and before a redesign or rework of an existing system. Reading its guide and design docs
and surveying real adoption **is** the audit. It also runs before a root-cause analysis or `docs/lessons/` entry
about a system, before filing a foundational bead (silvery / arch / storage / km-core), and when the user asks
*"have you reviewed the API?"*.

Shape, in one paragraph: enumerate thirteen categories plus five free-form hypotheses with a distinguishing check
each, gather evidence with the check that could refute it, then **write the context summary before proposing a
design**. Stop gathering as **ready** or **blocked**; a blocked note has not passed the design gate. A ready result
uses the audited primitives, or designs the demonstrated gap; a change to identity, storage or loading contracts,
public API surface or the data model routes through `/arch` first. On hand-off, give each ADR, ruling or reviewed
design its standing (draft, `@cto` GO, built) and call it input, never "decided".

**Exemptions** — only absent explicit invocation or an architectural trigger: a single-file localized fix under
about 30 lines with a clear cause; a mechanical rename or migration that preserves contracts (`/refactor migrate`);
and reuse of a prior audit for the same decision with unchanged determining inputs. Reusing an audit means the
complete category-plus-five table, completing missing entries and revisiting changed API, runtime or authority facts
without replaying checks whose evidence is still current. When three or more changes share one family, the first
writes a short cited reading packet and the rest audit from it; the seat merging a change to a cited line refreshes
the packet.

## Quality plateau (plat)

Run after a substantial edit pass, before `/commit`, or whenever the question is *"are we at the quality plateau yet?"* — while the patterns are still in working memory. **On any load-bearing area, pair it with [/pro](../pro/SKILL.md)**: this is the inside view (our lenses over the domain), `/pro` the outside one (how the field solves it), and neither substitutes for the other. The plateau target, the lens catalogue, qualification, the gap report and its fixes: [plat](references/plat.md).

## Prime the user (prime-the-user)

Before substantial multi-file UI, refactor or architecture work — or when the user asks for "taxonomy", "object model", "the same vocabulary", "which files are involved" or "how do I verify this" — write the alignment primer: the object model in our own terms, the files and worktree, the exact verification commands, the approach, the assumptions, and the open questions. The audit branch gathers internal context for you; this note is the external one for the user. Shape and minimum checks: [prime-the-user](references/prime-the-user.md).

## Discuss before building (discuss)

When implementation should pause for a design or understanding conversation, checkpoint the context first, keep discussion mode read-only, and capture the decision the conversation reaches — what was decided, what was rejected and why, and the next action — before resuming. A discussion that ends without a captured decision is a round trip lost. Commands, mode rules and the capture shape: [discuss](references/discuss.md).

## Final Shape

Use the L0-L5 rubric from [[../../../hub/quality-rubric]] rather than percentages:

- L0 workaround/env tweak
- L1 runtime guard
- L2 invariant plus diagnostics
- L3 API/lifecycle makes invalid state hard
- L4 architecture makes invalid state impossible
- L5 old workaround code deleted plus property/fuzz coverage

Return this:

```markdown
Branch: reframe

### Reframing: <problem>

**The real problem is**: <one sentence>
**Current level -> target level**: Lx -> Ly
**The solution that makes it unnecessary**: <1-3 sentences>
**What it solves beyond this bug**: <related bug classes>
**Effort**: <files/packages/risk/phases>
**First step**: <smallest aligned move>

## Actions

### Doing now

1. <low-risk action>

### Need your call

1. **<decision>** - <why, effort, recommendation>
```

## Fan Out

When hypotheses are independent, validate them in parallel. Give wave workers the explicit task tier `routine` —
fan-out never inherits the parent binding; wave-2 deep dives may use `advanced` only when the top questions need
judgment. Prompt each worker:

```text
Hypothesis: <H>. Validate against the codebase by grepping <paths> and reading <files>. Return <=150 words: evidence for, evidence against, confidence 0-1, and 1-3 follow-up questions.
```

Integrate wave 1 into a ranking; send wave 2 only for the top 2-3 questions.

## Reframe Vs Unstuck

- Bare `/big`: the frame or design is suspect; output is a reframe plus DO/ASK actions.
- `/big unstuck`: implementation is stuck; output is an external second opinion plus a concrete plan.
- `/big audit`: you are about to design on a surface; output is the evidence note plus a ready/blocked outcome.

Use the reframe branch when the problem should not need to exist. Use the unstuck branch when the problem is that
you are stuck implementing. Use the audit branch when you cannot yet say what already exists.

## Anti-Patterns

- Jumping to the first plausible hypothesis.
- Generating only fixes, with no deletion/inversion/unification options.
- Asking external review to confirm your diagnosis instead of explaining symptoms.
- Skipping code/history checks.
- Designing a primitive without the audit.
- Proposing a rewrite without a narrow fix or reframe bead.
- Ending without DO/ASK actions.

## References

[[../trouble/SKILL|/trouble]], [decision protocol](references/decision.md), [unstuck protocol](references/unstuck.md),
[context audit](references/context-audit.md), [quality plateau](references/plat.md), [prime the user](references/prime-the-user.md),
[discuss](references/discuss.md), [[../pro/SKILL|/pro]], [[../../../../hub/quality-rubric]]
