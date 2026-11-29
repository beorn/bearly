# Prime the user (prime-the-user)

_Folded from the retired `/prime-the-user` skill (#29379). Entry point: [SKILL.md](../SKILL.md) § Prime the user._

Read [/agent-system](../../agent-system/SKILL.md) before editing this doc.

Use this when the user asks for shared vocabulary, taxonomy, object model,
"what files are involved", "how do I verify this", or asks you to explain the
context before code. Also use it proactively before substantial multi-file UI,
refactor, or architecture work when misalignment would waste a round-trip.

`/prime` is internal context gathering for the agent. `/prime-the-user` is the
external alignment note for the user.

## When To Use

Use before implementation when:

- the task touches multiple files, packages, worktrees, or live components
- the user will review a UI, story, CLI surface, API shape, or workflow
- terms are overloaded or newly coined
- the user asks for "taxonomy", "object model", "same vocab", or "where are we"
- you are about to make an approach choice the user may reasonably redirect

Skip for tiny, obvious one-file edits unless the user explicitly asks.

## Primer Shape

Keep it short and concrete. Label unknowns instead of pretending they are known.

```markdown
**Object Model**
Small noun list or ASCII diagram. Define the objects, relationships, and state
owners in the user's vocabulary.

**Work Surface**
- Worktree: `<absolute path>` on `<branch>`
- Files: `<file>` — why it matters
- Boundaries: what is not being changed

**Verification**
- `<command>` — what it proves
- `<command>` — what it proves

**Approach**
One paragraph or 3-5 bullets: intended sequence, assumptions, and any decision
that affects scope.
```

## Minimum Checks

Before presenting the primer, gather enough facts to avoid vague context:

- `git rev-parse --show-toplevel` and `git branch --show-current` for worktree/branch
- `git status --short` for touched files if work is already in flight
- `rg --files` / `rg` for candidate files when the file surface is not obvious
- focused test or run commands from package docs, `AGENTS.md`, or existing tests

If the user asks mid-flight, include the current state: what is already changed,
what is still pending, and which command last passed or failed.

## Object Model Guidance

Prefer project nouns over generic ones. Show relationships when they matter:

```text
StorybookApp
  ├─ nav pane: selects a Story by id
  └─ preview pane
       └─ StoryFrame
            ├─ title band
            └─ story content: live component render
```

Use a diagram only when it makes the relationships clearer. Otherwise a noun
list is enough.

## Anti-Patterns

- Do not dump every file read. Name only files that affect the work.
- Do not use `/prime-the-user` as a substitute for `/prime`; if you have not
  inspected the code yet, say what you still need to inspect.
- Do not ask the user to choose implementation details unless the choice changes
  product behavior, scope, or risk.
- Do not bury the verification commands. The user should be able to run them
  immediately.

## Re-Prime Triggers

Send a short updated primer when:

- the object model changes
- the worktree or branch changes
- a new file/package becomes part of scope
- a verification command changes from focused to broader, or fails unexpectedly
- the user asks a vocabulary/context question while implementation is underway
