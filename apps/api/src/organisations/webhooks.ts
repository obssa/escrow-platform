import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { err, ok, type Result } from "@escrow/domain";
import type { Queryable } from "@escrow/ledger";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { transactFor } from "../platform/db.js";
import { type Answer, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { isPublicAddress, webhookUrlProblem } from "../platform/public-address.js";
import type { WebhookSend } from "../platform/webhook-transport.js";
import { type Member, memberMay, memberScope, type OrgContext, type OrgError } from "./org-flow.js";
import { LINKS_PAGE, PAGE_CURSOR } from "./payment-links.js";

/**
 * An organisation's webhook endpoints (R4 step 4; docs/adr/0007-developer-platform.md, section 3): https addresses that
 * are told what happens in its deals, each with the events it wants and its own signing secret (Standard Webhooks
 * 1.0.0: `whsec_` and the secret in base64). The secret is shown once and kept sealed. Registered, seen, rotated and
 * switched off by those who may manage keys (owners, admins, developers), or by a key with `webhooks.manage`.
 */

export const WEBHOOK_EVENTS = [
  "deal.agreed",
  "deal.funded",
  "deal.delivered",
  "deal.released",
  "deal.cancelled",
  "deal.disputed",
  "deal.dispute_decided",
  "payout.sent",
  "payout.paid",
  "refund.paid",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const WEBHOOK_LIMITS = { perOrganisation: 10, previousSecretHours: 24 } as const;
const HOUR = 3_600_000;

/** What the service needs for webhooks: the key that seals their secrets, and how to find where a name leads. */
export interface WebhookSettings {
  /** WEBHOOK_SECRETS_KEY: without it, no endpoint can be registered and nothing is sent. */
  readonly secretsKey: string | null;
  /** WEBHOOK_SECRETS_KEY_PREVIOUS, while it is rotated: secrets sealed under it still open, and are sealed again. */
  readonly previousSecretsKey?: string | null;
  /** The addresses a name leads to now (DNS); in tests, a table. */
  resolve(host: string): Promise<readonly string[]>;
  /** Sends one webhook (platform/webhook-transport.ts); in tests, a recorder. */
  readonly send: WebhookSend;
}

export type WebhookContext = OrgContext & { readonly webhooks: WebhookSettings };

export type WebhookError =
  | OrgError
  | { readonly code: "WEBHOOKS_UNAVAILABLE" }
  | { readonly code: "WEBHOOK_ADDRESS_REFUSED"; readonly reason: "NOT_HTTPS" | "NOT_A_NAME" | "NOT_ALLOWED" | "NOT_PUBLIC" }
  | { readonly code: "WEBHOOK_LIMIT" };

export function isWebhookEvent(value: unknown): value is WebhookEvent {
  return typeof value === "string" && (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

/* ---- Secrets, sealed with a key of their own derived from WEBHOOK_SECRETS_KEY ---- */

function sealingKey(secretsKey: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secretsKey, "", "escrow webhook secrets v1", 32));
}

/** A secret sealed for one endpoint: AES-256-GCM, the endpoint's id bound in, so a sealed secret moved to another fails. */
export function sealSecret(secretsKey: string, endpointId: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(secretsKey), iv);
  cipher.setAAD(Buffer.from(endpointId));
  const sealed = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url")}`;
}

export function openSecret(secretsKey: string, endpointId: string, sealed: string): string {
  if (!sealed.startsWith("v1.")) throw new Error("not a sealed webhook secret");
  const raw = Buffer.from(sealed.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", sealingKey(secretsKey), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(endpointId));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8");
}

/** A sealed secret opened with the first of `keys` that opens it; `stale` when that was not the first. Null if none does. */
export function openSealed(keys: readonly string[], endpointId: string, sealed: string): { readonly secret: string; readonly stale: boolean } | null {
  for (const [n, key] of keys.entries()) {
    try {
      return { secret: openSecret(key, endpointId, sealed), stale: n > 0 };
    } catch {
      // Not this key: the next one.
    }
  }
  return null;
}

/** A new signing secret, as Standard Webhooks writes it: `whsec_` and 32 random bytes in base64. */
export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

/* ---- Where an address leads ---- */

/** Why the address will not do, or null: its form, then every address its name leads to now must be public. */
export async function addressProblem(settings: WebhookSettings, url: string): Promise<"NOT_HTTPS" | "NOT_A_NAME" | "NOT_ALLOWED" | "NOT_PUBLIC" | null> {
  const form = webhookUrlProblem(url);
  if (form !== null) return form;
  // A name that cannot be found and one that leads inside a network get the same answer: told apart, they would let
  // anyone who may add an address map the names inside ours (security audit, Dec 2026, S6).
  let found: readonly string[];
  try {
    found = await settings.resolve(new URL(url).hostname);
  } catch {
    return "NOT_PUBLIC";
  }
  return found.length > 0 && found.every(isPublicAddress) ? null : "NOT_PUBLIC";
}

/* ---- Endpoints ---- */

export type EndpointView = {
  readonly id: string;
  readonly url: string;
  readonly events: readonly WebhookEvent[];
  readonly madeBy: string;
  readonly madeAt: number;
  readonly secretRotatedAt: number | null;
  readonly disabledAt: number | null;
  readonly disabledReason: "by_member" | "gone" | "by_staff" | null;
};

type EndpointRow = {
  id: string;
  url: string;
  events: string[];
  made_by: string;
  made_at: string;
  secret_rotated_at: string | null;
  disabled_at: string | null;
  disabled_reason: "by_member" | "gone" | "by_staff" | null;
};

const ENDPOINT_COLUMNS = `id, url, events, made_by, ${MS("made_at")} AS made_at, ${MS("secret_rotated_at")} AS secret_rotated_at,
  ${MS("disabled_at")} AS disabled_at, disabled_reason`;

const viewOf = (row: EndpointRow): EndpointView => ({
  id: row.id,
  url: row.url,
  events: row.events.filter(isWebhookEvent),
  madeBy: row.made_by,
  madeAt: Number(row.made_at),
  secretRotatedAt: row.secret_rotated_at === null ? null : Number(row.secret_rotated_at),
  disabledAt: row.disabled_at === null ? null : Number(row.disabled_at),
  disabledReason: row.disabled_reason,
});

async function webhookEvent(
  tx: Queryable,
  ctx: OrgContext,
  organisationId: string,
  kind: "webhook_added" | "webhook_secret_rotated" | "webhook_disabled",
  by: string,
  endpointId: string,
): Promise<void> {
  await tx.query(`INSERT INTO app.organisation_events (organisation_id, event, by_id, webhook_id, at) VALUES ($1, $2, $3, $4, ${TS(5)})`, [
    organisationId,
    kind,
    by,
    endpointId,
    ctx.now(),
  ]);
}

/**
 * Registers an endpoint. Its secret is in the answer once: a repeat of the request gets `secret: null`, since it is
 * never stored in the clear, not even in the record of the request. If it was lost, rotate it.
 */
export async function addEndpoint(
  ctx: WebhookContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly url: string; readonly events: readonly string[] },
): Promise<Result<Answer<{ readonly secret: string | null; readonly endpoint: EndpointView }>, WebhookError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId)) return err({ code: "NOT_FOUND" });
  const events = [...new Set(input.events)];
  if (events.length === 0 || !events.every(isWebhookEvent)) return err({ code: "INVALID_REQUEST" });
  const secretsKey = ctx.webhooks.secretsKey;
  if (secretsKey === null) return err({ code: "WEBHOOKS_UNAVAILABLE" });
  const allowed = await transactFor(ctx.pool, input.organisationId, (tx) => memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared"));
  if (!allowed.ok) return allowed;
  const problem = await addressProblem(ctx.webhooks, input.url);
  if (problem !== null) return err({ code: "WEBHOOK_ADDRESS_REFUSED", reason: problem });
  const secret = newWebhookSecret();
  const done = await transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      { scope: `${memberScope(member)} webhooks.add`, key: input.idempotencyKey, request: { organisationId: input.organisationId, url: input.url, events } },
      async (): Promise<Result<EndpointView, WebhookError>> => {
        const may = await memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared");
        if (!may.ok) return may;
        const open = await tx.query("SELECT count(*)::int AS n FROM app.webhook_endpoints WHERE organisation_id = $1 AND mode = $2 AND disabled_at IS NULL", [
          input.organisationId,
          ctx.mode,
        ]);
        if ((open.rows[0] as { n: number }).n >= WEBHOOK_LIMITS.perOrganisation) return err({ code: "WEBHOOK_LIMIT" });
        const id = (await tx.query("SELECT uuidv7()::text AS id")).rows[0] as { id: string };
        const row = (
          await tx.query(
            `INSERT INTO app.webhook_endpoints (id, organisation_id, mode, url, events, secret_sealed, made_by, made_at)
             VALUES ($1, $2, $3, $4, $5::text[], $6, $7, ${TS(8)}) RETURNING ${ENDPOINT_COLUMNS}`,
            [id.id, input.organisationId, ctx.mode, input.url, events, sealSecret(secretsKey, id.id, secret), member.userId, ctx.now()],
          )
        ).rows[0] as EndpointRow;
        await webhookEvent(tx, ctx, input.organisationId, "webhook_added", member.userId, row.id);
        return ok(viewOf(row));
      },
    ),
  );
  if (!done.ok) return done;
  return ok({ response: { secret: done.value.replayed ? null : secret, endpoint: done.value.response }, replayed: done.value.replayed });
}

