# 05 · UX and visual design

Status: draft for review · Last checked: 29 Nov 2026

The design is delivered as a clickable prototype in `prototype/`. This document states the rules the prototype follows, so the production app can be built to the same standard.

---

## 1. Principles

1. **Where is the money?** Every deal screen answers three questions at the top: where the money is now, what happens next, and by when.
2. **One main action per screen.** The next step is a single filled button. Everything else is secondary.
3. **Plain words.** "Money held", "Release money", "Report a problem". No finance or legal terms without an explanation.
4. **Status is never colour alone.** Every status has a text label and a shape; colour only supports it.
5. **Irreversible actions are deliberate.** Releasing money shows the amount and the recipient, says it cannot be undone, and needs fingerprint or PIN.
6. **Warn at the moment of risk.** The "never pay outside this page" warning appears exactly when a party might be asked to.
7. **Phone first.** Designed at 360 px wide, then widened. Touch targets are at least 44 px.
8. **Fast on slow networks.** System fonts, no images needed to use the product, small scripts.
9. **A tap always counts.** Every control that changes something is a real form, so it works before the page has finished loading and with JavaScript off. On a slow phone the page is visible about three seconds before scripts are ready (ADR 0003); a tap in that time must not be lost.
10. **Two calendars.** Every date shows Gregorian and Ethiopian.
11. **Calm and professional.** No decoration, gradients or illustration. Space, type and one accent colour do the work.

## 2. Design tokens

All values live in `prototype/styles/tokens.css` and are the only source of colour, type, spacing and shape. Components never use raw values. The production UI kit (`packages/ui`) imports the same file.

| Group        | Tokens                                                                 | Notes                                                                                                   |
| ------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Type         | `--font-sans`, `--font-mono`, `--text-xs` to `--text-3xl`              | System fonts; Ethiopic falls back to Noto Sans Ethiopic, Nyala, Kefa. Line height is larger for Amharic |
| Spacing      | `--space-1` to `--space-12`                                            | 4 px scale                                                                                              |
| Shape        | `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-full`           |                                                                                                         |
| Surface      | `--bg`, `--surface`, `--surface-2`, `--border`, `--border-strong`      |                                                                                                         |
| Text         | `--text`, `--text-2`, `--text-3`                                       |                                                                                                         |
| Brand        | `--primary`, `--primary-hover`, `--on-primary`, `--primary-soft`       | One accent only                                                                                         |
| Money states | `--held`, `--ok`, `--danger`, `--info`, each with a `-soft` background | Held = amber, released = green, frozen or disputed = red, waiting = blue                                |

Light and dark themes are both defined. Dark follows the device setting unless the user picks one.

## 3. Components

| Component         | Use                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| Money box         | Top of every deal screen: label, status chip, amount, where the money is, what happens next, deadline, main action |
| Status chip       | One wording per deal state, the same on every screen                                                               |
| Timeline          | Progress of a deal: done, current, to do                                                                           |
| Key-value list    | Terms, fees, totals; totals are heavier                                                                            |
| Banner            | Info, warning, danger, success; always with an icon and text                                                       |
| Choice card       | Radio or checkbox options with a short explanation                                                                 |
| Code box          | Six large digits for handover and SMS codes                                                                        |
| Table             | Scrolls inside its card on narrow screens; numbers right-aligned with tabular figures                              |
| Stat tile         | Label, value, short context                                                                                        |
| Segmented control | Buyer or seller view; test or live mode                                                                            |

## 4. Layouts

| Shell                | Phone                                | Desktop               |
| -------------------- | ------------------------------------ | --------------------- |
| Public               | Top bar                              | Top bar, wide content |
| Sign-in and checkout | Single centred column                | Same, 440 px wide     |
| App                  | Top bar, four-item bottom navigation | Left sidebar          |
| Business             | Top bar, scrolling tab row           | Left sidebar          |
| Back-office          | Top bar, scrolling tab row           | Left sidebar          |

## 5. Screens in the prototype

| Area            | Screens                                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public          | Home, verify a deal or bot, deal preview from a link, seller trust page                                                                                                                |
| Onboarding      | Phone sign-in, SMS code, identity check with Fayda consent, security setup                                                                                                             |
| Deals           | My deals, create a deal (3 steps), share, deal detail with money timeline (6 states, buyer and seller views), pay, handover code (buyer), enter code (seller), confirm release, return |
| Disputes        | Report a problem, dispute with offers and evidence                                                                                                                                     |
| Account         | Profile, payout account, security, limits                                                                                                                                              |
| Business        | Dashboard, deals table, payment links, checkout button, developers, team, statements                                                                                                   |
| Hosted checkout | Pay-with-escrow page and confirmation                                                                                                                                                  |
| Back-office     | Work queue with payout pause, deal inspector with ledger, identity review, dispute case, reconciliation, rules                                                                         |

