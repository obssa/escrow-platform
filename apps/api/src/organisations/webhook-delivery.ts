import { err, ok, type Result } from "@escrow/domain";
import { MS, TS, UUID } from "../deals/agreement-flow.js";
import { transactFor } from "../platform/db.js";
import { type Answer, idempotent, validIdempotencyKey } from "../platform/idempotency.js";
import { signatureHeader } from "../platform/standard-webhooks.js";
import { type Member, memberMay, memberScope, type OrgError } from "./org-flow.js";
import { LINKS_PAGE, PAGE_CURSOR } from "./payment-links.js";
import { openSecret, type WebhookContext } from "./webhooks.js";

/**
 * Sending webhooks (R4 step 4; docs/adr/0007-developer-platform.md, section 3). The database queues a delivery when a
 * deal of an organisation moves (migration 0063); the worker sends each, signed with the endpoint's secret (and the one
 * before it, while kept), retries on Standard Webhooks' example schedule, and keeps every attempt for the organisation
 * to see. Any 2xx is delivered; 410 switches the endpoint off; anything else, or no answer, is tried again later.
 */

/** After each failed attempt, how long until the next: at once, 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h. */
export const RETRY_SCHEDULE_MS = [0, 5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 50_400_000, 72_000_000, 86_400_000] as const;
export const DELIVERY_LIMITS = { timeoutMs: 15_000, leaseMs: 60_000, jitter: 0.1 } as const;

type Due = { id: string; organisation_id: string; endpoint_id: string; body: string; attempts: number };
type Endpoint = { url: string; secret_sealed: string; previous_sealed: string | null; previous_until: string | null; disabled_at: string | null };

export interface DeliveryRound {
  readonly sent: number;
  readonly delivered: number;
  readonly failed: number;
}

/** When to try again after the `attempts`-th failed attempt, or null when there are no tries left. */
export function nextTryAt(now: number, attempts: number, retryAfter: number | null, random: () => number = Math.random): number | null {
  const wait = RETRY_SCHEDULE_MS[attempts];
  if (wait === undefined) return null;
  const jittered = wait + Math.floor(wait * DELIVERY_LIMITS.jitter * random());
  return now + Math.max(jittered, retryAfter ?? 0);
}

/** Sends the deliveries that are due, at most `limit`, one after another. */
export async function deliverWebhooks(ctx: WebhookContext, limit: number, onError: (error: unknown) => void = () => {}): Promise<DeliveryRound> {
  const now = ctx.now();
  const due = await transactFor(ctx.pool, "*", async (tx) =>
    ok(
      (
        await tx.query(
          `UPDATE app.webhook_deliveries SET claimed_until = ${TS(1)}
            WHERE id IN (SELECT id FROM app.webhook_deliveries
                          WHERE state = 'pending' AND mode = $2 AND next_at <= ${TS(3)} AND (claimed_until IS NULL OR claimed_until < ${TS(3)})
                          ORDER BY next_at, id LIMIT $4 FOR UPDATE SKIP LOCKED)
            RETURNING id, organisation_id, endpoint_id, body, attempts`,
          [now + DELIVERY_LIMITS.leaseMs, ctx.mode, now, limit],
        )
      ).rows as Due[],
    ),
  );
  const round = { sent: 0, delivered: 0, failed: 0 };
  for (const delivery of due.ok ? due.value : []) {
    try {
      const outcome = await deliverOne(ctx, delivery);
      round.sent += 1;
      if (outcome === "delivered") round.delivered += 1;
      if (outcome === "failed") round.failed += 1;
    } catch (error) {
      onError(error);
    }
  }
  return round;
}