export type EndpointPage = { readonly endpoints: readonly EndpointView[]; readonly next: string | null };

/** The organisation's endpoints, newest first, those switched off too, fifty at a time; never their secrets. */
/** One of the organisation's endpoints, by its id; never its secret. */
export async function getEndpoint(ctx: OrgContext, member: Member, organisationId: string, endpointId: string): Promise<Result<EndpointView, OrgError>> {
  if (!UUID.test(organisationId) || !UUID.test(endpointId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<EndpointView, OrgError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "keys.manage", "shared");
    if (!may.ok) return may;
    const found = await tx.query(`SELECT ${ENDPOINT_COLUMNS} FROM app.webhook_endpoints WHERE id = $1 AND organisation_id = $2 AND mode = $3`, [
      endpointId,
      organisationId,
      ctx.mode,
    ]);
    const row = found.rows[0] as EndpointRow | undefined;
    return row === undefined ? err({ code: "NOT_FOUND" }) : ok(viewOf(row));
  });
}

export async function listEndpoints(
  ctx: OrgContext,
  member: Member,
  organisationId: string,
  input: { readonly after?: string | undefined } = {},
): Promise<Result<EndpointPage, OrgError>> {
  if (!UUID.test(organisationId)) return err({ code: "NOT_FOUND" });
  const cursor = input.after === undefined ? null : PAGE_CURSOR.exec(input.after);
  if (input.after !== undefined && cursor === null) return err({ code: "INVALID_REQUEST" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<EndpointPage, OrgError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "keys.manage", "shared");
    if (!may.ok) return may;
    const found = await tx.query(
      `SELECT ${ENDPOINT_COLUMNS} FROM app.webhook_endpoints
        WHERE organisation_id = $1 AND mode = $2 AND ($3::bigint IS NULL OR (made_at, id) < (${TS(3)}, $4::uuid))
        ORDER BY made_at DESC, id DESC LIMIT ${LINKS_PAGE + 1}`,
      [organisationId, ctx.mode, cursor?.[1] ?? null, cursor?.[2] ?? null],
    );
    const endpoints = (found.rows as EndpointRow[]).slice(0, LINKS_PAGE).map(viewOf);
    const last = endpoints.at(-1);
    return ok({ endpoints, next: found.rows.length > LINKS_PAGE && last !== undefined ? `${last.madeAt}.${last.id}` : null });
  });
}

