# Working rules for this repository

This is an escrow platform that holds other people's money. Correctness comes before speed. Read `docs/01-system-overview.md` first, then the document for the area you are changing.

## Always

1. **Work in small steps, and keep going.** One focused change per pull request, with tests, merged only when CI is green. Update the status table in `docs/07-build-plan.md`, report briefly, then start the next step. Stop only for something destructive, paid or account-level, a decision that belongs to the owner, or a gate you cannot pass.
2. **Money paths are special.** Code in `packages/domain`, `packages/ledger`, `packages/payments`, `apps/api/src/deals`, `apps/api/src/platform` and any `funds` module needs tests, an idempotency key on every write and an audit record. Add every such change to `docs/money-review.md`. It must pass the three review gates in `docs/adr/0004-decisions-confirmed-and-review-gates.md` (tests, an independent review, a human who did not write it) before live mode; live mode stays impossible to configure until then.
3. **Follow the design pack.** `docs/02` (architecture), `docs/03` (deals and money), `docs/04` (security), `docs/05` (UX), `docs/06` (engineering practices), `docs/08` (the agreement and its terms). If the code must differ, change the document in the same pull request and say why.
4. **Never guess a law, limit, fee or API behaviour.** Claims are tagged Confirmed, Verify or Counsel. Check a Verify claim against a primary source before relying on it and record the source and date. Counsel items go to the owner as open questions.
5. **Use design tokens.** UI code takes colour, type, spacing and shape from the tokens only.
6. **All amounts are whole santim** in `bigint`, handled only through the `Money` type. No floating point.
7. **Report honestly.** If a test fails or a step was skipped, say so with the output.

## Never

- Never mark a deal funded from anything except a successful provider verify call that matches the expected reference, currency and amount. A callback, even a correctly signed one, only starts that check; so may the scheduled poll. Nothing is ever read from a callback except which reference to look at.
- Never update or delete ledger or audit rows. Corrections are new reversing entries.
- Never let a risk score, a name match or AI output move money. They route to a person.
- Never log personal data or secrets. Never commit secrets; `.env` files stay local.
- Never add AI co-author lines or bot commits. The owner is the sole commit author. Use Conventional Commits.
- Never use crypto, stablecoins or Telegram Stars for holding or settling funds.
- Never add a dependency with a version range, a pre-release on a money path, or a version less than seven days old.

## Environment

- Windows 11, Docker Desktop with WSL2. Scripts must be Node or pnpm tasks, not bash-only.
- Node 24, pnpm pinned in `package.json` (`corepack enable`).
- Commands: `pnpm lint`, `pnpm format`, `pnpm typecheck`, `pnpm test`, `pnpm check:contrast`, `pnpm test:prototype`, `pnpm serve:prototype`, and `pnpm sandbox:db`, `pnpm sandbox`, `pnpm sandbox:demo` to run the service in test mode; `pnpm sandbox:web` and `pnpm sandbox:backoffice` serve the web app (port 5173) and the back office (port 5174) against it. `pnpm drill:restore` runs the audit log's restore procedure on two throwaway servers (needs Docker).
- Browser tests on Windows: set `PW_CHANNEL=msedge`.
- `pnpm test` starts a real PostgreSQL in Docker for the ledger tests, so Docker must be running.

## Current stage

R0 (design) and R1 (core skeleton) are complete. R2's steps that do not need the provider are done; it waits for the payment company's answers and the owner's decisions. Nothing reaches real money before them.

- R3 (organisations, payment links, hosted checkout, statements; `docs/adr/0006-organisations-and-payment-links.md`) and R4 (public API, webhooks, SDK, test mode; `docs/adr/0007-developer-platform.md`) are built on the simulator and passed their gates. R4's commission splits wait on the owner.
- R5 (Telegram; `docs/adr/0008-telegram.md`) is built against a simulated Telegram. Its gate needs a test bot, which the owner makes.
- R6 (scale and assurance): shared limits, failure injection, measurements and alerts, the provider's circuit breaker, shared Telegram pacing, incident runbooks, staff incident tools and the k6 load run are built. The 30,000-user run and the penetration test wait on the owner, as does the choice of standby site (`docs/standby-site.md`).

See the status tables in `docs/07-build-plan.md`.