async function deliverOne(ctx: WebhookContext, delivery: Due): Promise<"delivered" | "failed" | "later"> {
  const endpoint = await transactFor(ctx.pool, delivery.organisation_id, async (tx) =>
    ok(
      (
        await tx.query(
          `SELECT url, secret_sealed, previous_sealed, ${MS("previous_until")} AS previous_until, disabled_at FROM app.webhook_endpoints WHERE id = $1`,
          [delivery.endpoint_id],
        )
      ).rows[0] as Endpoint,
    ),
  );
  const found = endpoint.ok ? endpoint.value : undefined;
  const secretsKey = ctx.webhooks.secretsKey;
  if (found === undefined || found.disabled_at !== null || secretsKey === null) {
    await settle(ctx, delivery, { state: "failed", error: found?.disabled_at !== null ? "ENDPOINT_OFF" : "NO_SECRETS_KEY" }, null);
    return "failed";
  }
  const secrets = [openSecret(secretsKey, delivery.endpoint_id, found.secret_sealed)];
  if (found.previous_sealed !== null && Number(found.previous_until) > ctx.now())
    secrets.push(openSecret(secretsKey, delivery.endpoint_id, found.previous_sealed));
  const messageId = `msg_${delivery.id}`;
  const timestamp = Math.floor(ctx.now() / 1_000);
  const started = performance.now();
  const answer = await ctx.webhooks.send({
    url: found.url,
    headers: {
      "content-type": "application/json",
      "user-agent": "Escrow-Webhooks/1",
      "webhook-id": messageId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signatureHeader(secrets, messageId, timestamp, delivery.body),
    },
    body: delivery.body,
    timeoutMs: DELIVERY_LIMITS.timeoutMs,
  });
  const attempt = {
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    status: "status" in answer ? answer.status : null,
    error: "error" in answer ? answer.error : null,
    excerpt: "status" in answer ? answer.excerpt : null,
  };
  if ("status" in answer && answer.status >= 200 && answer.status < 300) {
    await settle(ctx, delivery, { state: "delivered" }, attempt);
    return "delivered";
  }
  if ("status" in answer && answer.status === 410) {
    await settle(ctx, delivery, { state: "failed", error: "GONE", gone: true }, attempt);
    return "failed";
  }
  const next = nextTryAt(ctx.now(), delivery.attempts + 1, "status" in answer ? answer.retryAfterMs : null);
  await settle(ctx, delivery, next === null ? { state: "failed", error: attempt.error ?? `HTTP_${attempt.status}` } : { state: "pending", next }, attempt);
  return next === null ? "failed" : "later";
}

async function settle(
  ctx: WebhookContext,
  delivery: Due,
  outcome:
    | { readonly state: "delivered" }
    | { readonly state: "pending"; readonly next: number }
    | { readonly state: "failed"; readonly error: string; readonly gone?: boolean },
  attempt: { readonly durationMs: number; readonly status: number | null; readonly error: string | null; readonly excerpt: string | null } | null,
): Promise<void> {
  await transactFor(ctx.pool, delivery.organisation_id, async (tx) => {
    const n = delivery.attempts + (attempt === null ? 0 : 1);
    if (attempt !== null)
      await tx.query(
        `INSERT INTO app.webhook_attempts (delivery_id, organisation_id, n, at, status, duration_ms, error, excerpt) VALUES ($1, $2, $3, ${TS(4)}, $5, $6, $7, $8)`,
        [delivery.id, delivery.organisation_id, n, ctx.now(), attempt.status, attempt.durationMs, attempt.error, attempt.excerpt],
      );
    await tx.query(
      `UPDATE app.webhook_deliveries SET state = $2, attempts = $3, claimed_until = NULL, last_status = $4, last_error = $5,
              next_at = coalesce(${TS(6)}, next_at), delivered_at = CASE WHEN $2 = 'delivered' THEN ${TS(7)} END
        WHERE id = $1`,
      [
        delivery.id,
        outcome.state,
        n,
        attempt?.status ?? null,
        outcome.state === "failed" ? outcome.error : (attempt?.error ?? null),
        outcome.state === "pending" ? outcome.next : null,
        ctx.now(),
      ],
    );
    // The address said it is gone for good: nothing more is sent to it, and the organisation's record says so.
    if (outcome.state === "failed" && outcome.gone === true) {
      const off = await tx.query(
        `UPDATE app.webhook_endpoints SET disabled_at = ${TS(2)}, disabled_reason = 'gone' WHERE id = $1 AND disabled_at IS NULL RETURNING organisation_id`,
        [delivery.endpoint_id, ctx.now()],
      );
      if (off.rows.length > 0)
        await tx.query(
          `INSERT INTO app.organisation_events (organisation_id, event, by_id, webhook_id, at) VALUES ($1, 'webhook_disabled', 'system', $2, ${TS(3)})`,
          [delivery.organisation_id, delivery.endpoint_id, ctx.now()],
        );
    }
    return ok(null);
  });
}

