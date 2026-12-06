# ADR 0008: Telegram: a bot that tells people of their deals, and the deal in a Mini App (R5)

Date: 6 Dec 2026 · Status: accepted for test mode; built on a simulated Telegram until the owner makes a test bot; items marked **[Owner]** need the owner

R5 brings escrow to where many Ethiopian buyers and sellers already talk: Telegram (docs/01, surface 2). It adds a
channel, never a second way to move money: every step that moves money stays in the web app, signed in as today
(docs/04: Telegram links an account to a person; it does not replace sign-in for money actions).

## 1. What is built before a real bot exists

Everything here runs against a simulated Telegram, as R2 ran against a simulated payment provider: the same interface,
with a recorder in tests. R5's gate (docs/07) needs a real test bot: the owner makes one with BotFather and puts its
token in the local `.env` **[Owner]**; until then nothing here talks to Telegram.

| Part                 | Design                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Linking              | A signed-in person asks the web app for a link code (one use, ten minutes, 32 random bytes in base64url: 43 characters, inside Telegram's 64). The web app opens `t.me/<bot>?start=<code>`; the bot's `/start <code>` links that Telegram user and chat to the person. Unlinked from the web app or the bot (`/stop`).                                                                                                   |
| The bot's webhook    | `POST /v1/webhooks/telegram`, refused unless the `X-Telegram-Bot-Api-Secret-Token` header matches the secret set with `setWebhook` (its own environment value, compared in constant time). Each update kept once by its `update_id` in the inbox, answered 200 at once, handled by the worker.                                                                                                                           |
| Telling of deals     | When a person's deal moves (the same moves as webhooks, ADR 0007), a short message goes to their linked chat, through the outbox, with a button that opens the deal (in the Mini App inside Telegram). In the reader's language. At most one message a second to a chat and about thirty a second in all (Telegram's limits, claims register T1, T6). No amounts beyond the deal's own price; no other person's details. |
| The Mini App         | The web app's deal pages, opened inside Telegram. The page sends Telegram's `initData` to the service, which checks it (section 2) and, if its Telegram user is linked, shows that person's deals to read. Paying, accepting delivery, cancelling, disputes and anything else that moves money opens the web app's sign-in as today.                                                                                     |
| Ad and channel deals | Not in this part: they wait for the two technical tests on a real bot (docs/07) **[Owner]**.                                                                                                                                                                                                                                                                                                                             |

## 2. Checking Telegram's data

- **The Mini App's `initData`** (claims register T5): checked with Telegram's Ed25519 signature where present (the `signature` field over `<bot id>:WebAppData` and the sorted fields, Telegram's published public key), else with the HMAC: the hex HMAC-SHA-256 of the sorted `key=value` lines (all fields but `hash` and `signature`, joined by a line feed), keyed with HMAC-SHA-256 of the bot token under the key `WebAppData`. Telegram's page describes the second key both ways round; the prose (`WebAppData` as the key) is followed, and the first run on a real bot confirms it **[Verify]**. `auth_date` must be within an hour, and never in the future.
- **Updates** are trusted only after the secret header; their content is never trusted beyond who sent them: a `/start` code is looked up, never believed.

## 3. Data kept

`app.telegram_links` (person, Telegram user id, chat id, when linked, when unlinked), `app.telegram_link_codes` (the
code's hash, the person, until when, when used). No messages are kept beyond the outbox's record of what was sent. A
person's Telegram user id is personal data: never logged, never in an organisation's views or exports.

## 4. Not in R5's first part

Ad and channel deals; groups; payments inside Telegram (never: CLAUDE.md, no Telegram Stars); a bot that answers
questions in free text.
