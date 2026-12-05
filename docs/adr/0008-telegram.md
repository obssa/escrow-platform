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
| The bot's webhook    | `POST /v1/webhooks/telegram`, refused unless the `X-Telegram-Bot-Api-Secret-Token` header matches the secret set with `setWebhook` (its own environment value, compared in constant time). Each update handled once by its `update_id`, in the request itself (section 5).                                                                                                                                               |
| Telling of deals     | When a person's deal moves (the same moves as webhooks, ADR 0007), a short message goes to their linked chat, through the outbox, with a button that opens the deal (in the Mini App inside Telegram). In the reader's language. At most one message a second to a chat and about thirty a second in all (Telegram's limits, claims register T1, T6). No amounts beyond the deal's own price; no other person's details. |
| The Mini App         | The web app's deal pages, opened inside Telegram. The page sends Telegram's `initData` to the service, which checks it (section 2) and, if its Telegram user is linked, shows that person's deals to read. Paying, accepting delivery, cancelling, disputes and anything else that moves money opens the web app's sign-in as today.                                                                                     |
| Ad and channel deals | Not in this part: they wait for the two technical tests on a real bot (docs/07) **[Owner]**.                                                                                                                                                                                                                                                                                                                             |

## 2. Checking Telegram's data

- **The Mini App's `initData`** (claims register T5): believed when either check holds: the HMAC under this bot's token, or Telegram's Ed25519 signature (the `signature` field over `<bot id>:WebAppData` and the sorted fields, Telegram's published public key). The HMAC: the hex HMAC-SHA-256 of the sorted `key=value` lines (all fields but `hash`, `signature` included, joined by a line feed), keyed with HMAC-SHA-256 of the bot token under the key `WebAppData`. Telegram's page describes the second key both ways round; the prose (`WebAppData` as the key) is followed, and the first run on a real bot confirms it **[Verify]**. `auth_date` must be within an hour, and never in the future.
- **Updates** are trusted only after the secret header; their content is never trusted beyond who sent them: a `/start` code is looked up, never believed.

## 3. Data kept

