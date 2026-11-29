# Spike: front-end framework

A throwaway test, kept so the result can be checked and run again. Nothing here ships. The decision it led to is `docs/adr/0003-front-end-framework.md`.

The same deal screen (`DealPage.tsx`, with the server-side data in `deal.ts`) is built twice:

- `spikes/frontend-rr`: React Router 8 in framework mode
- `spikes/frontend-tss`: TanStack Start

`measure.mjs` builds both, starts each server, and loads the page in a real browser on an emulated slow phone (Slow 3G, processor four times slower). It records how soon content appears, when the page responds to a tap, the whole agreement, the script size, whether server-only code reaches the browser, whether an early tap counts, and whether the page works without JavaScript.

## Run it

From the repository root, after `pnpm install`:

```
node spikes/frontend-shared/measure.mjs          # on Windows: set PW_CHANNEL=msedge first
```

Results go to `results.json` in this folder. The two apps are type-checked by `pnpm --filter @escrow/spike-frontend-rr check:types` (and `-tss`) after a build; they are left out of the repository-wide `pnpm typecheck` because TanStack Start generates part of its route types during the build.
