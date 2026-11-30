# ADR 0005: How people and staff sign in

Date: 30 Nov 2026 · Status: accepted for test mode; the items marked **[Owner]** need the owner before live mode

docs/04, section 3, sets the rules: a phone number confirmed by an SMS code identifies a person, a passkey signs them in, a PIN with a trusted device is the fallback, money actions need a fresh check, and staff use passkeys only. This record says how that is built, in the order it is built (R2 step 9).

## 1. Who keeps what

The API owns accounts, devices and sessions. The web app and the back office are its clients: each keeps the session token in its own signed, `HttpOnly` cookie and sends it to the API as `Authorization: Bearer`. No browser ever holds an API token in script.

The test-mode authenticator (`X-Test-User`, `X-Test-Staff`) stays for automated tests and demos. It works only in test mode, as now, and the server refuses to start with it in live mode.

## 2. A person's account

| Part               | Design                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identifier         | The phone number in E.164 form (`+2519…` or `+2517…`), one account per number and mode. The person's id stays an opaque UUID; the number is personal data and never appears in logs                                                                                                                                                             |
| Proving the number | A six-digit code by SMS, valid 10 minutes, five tries. Stored only as a keyed hash. At most one code a minute and five an hour per number, and a limit per address. The answer to "send a code" is the same whether or not the number has an account                                                                                            |
| SMS provider       | Behind an `SmsSender` interface, like the payment provider. Test mode uses a simulator whose last code a test route can read. **[Owner]** a real provider is a paid account                                                                                                                                                                     |
| PIN                | Six digits, chosen after the number is proven. Obvious ones (all the same digit, runs such as 123456) are refused. Stored as Argon2id (Node's built-in `crypto.argon2`, so no new package): 19 MiB memory, 2 passes, 1 lane, a 16-byte salt per account, the OWASP minimum. Five wrong tries lock it for 15 minutes; ten lock it until recovery |
| Trusted device     | A random 32-byte token in a long-lived cookie (180 days), stored as a SHA-256 hash. A PIN is accepted only with a trusted device. A new device is trusted after the SMS code and the PIN, and starts a payout waiting period (docs/04, threat 3)                                                                                                |
| Passkey            | WebAuthn, user verification required, the relying party being the web app's own host. Built in the second part, with a pinned WebAuthn package that passes the release-age rule                                                                                                                                                                 |
| Recovery           | SMS code plus a new identity check, then a waiting period before any payout. It needs the identity check (Fayda), so until then a locked PIN is unlocked only by staff in test mode. **[Owner]** the Fayda integration                                                                                                                          |
| Limits             | Accounts signing in only by PIN get lower limits by rule set, as docs/04 says. **[Owner]** the amounts; until set they equal the passkey limits in test mode                                                                                                                                                                                    |

## 3. Sessions

A session is a random 32-byte token; the database keeps only its SHA-256 hash, with the account, the device, the time it was made, the last time it was used and how it was proven (PIN or passkey). It ends after 2 hours without use or 12 hours in all, whichever is first, and on signing out. Each sign-in makes a new token (rotation). A person can list their sessions and end any of them.

**Step-up.** A money action listed in docs/04 (release, handover code, payout account change and the others) needs the PIN or passkey again within the last 5 minutes. The API marks those routes; the session records when it was last proven.

## 4. Staff

Staff accounts are separate from people's accounts. Sign-in is a passkey, with no fallback. The first administrator is made by a command run on the server; after that administrators add staff and give roles, with the two-person rule of docs/04 for role changes. Built in the third part, with the back office's sign-in screen.

## 5. Order of work

1. The API: accounts, SMS codes through the simulator, PIN and trusted devices, sessions, and an authenticator that accepts them beside the test one.
2. Passkeys for people.
3. The sign-in screens in the web app, step-up on money actions, and staff passkeys in the back office.

Live mode stays impossible to configure until the owner items above are settled and gate 3 has passed (ADR 0004).