### Added in version 2

| Area      | Screens                                                                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agreement | How escrow works, terms builder (4 steps, 5 templates), review and accept with point-by-point confirmation, ask for a change with version comparison, agreement record |
| Deals     | Handover checklist, milestone deal, paying in parts, activity and reminders                                                                                            |
| States    | Empty state, payment error state                                                                                                                                       |
| Public    | Rebuilt home page, safeguarding statement                                                                                                                              |
| Business  | Saved terms templates, weekly chart                                                                                                                                    |
| Admin     | Overview, case handling with agreement tab, approvals, customers, payouts, risk alerts, staff and roles with permission table, audit log; role switcher for six roles  |

New components: plain-words block, confirmation card, progress bar, version comparison table, agreement record, checklist row, tabs, countdown, sticky action bar, feedback message, confirmation sheet, bar chart, permission table.

## 5a. Screens built in the real app

`apps/web` (React Router 8, rendered on the server; ADR 0003) has the first real screens, built from the same tokens as the prototype:

| Screen       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Home         | What escrow is in one sentence; start a deal; open a deal you were sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Sign in      | Test mode only: choose a name. Real sign-in (passkey or PIN) replaces it before live mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Start a deal | Guided terms: buying or selling, the other person, exactly what is sold, price, deadline, who pays the fee, checking time, points to check (suggested by kind of deal), what happens if a point fails                                                                                                                                                                                                                                                                                                                                                                             |
| The deal     | Money box with status and what happens next; the one main action for this side; the terms in plain words with the money breakdown; the six key points to confirm; accept; pay; deliver; release; progress                                                                                                                                                                                                                                                                                                                                                                         |
| Handover     | In-person deals: the buyer gets a six-digit code, shown once under a warning, and gives it at handover; the seller enters it and the money is released. A wrong code says how many tries are left. Courier and service deals keep "I have delivered it"                                                                                                                                                                                                                                                                                                                           |
| Cancelling   | Folded away, never the main action. Before payment, either side cancels after reading what it means. Once paid, one side asks; the other sees the request near the top with what it means for them (who gets the money back, how much) and agrees or keeps the deal; the asker sees the pending request and can withdraw it. A cancelled deal says where the money is (being returned, returned, or nothing was paid) and hides the progress steps                                                                                                                                |
| Disputes     | "Report a problem", folded away, says first that the money freezes: a reason (each side its own), which agreed point or term it is about, and what happened. The dispute then comes first on the deal: who opened it, about what, in their words; while the two sides can agree, an offer to answer (accept or decline) or one's own to withdraw, and buttons to propose a refund or a release; a case handler's decision with what decides it and why, and an appeal form until the appeal time ends; once settled, how. The progress steps are hidden while the money is frozen |

How they follow the principles above:

- Every action is a real form with its own idempotency key, so a tap counts before scripts load, with JavaScript off, and when sent twice (principle 9). A browser test agrees a deal with JavaScript turned off.
- Confirming and accepting carry the version of the terms on screen. If the other side changed the terms in the meantime, the person is told and shown the new version.
- Every date is shown in both calendars, in Addis Ababa time.
- The 150 KB budget for a page's first scripts is checked on every change (`pnpm check:bundle`, in CI). On 6 Dec 2026 the heaviest page, a deal, needs 147.4 KB; about 28 KB of every page is the words in both languages, of which a page needs one.

The back office (`apps/backoffice`, a separate server for staff, reached only through a private network in live mode) has these screens:

