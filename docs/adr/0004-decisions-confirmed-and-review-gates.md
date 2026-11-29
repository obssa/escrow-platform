# ADR 0004: Open decisions settled, and how money code is reviewed

Date: 29 Nov 2026 · Status: accepted

On 29 Nov 2026 the owner asked for the open items to be decided on expert judgement rather than waiting for him. This record states each decision and why, so it can be questioned later.

## 1. Decisions confirmed

| Decision                                                                 | Record    | Confirmed because                                                                                                                                                                   |
| ------------------------------------------------------------------------ | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fastify directly, no NestJS                                              | ADR 0001  | Fewer packages on the money path and no build step. The deal code takes its dependencies explicitly, so NestJS's main feature is not needed. Reversible: the HTTP handlers are thin |
| Our own outbox for background work; pg-boss as fallback; no DBOS         | ADR 0002  | Measured. Only our outbox and pg-boss finished the work of a worker that was replaced by another. Ours was also the fastest in the test and adds no packages                        |
| React Router 8 in framework mode for the web app                         | ADR 0003  | Measured. Equal speed to TanStack Start, but taps made before a slow phone has loaded the page still count, and the page works without JavaScript                                   |
| Funding needs a matching provider verify call; a callback only starts it | CLAUDE.md | This is the stricter of the two earlier wordings. It never trusts a callback's content, and it does not lose a payment whose callback never arrives (the scheduled check finds it)  |

## 2. How money code is reviewed

**The problem.** The rule was "the owner reads every money change before production". The owner is the only person, and the code is written by an AI agent, so this made one non-specialist the only check on the most dangerous code. A review by its own author would not be a real control either.

**The decision.** Money code passes three gates. Each catches different mistakes.

| Gate                  | Who                                                                                                                                                  | When                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1. Tests              | Automatic: unit, property and model-based tests on real PostgreSQL, with a coverage floor of 95% (100% today)                                                       | Every pull request; CI blocks the merge on failure                         |
| 2. Independent review | A separate reviewing agent that is given the code and the rules, not the author's reasoning, and must show each finding with a concrete failing case | When each money area is first built, and again before R2                   |
| 3. Human review       | A person who did not write the code: the owner, an engineer he hires, or an external security and code audit                                         | Before live mode is switched on. Live mode cannot be configured until then |

`docs/money-review.md` records each change with its gate 2 and gate 3 status. Gate 3 for the whole money path is planned as an **external audit before the first live deal**. A regulated payment partner or the National Bank is likely to expect one anyway **[Counsel]**, and it is the only gate here that brings a qualified human who is independent of the author.

The first independent review (gate 2) ran on 29 Nov 2026 over everything built so far. Its findings and fixes are recorded in `docs/money-review.md`.

## 3. Branch protection on `main`

Turned on, 29 Nov 2026:

- Changes reach `main` only through a pull request.
- The pull request can merge only when these checks pass: lint, type check, tests, audit and prototype tests; the secret scan; CodeQL. The branch must be up to date with `main` first.
- No force-push to `main` and no deleting it. History stays linear (squash merges).
- No approving review is required, because the owner is the only person on the project and cannot approve his own pull request. When a second person joins, require one approval and code-owner review for the money paths.
- The rules apply to administrators too. In an emergency the owner can lift them in the repository settings; doing so is itself recorded by GitHub.
