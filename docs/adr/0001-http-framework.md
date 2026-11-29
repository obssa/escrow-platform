# ADR 0001: Fastify without NestJS for the HTTP layer

Date: 29 Nov 2026 · Status: accepted, easy to reverse, confirmed 29 Nov 2026 (ADR 0004) · Replaces the "NestJS on Fastify" choice in the first version of `02-architecture.md`

## Decision

The API is built on Fastify directly, with Zod for request shapes. NestJS is not used.

This is a judgement call, not a forced move. NestJS would also work.

## Why this came up

The design pack chose NestJS on Fastify before any code existed. By the time the HTTP layer was due, the deal logic had already been written as plain functions that take everything they need as one explicit argument (the database pool, the rule sets, the clock, the payment provider). That shape came from wanting every money rule testable against a real database with no framework in the way.

## What was checked

Each row was tested on 29 Nov 2026, not assumed.

| Question                                          | Finding                                                                                                                                                              |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does NestJS work with our compiler?               | Yes. TypeScript 7.0.2 emits the decorator metadata NestJS depends on                                                                                                 |
| Does it work with our test runner?                | Yes, once two older compiler settings are switched on (`experimentalDecorators` and `emitDecoratorMetadata`). Vitest 5.1.1 then emits the metadata too               |
| Can Node run it without a build step?             | No. Node 24 cannot run TypeScript that uses decorators, with or without its transform option. NestJS code must be compiled before it runs; our current code does not |
| What does NestJS add that we still need?          | Its main offer is dependency injection and module wiring. The deal code needs neither: it already receives its dependencies explicitly                               |
| What does it cost?                                | Five more runtime packages on the money path (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-fastify`, `reflect-metadata`, `rxjs`) and their own dependencies   |
| What runs underneath NestJS in the original plan? | Fastify. Using it directly keeps the same server                                                                                                                     |

## For and against

| For Fastify alone                                                        | For NestJS                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Fewer packages to review and keep patched on the path that handles money | A structure many developers already know, which helps when staff join     |
| No decorators and no older compiler settings; no build step to run       | Ready-made guards, pipes, interceptors, rate limiting and OpenAPI modules |
| The deal code does not need dependency injection                         | Conventions for where things go as the API grows                          |
| Nothing is lost: the handlers are thin and can be moved later            |                                                                           |

## What we build ourselves instead

- One route table that lists every endpoint with its access rule, whether it needs an idempotency key, and the shape of its body. The routes and the OpenAPI description are both generated from that table, so they cannot disagree.
- A small function that works out who is calling, checks the body, calls one deal function and turns the result into a response.
- Errors as RFC 9457 problem details from one table of codes.

This is about 300 lines in `apps/api/src/http`.

## Consequences

- Two runtime dependencies for the HTTP layer: `fastify` and `zod`.
- We do not get NestJS's ready-made parts. Rate limiting, pagination and outgoing webhooks will be written or added one by one.
- If the API grows to where NestJS's structure is missed, each route handler is one call into the deal code, so moving them into NestJS controllers does not touch any money rule.

## Not decided here

Sign-in. The HTTP layer asks an `Authenticator` who is calling and does not know how they proved it. The only one that exists is for tests, and the server refuses to start with it in live mode.