`app.telegram_links` (person, Telegram user id, chat id, when linked, when unlinked), `app.telegram_link_codes` (the
code's hash, the person, until when, when used). No messages are kept beyond the outbox's record of what was sent. A
person's Telegram user id is personal data: never logged, never in an organisation's views or exports.

## 4. Not in R5's first part

Ad and channel deals; groups; payments inside Telegram (never: CLAUDE.md, no Telegram Stars); a bot that answers
questions in free text.

## 5. Build notes

- **Step 2, linking (#154).** Migration 0065 (`app.telegram_link_codes`, `app.telegram_links`, `app.telegram_updates`);
  `telegram/telegram.ts`; `platform/telegram-client.ts`. Routes: `POST /v1/telegram/link-code` (201, the code and the
  `t.me` address shown once; a repeat of the request gets `code: null`), `GET /v1/telegram/link` (linked or not, and
  since when; never the Telegram account), `POST /v1/telegram/unlink`, and `POST /v1/webhooks/telegram`.
- **The webhook handles an update in the request**, not through the inbox as planned above: handling is a few rows in
  one transaction, with no call outward (what the bot says is queued in the outbox), so it answers well inside
  Telegram's wait. The update's `update_id` is kept in the same transaction, so an update sent twice is handled once.
  Without the right secret header, or with Telegram off, the answer is 404. A body that is not JSON is answered 200,
  since Telegram would only send it again.
- **One Telegram account per person and one person per account**: a new link lets go of the old one
  (`unlinked_by = 'relinked'`); `/stop` (`bot_stop`), the web app (`person`) and a chat that blocks the bot (`blocked`,
  from Telegram's 403) unlink. Only private chats are answered.
- **Sending**: the worker's `telegram` step takes at most 25 messages a round, one to a chat (the rest wait a second).
  A 429 waits as long as Telegram says; no answer or a 5xx waits longer each time and is set aside after 30 tries;
  any other refusal is set aside at once. Off (no bot settings), nothing is sent and messages wait.
- **Settings**: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (32 to 256 of Telegram's allowed characters, and not
  the same as any other secret) and `TELEGRAM_BOT_USERNAME`, all three or none. The token sits in the address of
  every Bot API call, so a failure is recorded only as Telegram's status, never the address.
- **Step 3, telling people of their deals (#155).** Migration 0066: triggers on deal, payout and refund events queue a
  `telegram.send` notice for each linked side, in the same transaction as the move, so none is missed and none is sent
  for a move that was undone. Never to the person who made the move; both sides when the system did (both accepted,
  a payment arrived). Kinds: proposed, changed, agreed, funded, delivered, disputed, decided, released, cancelled,
  expired, payout_paid (to the seller), refund_paid (to the buyer).
- **A notice carries only who, what kind and which deal.** The worker writes the words (in Amharic and English: no
  language is kept for a person yet) and looks up the person's chat when it sends: a person who unlinked in between is
  not written to. The button opens `<PASSKEY_ORIGIN>/deals/<id>`; a web app not on https (local) gets no button, since
  Telegram takes only https addresses. Notices name no amounts and no other person.
- **Step 4, the Mini App (#158).** `telegram/mini-app.ts`: `POST /v1/telegram/mini-app/deals` (the linked person's
  latest 50 deals, newest moves first: id, state, their side, title, price) and `POST /v1/telegram/mini-app/deals/:id`
  (one deal, as the web app shows it). Both take only `{ initData }`, are open to anyone, and answer 401
  `TELEGRAM_DATA_INVALID` unless the data checks out, 403 `TELEGRAM_NOT_LINKED` for an account linked to nobody, and
  404 for a deal not theirs. Read only: nothing in them moves money.
- **Either check is enough.** The HMAC (key: HMAC-SHA-256 of the bot token under `WebAppData`; message: every field but
  `hash`, sorted, one `key=value` a line, as the page defines it) proves the data was made for this bot, since only
  Telegram and this service hold the token. The Ed25519 `signature` (base64url) over `<bot id>:WebAppData` and the
  fields but `hash` and `signature` is checked with Telegram's published production key (`TELEGRAM_PUBLIC_KEY` in
  `telegram/mini-app.ts`; Telegram's test servers use another, not needed here). `auth_date` must be within the hour and not more than a minute ahead; a field sent twice is refused.
  Tests make the data as Telegram does, with a made-up token and a stand-in key; the first run on a real bot settles
  the **[Verify]** above.
- **Step 5, the web screens (#159).** The account page has a Telegram card, for anyone signed in: "Link Telegram"
  asks for a code and shows a button that opens the bot with it (once, ten minutes); linked, it says since when and
  offers "Unlink Telegram". No PIN: linking moves no money. Without a bot the card says Telegram is not set up.
- **Still to build, with the test bot:** the Mini App's own page inside Telegram. It needs Telegram's page script, or
  the launch data Telegram puts in the address, and both are best settled on a real bot; the API for it is step 4.
- **Fixes from the sixty-eighth review (#160).** Linking asks first: `/start <code>` shows the account's number, mostly
  hidden, with a "Yes, link" button for the code it was shown for; only that Telegram user's press links, so a link
  someone else sends cannot tie a person's Telegram to another account unawares, and a chat that loses its link is
  told. Two presses at once link once (locks on the Telegram user, then the person). The bot answers a chat at most
  once while something waits for it there, so a flood of messages cannot hold up others' notices. A round of sending
  stops at the first 429, 5xx or no answer, and after 30 seconds, well inside its 120-second lease; a refused token
  (401, 404) keeps the messages; a chat Telegram no longer knows unlinks like a block. A person may ask for five codes
  in ten minutes. Update ids are kept by mode and forgotten after two days, run-out codes after a day.
  `WORKER_INTERVAL_MS` must be at least a second with the bot set up. The Mini App's routes are limited by address.
- **Known, for later**: the one-a-chat rule holds within a worker process; a second worker process would need it in
  the database (with the shared limiter, R6).