| Screen         | What it does                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in        | Test mode only: a name and a role. Real staff sign-in with a passkey replaces it before live mode                                                                                                                                                                                                                                                                                                          |
| Work queue     | What the system asked a person to look at, for this role, oldest first, with how many are waiting: what each item is, what to do, the deal, payout or dispute it names, its age. Mark handled with a note; retry work the system set aside. An item about something still open cannot be marked handled, and says so. Each item links to its dispute case, or else its deal, for roles that may open it    |
| Deal inspector | One deal's money: the deal, what is held, payments, payouts and refunds (for roles that see payouts), disputes, history, decisions by the rules, and the ledger entries line by line (for ledger roles). The payout and refund tools that fit each one's state and the role: approve, send again with what was fixed, lift a hold, or book a held one as made after ticking that the provider confirmed it |
| Dispute case   | The agreed terms first, with the disputed point or term marked; then what was raised, the offers, the decision and the appeal, every step, and how the deal was agreed. A case handler decides a dispute in review (outcome, the point or term that decides it, why, a note); another case handler decides an appeal. What people wrote is hidden from roles that may not read it                          |
| Payouts        | The pause switch: whether payouts and refunds are being sent, who changed it last and when; administrators and finance pause or allow them                                                                                                                                                                                                                                                                 |

Not built yet in the real app: Amharic, the "how escrow works" introduction, changing terms from the screen, the QR form of the handover code, evidence files, the business screens, and the back office's identity review, reconciliation and rules screens's deal inspector, dispute case and payout tools (the API for them is built).

## 6. Language

- Amharic and English at launch. The structure is ready for Afaan Oromo, Tigrinya and Somali.
- **The Amharic in the prototype is a first draft and must be reviewed by a native speaker before any real use.** Headings, navigation, statuses and main actions are translated; some longer explanations are shortened.
- In production all text lives in message catalogues, never in component code.
- In the web app (R2 step 9): the words of each screen are in `apps/web/app/lib/messages.ts`, refusals and limits in `format.ts`, one table per language. The type requires every message in every language, and a test fails if an Amharic message is empty or not in Ethiopic script. The language is the person's choice (a switch in the top bar, a form that works without JavaScript, kept in a cookie for a year), else the first language their browser asks for that we have, else English. The page's `lang` attribute follows it, so the Ethiopic line height and the screen reader's voice follow too.
- Times in Amharic stay on the 24-hour international clock, Addis Ababa time, beside the Ethiopian date, and the international date is written in figures (30/11/2026, 10:00) so no Latin month name appears. Many people tell time on the local clock, which runs six hours behind; whether to show local time as well is a question for the native-speaker review.
- Every screen of the web app is in Amharic (#61, #62). The deal's own terms stay in the words their writer used. The details the API used to write only in English now come as codes and are worded by the web app in both languages (#94): each mistake in proposed terms (`checks`, with the numbers its words need), and each field the API could not read, named by the form's own label. The English sentences stay in the API's answer for other clients; the web app shows one only to English readers, and only for a code it does not know yet.
- Signing in (#66): the phone number (with the hint that a code comes by SMS), the six-digit code (with a new code and another number to hand), then choosing a PIN twice or entering it. On a trusted device the page opens on "Welcome back" with the PIN alone. The number is shown only partly (09•• ••• 567). Money actions that move money for the person (releasing it, the handover code, accepting a dispute offer) carry a "Your PIN, to confirm" field. In test mode a second card still signs in by any name.
- Passkeys (#72): "Your account" in the top bar (for someone signed in with their number) lists their passkeys and adds one on this device: the PIN first, then the device's own fingerprint, face or screen-lock prompt. The sign-in page offers "Sign in with a passkey" where the browser can use one; it needs JavaScript, and everything else still works without it.
- The fee is always "የአገልግሎት ክፍያ" (service charge) in Amharic, never plain "ክፍያ", which also means payment: a reader must never confuse what the seller pays with the price.
- Switching language reloads the page, so anything typed into a form and not sent is lost (known; the switch is at the top, before any form).
- Every page is sent with `Cache-Control: private, no-store` and `Vary: Cookie, Accept-Language`, so no shared cache keeps a page or serves it in the wrong language.

## 7. Accessibility

Target: WCAG 2.2 level AA.

- One main heading per screen (tested).
- No sideways scrolling at 360 px (tested).
- Visible focus outline on every interactive element.
- Form controls have visible labels; icons that carry meaning have text beside them.
- Contrast: all 26 text and background token pairs pass 4.5:1 in light and dark. `pnpm check:contrast` measures them and runs in CI.
- Screen reader testing with TalkBack on Android. **Not yet done.**

## 8. How the prototype is checked

`pnpm test:prototype` opens every screen in a real browser, in English and Amharic, light and dark, at phone and desktop width, and fails on any script error, missing heading or sideways scroll. It also walks the main journey (create, pay, hand over, released) and the dispute journey. The same test runs in CI on every change.

## 9. Not designed yet

Telegram deal cards and the in-Telegram view, business verification, the notification settings, the public developer documentation site, and the audio read-out of terms (button only).
