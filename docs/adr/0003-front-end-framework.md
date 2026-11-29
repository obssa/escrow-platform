# ADR 0003: React Router 8 in framework mode for the web app

Date: 29 Nov 2026 · Status: accepted, confirmed 29 Nov 2026 (ADR 0004) · Answers the R1 technical test "Which front-end framework?"

## Decision

The customer web app, the Telegram Mini App and the hosted checkout are built with **React Router 8.5.2 in framework mode**, on Vite, with pages rendered on the server.

TanStack Start was tested and not chosen.

## What was tested

The code is in `spikes/frontend-rr`, `spikes/frontend-tss` and `spikes/frontend-shared`. It never ships. Results are in `spikes/frontend-shared/results.json`.

Both apps show **the same screen from the same component**: a proposed deal with its money breakdown, the six key points to confirm one by one, and the accept button that stays locked until all six are confirmed (docs/08). The deal is loaded on the server and every confirmation is saved on the server. Only the framework around the component differs.

Measured in a real browser (Microsoft Edge, driven by Playwright 1.65.1) on an emulated phone: a 360 × 740 screen, Chrome's "Slow 3G" network profile (400 ms round trip, 400 kbit/s) and a processor four times slower than the test machine. Three runs each; the table shows the middle value.

| Measure                                                      | React Router 8.5.2 |  TanStack Start 1.169.7 |
| ------------------------------------------------------------ | -----------------: | ----------------------: |
| Content on screen (seconds)                                  |               0.74 |                    0.71 |
| Page ready to respond to a tap (seconds)                     |               3.65 |                    3.62 |
| All six points confirmed and the terms accepted (seconds)    |              13.66 |                   13.58 |
| Script sent to the phone, compressed (KB; the budget is 150) |                112 |                     109 |
| Page rendered on the server                                  |                Yes |                     Yes |
| Server-only code found in anything sent to the browser       |                 No |                      No |
| A tap made before the page is ready still takes effect       |            **Yes** |                  **No** |
| The screen works with JavaScript turned off                  |            **Yes** |                  **No** |
| Comes with a production Node server                          |                Yes | No (adapter or our own) |
| Packages installed for the app to run                        |                 90 |                     158 |
| Build time (seconds)                                         |                2.6 |                     3.3 |

On speed and size they are equal. Both meet the target in docs/02 (first page under 3 seconds and initial script under 150 KB on slow 3G) for showing content, though not for being ready to tap: 3.6 seconds in both. That is the work for R2 regardless of the framework.

## What decided it

1. **Taps before the page is ready.** On a slow phone the page is visible about three seconds before it can respond. With React Router the confirm buttons are real HTML forms, so a tap in that window posts the form to the server and the page comes back with the point confirmed. With TanStack Start the buttons call server functions, so a tap in that window does nothing at all. In the test, a person had to tap again. For our users on slow phones and patchy networks, a tap that silently does nothing is the worse failure.
2. **Without JavaScript.** For the same reason, the React Router page can be used with JavaScript off or failed to load: every step of the agreement worked. The TanStack Start page cannot.
3. **Fewer moving parts to own.** React Router comes with a Node server; TanStack Start needs a hosting adapter or a server we write (the test needed one of about 40 lines). React Router needed 90 runtime packages in the test, TanStack Start 158.
4. **Failing loudly.** Building React Router as a single-page app refuses to finish while a page still has server-side code, and says which. TanStack Start builds the single-page shell without complaint, and its server functions would then fail only when used.
5. **Release pace and stability.** React Router 8.0 is a major release with a written list of breaking changes; 8.5.2 is the newest version older than seven days. TanStack Start publishes very often (version 1.169 at the time of the test), which means more updates to review under our seven-day rule.

## What TanStack Start does better

- Fully typed routes, parameters and loader data with no extra step. React Router has the same through its type generator (`react-router typegen`), which we must run in the build.
- Server functions are a pleasant way to call the server from a component.

Neither outweighs the points above for this product.

## Two other findings

- **The Telegram Mini App does not need a single-page build.** A Mini App is a web address opened inside Telegram, so the same server-rendered pages work there. A static single-page build would need every page to call the API from the browser instead of from the server.
- **TanStack's packages ask pnpm to install "agent skills"**: instruction files for AI coding tools. They were denied (`permissions` in `pnpm-workspace.yaml`), because instructions shipped inside a dependency are a way to influence the agents that write this code.

## Consequences

- R1 step 9 builds the first real screens in `apps/web` with React Router 8.5.2, from the prototype's tokens.
- Interactive controls that change something are written as forms (React Router's `Form` or `useFetcher().Form`), so they work before the page is ready and without JavaScript. This becomes a rule in `docs/05`.
- Making the page ready sooner on slow 3G (3.6 seconds now) is an R2 task: smaller script, and fewer requests on the first load.
