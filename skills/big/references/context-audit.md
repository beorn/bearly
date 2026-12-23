Read when `/big audit` selects the context branch. Start the user-facing answer with `Branch: audit`.

# Context audit — expand the surface before designing on it

**This is the audit before design, not a single tool call.** The former `/prime` command is this branch. The lead
owns one evidence note and the decision it supports; four phases are required, conditional tool suggestions are not.
Repository authority and write rules still apply, and linked skills own their own procedures; this branch grants no
write authority.

An operator-quoted artifact name or key word is a search key: recall the literal phrase before relying on a
remembered decision. If it cannot be recovered, record the evidence gap; do not infer the missing ruling.

## Phase 1 — enumerate hypotheses (mandatory)

**Cover every category below, then add at least five distinct free-form hypotheses** — eighteen or more entries.
Freely added rows must make distinct claims that challenge the framing or the proposed solution; a category's
paraphrase does not count as an extra row. The prompts are discovery aids, not finished hypotheses: turn each into a
testable claim with the row contract below.

| Category | Discovery prompt |
|---|---|
| **Existing types** | What types in this package already shape similar data? |
| **Existing functions** | What functions already do similar work, and what is their API surface? |
| **Existing exports** | What is the public surface today? |
| **Filename-stem grep** | Is there a parallel implementation under a `frame*`/`trace*`-style name? |
| **Accepted decisions** | Was this already decided? `/hh/docs/@adr/`, then `docs/decisions/` and `.claude/arch-decisions/` as legacy evidence, verified against current code, `pm/about/` and `pm/pm-plan.md`. For core-model or architecture work, read these whole before drawing or answering: the product's `docs/adr/`, `laser/principles.md` § composed and `hub/composition.md`, plus the product's glossary, its layers test if it has one (Hightea: `tests/layers.ts`) and that day's rulings. |
| **Prior beads** | Has this come up before? `hh-km bd query <topic>` + `bun recall <topic>`. |
| **Design docs + guide** | READ (not just grep) the canonical guide AND the design doc — a redesign without them repeats invent-the-existing-thing. |
| **House doctrine** | Which `laser/principles.md` slugs govern the change? Read the doctrine and exemplars they cite, and open one sibling product that already does it; a departure is a finding. |
| **Git log** | Was a similar API tried and reverted? Inspect path and symbol history in the owning repository. |
| **Callers and usage** | Who uses the current surface, and what would the change break? |
| **Invariants and tests** | Which invariant or test would the new design have to preserve? |
| **Naming and vocabulary** | Does `GLOSSARY.md` / `pm/about/` already name this concept? |
| **Prior art (web)** | What do comparable tools do, with an authoritative source? |

**Row contract.** Each row carries an id and kind, the claim, its plausibility, the design consequence if true, and
one distinguishing check with the observation that would refute it. A topic label or a question alone is
insufficient. Keep every category visible: an applicability hypothesis can be refuted by evidence that the category
does not apply — record the actual check and reason. Known facts need current evidence, not a ceremonial repeat
search. Initially mark unchecked rows `unresolved`; fill evidence and blocker fields in Phase 2.

## Phase 2 — gather and verify (mandatory)

