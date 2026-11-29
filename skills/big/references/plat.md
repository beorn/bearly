# Quality plateau (plat)

_Folded from the retired `/plat` skill (#29379). Entry point: [SKILL.md](../SKILL.md) § Quality plateau._

Read [/agent-system](../../agent-system/SKILL.md) before editing this doc.

Catches "we just shipped this section, plateau-check before moving on" while patterns are still in working memory. Without this, gaps accumulate as bugs, wrong paths, and slow-down entropy across sessions.

Run after a substantial edit pass, before `/commit`, when something feels not quite done, or anytime you hear yourself ask *"are we at the quality plateau yet?"*

## PAIR /plat WITH /pro ON IMPORTANT AREAS (user rule, 2026-07-31)

**For any load-bearing area, run `/pro` alongside `/plat` — not instead of it.** They see different things and neither substitutes for the other:

- **`/plat` is the INSIDE view.** It sweeps our own lenses over a domain and is unbeatable at "this is under-done / over-done / inconsistent with how we do things here."
- **`/pro` is the OUTSIDE view.** It judges the architecture against how the field actually solves the problem, and it is the only one of the two that can tell you the frame itself is wrong. For a product surface, start from the area's [/research](../../research/SKILL.md) landscape page: its capability table is the gap list against the field.

Use an existing outside verdict when its decision, scope and determining inputs
still apply. Name what changed or remains unanswered before another round.
For a new load-bearing design, run `/pro` first with an open question; retain
its verdict and use it to select the internal lenses. Narrow local/mechanical
work needs no outside panel. Explicit operator budget or seat limits govern
the pass; record reduced coverage and continue the authorized inside review.
Never claim that an inside pass supplies missing required architecture approval.

## The plateau — the target (judge against this, BOTH directions)

The quality plateau = the **smallest, most elegant solution that is still powerful and flexible**, reached by STREAMLINING the underlying design — not by accreting on top of it. /plat drives toward it from **both** sides, not just "what's missing":

- **Under-done** → add what's genuinely missing (incomplete / fragile / untested).
- **Over-done** → REMOVE or streamline. These three over-engineering anti-patterns are FIRST-CLASS gaps, equal to missing ones (each is tech debt, the opposite of the plateau):
  1. **Speculative gold-plating** — generality/features/abstraction nobody needs yet (YAGNI). → cut it.
  2. **Rigid lint/hook rules and refusals** — brittle enforcement, false-positive friction, a hard gate where a warn would do, a refusal in product code where a safe default would do ([`gate-last-resort`](../../../../laser/principles.md): a gate needs a named one-way door; e.g. a control socket refused under `/tmp` instead of created owner-only, 2026-10-08). → soften, narrow, or remove.
  3. **Plastering on messy architecture** — a layer / adapter / flag / compat-shim patched onto a design that should be SIMPLIFIED. → streamline the underlying thing instead of patching over it.

**Scratch work is a lens too.** For a one-off artifact outside a repo, ask first whether it should exist at all; often it should not.

The plateau JUDGMENT — *"is this the smallest-elegant-powerful-flexible form, or is it over/under-built?"* — is the hard 20%. A surface gap-list (what's missing) is the easy 80% any model produces. **Engage maximum extended reasoning for the plateau call** (what to add AND what to remove/streamline); if a higher `/effort` tier is available, this skill wants it. Don't settle for the gap-list.

## Lenses — domain × architectural

A **lens** is any review perspective (vocabulary: [laser/README.md](../../../../laser/README.md)). Two kinds compose here:

**Domain lenses** pick WHAT to look at — a coherent slice of the system with its own vocabulary and plateau criteria, typically spanning multiple files and sometimes packages. Not raw paths.

```
agent-dispatch              @dev/* + claim/ + km-beads/lease.ts + hub/dev/agent-dispatch.md
km bd mutation pipeline     km-storage + repo.updateNode + sync + fs-writer
silvercode L5 chat domain   agent-host-l5/ + ChatEvent + parity-claude
silvery TEA architecture    @silvery/tea/* + commands + signals + selection-focus-plateau
```

Domain lenses auto-discover from `*plateau*.md` beads, `hub/<scope>/design/` directories, the repo's agent instruction surface (`AGENTS.md`, or its local equivalent), and co-mention clusters. Scope tokens (`@km/<scope>`) are the fallback.

**Architectural lenses** are WHAT you look through — the universal catalog from [laser/principles.md](../../../../laser/principles.md) (Validate): **flows** (end-to-end paths, one shape through) · **ownership** (lifetime/supervision hierarchies) · **layers** (the map in all its forms) · **shapes** (domain objects, interfaces, API surfaces) · **machines** (state machines) · **composition** (the factory pipe) · **narration** (the top-down story) · **projections** (isomorphic/derived families) · **performance** · **idiom** (fit with family + world prior art).

**The sweep:** for each qualified domain lens, PICK the applicable architectural lenses (from the unit's shape sheet when one exists, otherwise judged at invocation — declare picks AND skips with reasons), add any custom lenses the domain defines (in its plateau bead / shape sheet, e.g. "sigil integrity" for the vault), and sweep the combined set — together in one pass, or lens by lens for deep dives. Grade each swept lens's distance from the plateau on L0-L5 where a plateau target exists. `<lens-name>` in the argument accepts domain AND architectural lens names.

## Scope and evidence

Start with the current task, edits, friction and retained lens map. When those
already identify the owning goal and plateau target, reuse them and inspect
changed or missing evidence; do not rediscover the estate each invocation.

For an unknown scope, use scoped `rg --files` discovery of plateau records and
design docs, resolve their owning goal, then broaden only if that fails. State
which population was searched; missing expected evidence is an explicit gap.
Any path under a submodule — `ag/`, `km/`, `vendor/*` — names its OWNING
repository in the evidence, because a search run from the parent tree (`/hh/dev`)
returns a silent zero for that submodule's contents; a "not found" from the parent
tree is not evidence of absence.

Load the relevant plateau definition and principle sections once per decision.
The target is [one live concept](../../../../docs/lessons/refactoring.md#quality-plateau);
check [parallel derivation](../../../../docs/lessons/no-parallel-derivation.md) when
multiple paths exist. Cite [spine](../../../../laser/principles.md) slugs; retain
the stated interim precedence of `docs/principles.md` in the overlap zone.
For changed diagnostics, load the Log and Error Messages and Observable by
Default sections of that owner. Follow linked detail when its trigger fires.

Keep tool returns bounded by scope, fields and output budget. Preserve full
determining evidence behind links; declare truncation and read required omitted
content before judgment. A missing plateau target is a finding to define in
the existing task, not an automatic new bead or document.

## Signals (session-primary, all first-class)

Read the active agent's transcript/event source when available, then weight per file → roll up to lens. Use provider-specific sources behind this generic contract:

- Claude Code: `~/.claude/projects/<project>/<session>.jsonl`
- Codex: available conversation summary/tool transcript from the current run, plus local command history when exposed
- Other agents: their native transcript/event log if one exists
- No transcript source: working-tree edits + active bead + user prompts only, with a degraded-mode note

| Signal | Weight |
|---|---|
| Session edits (Edit/Write/Bash touches) | × 1 |
| **Session friction** (linter reverts, fs-writer "safe-write conflict", failed Bash + retry, user redirects, repeated reads) | **× 3** |
| User attention (paths/scope tokens/bead IDs in user prompts) | × 2 |
| Active claim (current task branch + active goal/session evidence) | × 2 |
| Session bd activity (`km bd show/update/create/rename` calls) | × 1 |

Friction dominates because plateau gaps live where code fought back, not where it flowed.

`/plat worktree` widens to working-tree edits + last 6h of authored commits. `/plat <lens>` skips qualification entirely. Falls back to working-tree-only with a degraded footnote if the active agent transcript source is unreadable or unavailable.

## Qualification

Sort lenses by heat. All ≥ 15% qualify (multi-lens output). Single-lens report if only one passes; ask the user to narrow if 4+ pass (too diffuse). Surface cross-lens correlations when two lenses share root-cause friction — usually one fix, not two reports. Include the selected lenses and rationale in the existing review artifact; use qualitative heat when no defensible numeric denominator exists.

## Enrichment (only decision-relevant gaps)

For each qualified lens, use the retained owner, acceptance and evidence links. Read additional parent work, boundary rules, lessons or related beads only where a changed or missing fact could alter the judgment. Keep contradictions and unresolved limits visible.

If no plateau definition exists, state the proposed target in the existing record; a separate artifact needs a distinct owner or durable use.

## Gap report

Per lens, ranked by leverage (the gap that unblocks others ranks first). Each gap carries a **direction** — `[MISSING]` (under-done: add it) or `[STREAMLINE]` (over-done: a gold-plate, rigid lint/hook rule, or plaster-on-messy-architecture to CUT or simplify) — plus priority, file:line, one-sentence problem, concrete acceptance criterion, and **edge of context** (`in-context` mechanical fix vs `partial-context` → the specific missing evidence and its owning investigation). A `[STREAMLINE]` gap's acceptance is usually a DELETION or simplification, not an addition. **Actively hunt `[STREAMLINE]` gaps** — the report's natural bias is toward `[MISSING]`/completeness, and that bias is exactly how over-engineering creeps in. A lens with only `[MISSING]` gaps and zero `[STREAMLINE]` candidates is suspicious — look harder.

## Action

```
[DO]      work the highest-leverage gap now
[CAPTURE] file beads for remaining gaps; acceptance criteria pre-filled
[DOC]     append to hub/<scope>/quality-plateau-gaps.md
          (for lenses without a plateau bead yet)
[SKIP]    snapshot to .km/plat-snapshots/<date>.md, don't act
```

Continue already-authorized implementation or capture in the existing owner. Use the choices above only when the user has not chosen an outcome; do not add an approval step or one bead per finding. In multi-lens runs, keep secondary findings linked to their existing work.

`/plat --do | --bead | --doc` skip the prompt.

## Auto-trigger (post-MVP)

SessionEnd hook, conditional on > 5 Edit/Write tool calls, last 30 min wasn't pure conversation, no `/plat` already run, at least one lens ≥ 25% heat. Until wired, manual only.

## Escalation

| Gap kind | Escalate to |
|---|---|
| Missing test for invariant | `/tests` |
| Architectural rethink | `/big` or `/why` |
| Upstream / external bug | `/tent` upstream-tracking workflow |
| Performance | `/perf` |
| Root cause unclear | `/why` with the unresolved evidence question |
| Missing plateau definition | `/plat --doc` |

## Maintenance

Most useful when the lens registry matches how the codebase is *thought about*; update friction taxonomy and lens discovery sources as they drift.