/**
 * A new secret for an endpoint, shown once. The one before keeps signing beside it for a day, so the receiver can
 * change over without missing a message (Standard Webhooks: several signatures, space-separated).
 */
export async function rotateSecret(
  ctx: WebhookContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly endpointId: string },
): Promise<Result<Answer<{ readonly secret: string | null; readonly endpoint: EndpointView }>, WebhookError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId) || !UUID.test(input.endpointId)) return err({ code: "NOT_FOUND" });
  const secretsKey = ctx.webhooks.secretsKey;
  if (secretsKey === null) return err({ code: "WEBHOOKS_UNAVAILABLE" });
  const secret = newWebhookSecret();
  const done = await transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      {
        scope: `${memberScope(member)} webhooks.rotate`,
        key: input.idempotencyKey,
        request: { organisationId: input.organisationId, endpointId: input.endpointId },
      },
      async (): Promise<Result<EndpointView, WebhookError>> => {
        const may = await memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared");
        if (!may.ok) return may;
        const found = await tx.query(
          "SELECT secret_sealed FROM app.webhook_endpoints WHERE id = $1 AND organisation_id = $2 AND mode = $3 AND disabled_at IS NULL FOR NO KEY UPDATE",
          [input.endpointId, input.organisationId, ctx.mode],
        );
        const current = found.rows[0] as { secret_sealed: string } | undefined;
        if (current === undefined) return err({ code: "NOT_FOUND" });
        const row = (
          await tx.query(
            `UPDATE app.webhook_endpoints SET secret_sealed = $2, previous_sealed = $3, previous_until = ${TS(4)}, secret_rotated_at = ${TS(5)}
              WHERE id = $1 RETURNING ${ENDPOINT_COLUMNS}`,
            [
              input.endpointId,
              sealSecret(secretsKey, input.endpointId, secret),
              current.secret_sealed,
              ctx.now() + WEBHOOK_LIMITS.previousSecretHours * HOUR,
              ctx.now(),
            ],
          )
        ).rows[0] as EndpointRow;
        await webhookEvent(tx, ctx, input.organisationId, "webhook_secret_rotated", member.userId, input.endpointId);
        return ok(viewOf(row));
      },
    ),
  );
  if (!done.ok) return done;
  return ok({ response: { secret: done.value.replayed ? null : secret, endpoint: done.value.response }, replayed: done.value.replayed });
}