/* ---- What the organisation sees, and sending again ---- */

export type DeliveryView = {
  readonly id: string;
  readonly endpointId: string;
  readonly type: string;
  readonly dealId: string;
  readonly body: string;
  readonly madeAt: number;
  readonly state: "pending" | "delivered" | "failed";
  readonly attempts: number;
  readonly nextAt: number | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
};

type DeliveryRow = {
  id: string;
  endpoint_id: string;
  type: string;
  deal_id: string;
  body: string;
  made_at: string;
  state: "pending" | "delivered" | "failed";
  attempts: number;
  next_at: string;
  last_status: number | null;
  last_error: string | null;
  delivered_at: string | null;
};

const DELIVERY_COLUMNS = `id, endpoint_id, type, deal_id, body, ${MS("made_at")} AS made_at, state, attempts, ${MS("next_at")} AS next_at,
  last_status, last_error, ${MS("delivered_at")} AS delivered_at`;

const viewOf = (row: DeliveryRow): DeliveryView => ({
  id: row.id,
  endpointId: row.endpoint_id,
  type: row.type,
  dealId: row.deal_id,
  body: row.body,
  madeAt: Number(row.made_at),
  state: row.state,
  attempts: row.attempts,
  nextAt: row.state === "pending" ? Number(row.next_at) : null,
  lastStatus: row.last_status,
  lastError: row.last_error,
  deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at),
});

export type DeliveryPage = { readonly deliveries: readonly DeliveryView[]; readonly next: string | null };

/** An endpoint's deliveries, newest first, fifty at a time. */
export async function listDeliveries(
  ctx: WebhookContext,
  member: Member,
  organisationId: string,
  endpointId: string,
  input: { readonly after?: string | undefined } = {},
): Promise<Result<DeliveryPage, OrgError>> {
  if (!UUID.test(organisationId) || !UUID.test(endpointId)) return err({ code: "NOT_FOUND" });
  const cursor = input.after === undefined ? null : PAGE_CURSOR.exec(input.after);
  if (input.after !== undefined && cursor === null) return err({ code: "INVALID_REQUEST" });
  return transactFor(ctx.pool, organisationId, async (tx): Promise<Result<DeliveryPage, OrgError>> => {
    const may = await memberMay(tx, ctx, organisationId, member, "keys.manage", "shared");
    if (!may.ok) return may;
    const endpoint = await tx.query("SELECT 1 FROM app.webhook_endpoints WHERE id = $1 AND organisation_id = $2 AND mode = $3", [
      endpointId,
      organisationId,
      ctx.mode,
    ]);
    if (endpoint.rows.length === 0) return err({ code: "NOT_FOUND" });
    const found = await tx.query(
      `SELECT ${DELIVERY_COLUMNS} FROM app.webhook_deliveries
        WHERE endpoint_id = $1 AND ($2::bigint IS NULL OR (made_at, id) < (${TS(2)}, $3::uuid))
        ORDER BY made_at DESC, id DESC LIMIT ${LINKS_PAGE + 1}`,
      [endpointId, cursor?.[1] ?? null, cursor?.[2] ?? null],
    );
    const deliveries = (found.rows as DeliveryRow[]).slice(0, LINKS_PAGE).map(viewOf);
    const last = deliveries.at(-1);
    return ok({ deliveries, next: found.rows.length > LINKS_PAGE && last !== undefined ? `${last.madeAt}.${last.id}` : null });
  });
}