Use direct tools for a check one read or command can settle, and batch independent checks. Delegation is optional:
dispatch only bounded work that runs alongside useful local work and saves more than dispatch plus review costs.
Choose the task tier through [/tent § Parallel fan-out](../../tent/SKILL.md#parallel-fan-out-max) — routine, standard, advanced or critical — and never require
fan-out to satisfy this branch.

| Evidence | Direct check | When delegation helps |
|---|---|---|
| Types / functions / exports / filename stems | Search symbols and files, then read implementations, entry points and callers | A broad package audit, routine reader |
| Decisions / prior beads | Read current decisions; query task records and session recall | A bounded history search, routine reader |
| Design docs + guide | Read the canonical guide and design document; grep locates passages but does not replace reading | Several independent documents, routine reader |
| Git history | Inspect path and symbol history in the owning repository | Independent historical investigation |
| Web prior art / conventions | Authoritative documentation plus actual local use | Multi-source comparison, routine researcher |
| Cross-platform | Declared support plus runtime evidence or isolated tests | Platform-specific research; a package page is not runtime proof |

For each check, record the queried scope, the determining observation and the reachable source with revision,
runtime or decision identity. Reused evidence stays current only while its determining inputs are unchanged —
age alone proves neither freshness nor staleness. Split a mixed claim rather than calling it partly supported.
Bound reads by paths, fields and output limits; report missing resources, exclusions and truncation, and retrieve
omitted determining evidence before deciding. Narrow by the question, never by favourable findings. Experiments stay
isolated within existing authority; live interactive probing belongs to [/tests § Exploratory probing](../../tests/SKILL.md#exploratory-tui-probing-explore).

A relied-on "none found" needs an independent check of the same absence claim even when the first search was a
quick command: read docs and a real usage site, or change method/scope so a false negative would show. Repeating the
same query is not independent. Check exit status — a failed command is not zero matches ([false-zero incident](/hh/docs/lessons/2026-05-29-structured-concurrency-adoption-orphaned.md)).
Before citing an absent persisted fact, inspect the source store's bytes at its resolved location: an empty consumer
read establishes only what that consumer saw. Record path, time window, query and exclusions; if the store cannot be
read, report unavailable evidence instead of absence.

STOP gathering as **ready** (complete checked coverage, no decision-changing unknown) or **blocked** (record the
attempted checks, inaccessible evidence or needed decision, and the next action and owner). A blocked run may return
its note or request a decision; it has not passed the design gate, and must not be called "not applicable".

## Phase 3 — integrate (mandatory, write the synthesis)

Update every row to `supported`, `refuted` or `unresolved` with observed evidence or an explicit
unavailable-evidence reason. For each unresolved row say whether it could invalidate the decision and why; a
scope question that changes the design blocks too. An inapplicable category stays visible as a refuted applicability
claim with its check. Preserve contradictions — never drop an inconvenient row.

**Write the context summary BEFORE proposing the design**; that written artifact is what makes the branch
enforceable. Append it to the same evidence note. Compress prose, not coverage: the full table stays linked.
Replace placeholders with findings, a checked absence or an explicit blocker; never invent entries to fill a section.

```markdown
## Context — <topic>

Prior: <requirement, design or decision found, or "none found in <where searched>"> — <link to its umbrella issue; every "Prior:" line carries one>

### What already exists
- `<API name>` in `<file>` — <one-line description of the surface>

### What's missing
- <gap the new work would actually fill>

### Industry / prior art
- <tool> does <X> — <link>; <prior attempt> tried <Y> at <SHA>, reverted because <reason>

### Cross-platform notes
- <platform>: <status>

### Design implications
- <what the existing surface forces>; <what the missing piece must compose with>; <what NOT to redesign>

### Primitive moves
Asked against the nouns in /hh/GLOSSARY.md and pm/about/ — evidence, or "none (checked: <what was searched>)":
- create: <primitive the evidence shows missing, or none>
- combine: <two primitives that are one thing, or none>
- delete: <dead or duplicated primitive, or none>
- expand: <surface too narrow for its callers, or none>

### Open questions for the user
- <only questions that affect scope>
```

Then select the Phase 4 outcome. A ready result constrains the next design; a blocked one states what must resolve.
An existing design is provisional: check it against the evidence instead of justifying it retroactively.

## Phase 4 — hand off or implement

Apply in order:

1. **Blocked** — an unresolved hypothesis could invalidate the decision, required evidence is unavailable, or an
   authority is missing: return the note with the next check or decision request. Do not hand off a design or start
   implementing one.
2. **Architectural decision** — the change alters identity, storage/persistence or loading contracts, public API
   surface or the data model: run [/spec](../../spec/SKILL.md) before choosing or implementing. Inspecting or using an
   unchanged API does not trigger this; introducing or changing its contract does.
3. **Ready** — use the audited primitives, or design the demonstrated gap and implement within existing authority,
   citing the evidence note. Keep accepted work with its current owner; create a child only for independently
   deliverable work the current task uncovered.

When the user asks to share vocabulary, review the approach or stay aligned, run
[/prime-the-user](prime-the-user.md) after synthesis and before implementation, appending its object model,
worktree/files, verification and approach to the same note.

Return a concise result: link to the complete note, the ready/blocked/architecture outcome, and any scope-changing
question. If the conversation holds the note, include the full table and synthesis there. To the operator, give each
ADR, ruling or reviewed design its standing (draft, `@cto` GO, built in code) and call it input, never "decided".

## Pairs

- [/spec](../../spec/SKILL.md) — the decision protocol that uses this audit.
- [/trouble § Root cause](../../trouble/SKILL.md#root-cause-why) — digs DOWN through cause; this branch widens OUT across surface.
- [/trouble § Session history](../../trouble/SKILL.md#session-history-recall) — `bun recall "<topic>"` is one of the Phase-2 gatherers.
- [/tests § Exploratory probing](../../tests/SKILL.md#exploratory-tui-probing-explore) — live interactive probing; the audit inspects without modifying.