/** Switches an endpoint off, for good: nothing more is sent to it. Switching off one already off changes nothing. */
export async function disableEndpoint(
  ctx: OrgContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly endpointId: string },
): Promise<Result<Answer<EndpointView>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId) || !UUID.test(input.endpointId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      {
        scope: `${memberScope(member)} webhooks.disable`,
        key: input.idempotencyKey,
        request: { organisationId: input.organisationId, endpointId: input.endpointId },
      },
      async (): Promise<Result<EndpointView, OrgError>> => {
        const may = await memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared");
        if (!may.ok) return may;
        const found = await tx.query("SELECT disabled_at FROM app.webhook_endpoints WHERE id = $1 AND organisation_id = $2 AND mode = $3 FOR NO KEY UPDATE", [
          input.endpointId,
          input.organisationId,
          ctx.mode,
        ]);
        if (found.rows.length === 0) return err({ code: "NOT_FOUND" });
        if ((found.rows[0] as { disabled_at: string | null }).disabled_at === null) {
          await tx.query(`UPDATE app.webhook_endpoints SET disabled_by = $2, disabled_at = ${TS(3)}, disabled_reason = 'by_member' WHERE id = $1`, [
            input.endpointId,
            member.userId,
            ctx.now(),
          ]);
          await webhookEvent(tx, ctx, input.organisationId, "webhook_disabled", member.userId, input.endpointId);
        }
        return ok(viewOf((await tx.query(`SELECT ${ENDPOINT_COLUMNS} FROM app.webhook_endpoints WHERE id = $1`, [input.endpointId])).rows[0] as EndpointRow));
      },
    ),
  );
}