export type AttemptView = {
  readonly n: number;
  readonly at: number;
  readonly status: number | null;
  readonly durationMs: number;
  readonly error: string | null;
  readonly excerpt: string | null;
};

/** One delivery, with every attempt to send it. */
export async function getDelivery(
  ctx: WebhookContext,
  member: Member,
  organisationId: string,
  deliveryId: string,
): Promise<Result<{ readonly delivery: DeliveryView; readonly attempts: readonly AttemptView[] }, OrgError>> {
  if (!UUID.test(organisationId) || !UUID.test(deliveryId)) return err({ code: "NOT_FOUND" });
  return transactFor(
    ctx.pool,
    organisationId,
    async (tx): Promise<Result<{ readonly delivery: DeliveryView; readonly attempts: readonly AttemptView[] }, OrgError>> => {
      const may = await memberMay(tx, ctx, organisationId, member, "keys.manage", "shared");
      if (!may.ok) return may;
      const found = await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM app.webhook_deliveries WHERE id = $1 AND organisation_id = $2 AND mode = $3`, [
        deliveryId,
        organisationId,
        ctx.mode,
      ]);
      const row = found.rows[0] as DeliveryRow | undefined;
      if (row === undefined) return err({ code: "NOT_FOUND" });
      const attempts = await tx.query(
        `SELECT n, ${MS("at")} AS at, status, duration_ms, error, excerpt FROM app.webhook_attempts WHERE delivery_id = $1 ORDER BY n`,
        [deliveryId],
      );
      return ok({
        delivery: viewOf(row),
        attempts: (attempts.rows as { n: number; at: string; status: number | null; duration_ms: number; error: string | null; excerpt: string | null }[]).map(
          (a) => ({ n: a.n, at: Number(a.at), status: a.status, durationMs: a.duration_ms, error: a.error, excerpt: a.excerpt }),
        ),
      });
    },
  );
}

/** Sends a delivery again, at once, under the same message id: one that failed, or one the receiver lost. */
export async function resendDelivery(
  ctx: WebhookContext,
  member: Member,
  input: { readonly idempotencyKey: string; readonly organisationId: string; readonly deliveryId: string },
): Promise<Result<Answer<DeliveryView>, OrgError>> {
  if (!validIdempotencyKey(input.idempotencyKey)) return err({ code: "IDEMPOTENCY_KEY_INVALID" });
  if (!UUID.test(input.organisationId) || !UUID.test(input.deliveryId)) return err({ code: "NOT_FOUND" });
  return transactFor(ctx.pool, input.organisationId, (tx) =>
    idempotent(
      tx,
      {
        scope: `${memberScope(member)} webhooks.resend`,
        key: input.idempotencyKey,
        request: { organisationId: input.organisationId, deliveryId: input.deliveryId },
      },
      async (): Promise<Result<DeliveryView, OrgError>> => {
        const may = await memberMay(tx, ctx, input.organisationId, member, "keys.manage", "shared");
        if (!may.ok) return may;
        const found = await tx.query(
          `SELECT d.state, e.disabled_at FROM app.webhook_deliveries d JOIN app.webhook_endpoints e ON e.id = d.endpoint_id
            WHERE d.id = $1 AND d.organisation_id = $2 AND d.mode = $3 FOR UPDATE OF d`,
          [input.deliveryId, input.organisationId, ctx.mode],
        );
        const row = found.rows[0] as { state: string; disabled_at: string | null } | undefined;
        if (row === undefined || row.disabled_at !== null) return err({ code: "NOT_FOUND" });
        if (row.state !== "pending")
          await tx.query(`UPDATE app.webhook_deliveries SET state = 'pending', next_at = ${TS(2)}, claimed_until = NULL WHERE id = $1`, [
            input.deliveryId,
            ctx.now(),
          ]);
        return ok(viewOf((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM app.webhook_deliveries WHERE id = $1`, [input.deliveryId])).rows[0] as DeliveryRow));
      },
    ),
  );
}
