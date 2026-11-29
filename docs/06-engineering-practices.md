# 06 · Engineering practices

Status: draft for review · Last checked: 29 Nov 2026

How this codebase is built and changed. Written for one developer working with AI agents, with staff joining later.

---

## 1. Source of truth

- `CLAUDE.md` holds the working rules every agent session must follow.
- `docs/` holds the design. A change to behaviour updates the matching document in the same pull request.
- A decision that is hard to reverse gets a short record in `docs/adr/` (context, decision, consequences).
- Legal and technical claims carry a tag: Confirmed, Verify or Counsel (see `01-system-overview.md`).

## 2. Workflow

1. Work in small steps. One pull request does one thing.
2. Branch from `main`, open a pull request, CI must pass, then merge. No direct pushes to `main` once branch protection is on.
3. Commit messages follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, `refactor:`).
4. The repository owner is the sole commit author. No AI co-author lines, no bot commits.
5. A second agent reviews every change. Every change to `packages/domain`, `packages/ledger`, `packages/payments` or a `funds` module is listed in `docs/money-review.md` for the owner to read. Listing does not block the merge, but no listed change reaches production until the owner has marked it read.
6. Steps run one after another without waiting for approval. Work stops only for something destructive, paid or account-level, a decision that belongs to the owner, or a gate that cannot be passed.

## 3. CI/CD pipeline

| Stage                                                           | What runs                                                             | Status    |
| --------------------------------------------------------------- | --------------------------------------------------------------------- | --------- |
| Lint and format                                                 | Biome                                                                 | Live      |
| Dependency audit                                                | `pnpm audit`, high severity and above                                 | Live      |
| Secret scan                                                     | gitleaks over full history                                            | Live      |
| Prototype tests                                                 | Playwright: every screen, 2 languages, 2 themes, 2 widths, 2 journeys | Live      |
| Deploy prototype                                                | GitHub Pages, only from `main`, only after all checks pass            | Live      |
| Type check, unit, property and integration tests                | TypeScript, Vitest, fast-check, Testcontainers                        | R1        |
| Static analysis                                                 | CodeQL or Semgrep                                                     | R1        |
| Container scan and bill of materials                            | Trivy, CycloneDX                                                      | R2        |
| Signed images, deploy to staging, then production with approval | Sigstore, OpenTofu                                                    | R2        |
| Nightly load and race tests                                     | k6 against the simulator                                              | R2 onward |

Pipeline rules:

- Actions are pinned to a commit hash, with the version in a comment.
- Workflows start with read-only permissions; a job asks for more only when it needs it.
- Dependencies install from the lockfile only. A new package version cannot be installed until it has been public for seven days (`pnpm-workspace.yaml`).
- Tool versions are exact, never ranges.

## 4. Testing

| Layer                    | Tooling                             | What it proves                                            |
| ------------------------ | ----------------------------------- | --------------------------------------------------------- |
| Unit                     | Vitest                              | Pure logic: money, rules, state transitions               |
| Property and model-based | fast-check                          | Ledger checks hold after any sequence of actions          |
| Mutation                 | Stryker on money code               | The tests actually detect broken logic                    |
| Integration              | Testcontainers with real PostgreSQL | Transactions, locks, row-level security, migrations       |
| Contract                 | Generated from OpenAPI              | The API matches its published definition                  |
| End to end               | Playwright                          | Main journeys in a real browser                           |
| Race                     | Custom harness                      | No double release, no lost callback                       |
| Load                     | k6                                  | Targets in `02-architecture.md` at 30,000 simulated users |

Rules: a bug fix starts with a failing test. Domain and ledger code needs at least 95% branch coverage and a mutation score target set in R1.

## 5. Code rules

- TypeScript strict. No `any` in domain, ledger or payments code.
- Money is only ever handled through the `Money` type.
- Domain code has no I/O: no database, network, clock or random calls. Time and IDs are passed in.
- A module reads another module only through its exported interface.
- Every write endpoint requires an idempotency key, checks authorisation in the use case, and writes an audit record.
- No personal data or secrets in logs.
- Database migrations are backward compatible: expand, migrate, then contract in a later release.
- New behaviour ships behind a feature flag until approved for production.

## 6. Definition of done

- [ ] Tests added and passing; CI green
- [ ] Types strict, lint clean
- [ ] Idempotency, authorisation and audit reviewed for any state change
- [ ] Docs, OpenAPI and ADRs updated
- [ ] No new `Verify` claim left unchecked without being listed in the claims register
- [ ] For money paths: owner has read the diff

## 7. Local development

- Windows 11 with Docker Desktop (WSL2). All scripts are Node or pnpm tasks; nothing depends on bash.
- `corepack enable` once, then `pnpm install`.
- `pnpm lint`, `pnpm format`, `pnpm test:prototype`, `pnpm serve:prototype`.
- On Windows, `PW_CHANNEL=msedge` runs the browser tests with the installed Edge instead of downloading Chromium.

## 8. Releases and operations (from R2)

- Trunk-based: `main` is always deployable.
- Staging deploys automatically; production deploys need the owner's approval in the pipeline.
- Rolling deploys with health checks; one-command rollback to the previous signed image.
- Runbooks in `docs/runbooks/` for every alert that can page.
