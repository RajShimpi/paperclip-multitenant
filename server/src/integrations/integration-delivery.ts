import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, min, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { integrationEvents, integrations, issues, outboundMessages } from "@paperclipai/db";
import { INTEGRATION_MAX_ATTEMPTS, type IntegrationDeadLetter } from "@paperclipai/shared";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";
import { notifyUser } from "../services/notifications.js";
import { recordAuditEvent } from "../services/audit-logs.js";
import type { ActivityPublication } from "../services/activity-log.js";
import { sanitizeRecord } from "../redaction.js";
import { logger } from "../middleware/logger.js";
import { decryptWebhookSecret, loadIntegration, providerContext, type IntegrationRow } from "./integration-store.js";
import { createIntegrationSink, isIntegrationActor } from "./integration-sink.js";
import { integrationProvider } from "./registry.js";
import { IntegrationProviderError } from "./types.js";
import { createWindowLimiter } from "./webhook-rate-limit.js";

/**
 * Integration delivery (docs/MULTITENANT_PLAN.md §7).
 *
 * Trigger, source of truth and quiet condition (rules/sleep-aware-background-work.mdc):
 * - Producers: a verified webhook inserts an `integration_events` row; committed task
 *   activity inserts an `outbound_messages` row; an admin retry resets a row. Each
 *   registers `integration-delivery` work in the same transaction as its write.
 * - Pending: events `received`, or `failed`/`processing` whose `next_attempt_at` is due;
 *   outbound `pending`, or `failed`/`sending` whose `next_attempt_at` is due.
 *   `processing`/`sending` hold a 5-minute lease, so a crash mid-item is retried.
 * - Next deadline: the earliest future `next_attempt_at` of a failed or leased row.
 *   With no such row the worker registers no deadline and runs no query until the
 *   next producer signal.
 * - Retries back off exponentially with jitter (30 s doubling, 6 h cap), honour the
 *   provider's Retry-After, and stop after INTEGRATION_MAX_ATTEMPTS: the row becomes
 *   `dead` and the person who set up the integration is notified.
 */

const BATCH = 20;
const LEASE_MS = 5 * 60_000;
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 6 * 60 * 60_000;

export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const exponential = Math.min(BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1), MAX_DELAY_MS);
  return Math.round(exponential * (0.75 + random() * 0.5));
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1000);
}

type WebhookResult =
  | { status: 200; duplicate: boolean }
  | { status: 401 };

export function integrationDeliveryService(db: Db, opts: { fetchImpl?: typeof fetch; now?: () => Date; publicBaseUrl?: string | null } = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const contextFor = (row: IntegrationRow, signal?: AbortSignal) =>
    providerContext(db, row, { fetchImpl, publicBaseUrl: opts.publicBaseUrl ?? null, signal });
  const now = opts.now ?? (() => new Date());
  let nextDeadline: number | null = null;
  const auditRejection = createWindowLimiter({ limit: 20 });

  async function markIntegrationError(row: IntegrationRow, message: string) {
    await db.update(integrations).set({
      status: "error",
      lastHealth: { ok: false, checkedAt: now().toISOString(), message } as unknown as Record<string, unknown>,
      lastHealthAt: now(),
      updatedAt: now(),
    }).where(and(eq(integrations.id, row.id), eq(integrations.status, "active")));
  }

  async function announceDead(row: IntegrationRow, what: string, error: string) {
    if (!row.createdByUserId) return;
    await notifyUser(db, {
      companyId: row.companyId,
      userId: row.createdByUserId,
      kind: "integration_failed",
      title: `${row.name}: ${what} failed`,
      body: `Paperclip gave up after ${INTEGRATION_MAX_ATTEMPTS} attempts. Last error: ${error.slice(0, 300)}`,
      resourceType: "integration",
      resourceId: row.id,
      actionUrl: "/company/settings/integrations",
      dedupeKey: `integration-dead:${row.id}`,
    });
  }

  /** The failure outcome for one attempt: retry later, or give up. */
  function failure(attempts: number, error: unknown) {
    const retryable = !(error instanceof IntegrationProviderError) || error.retryable;
    if (!retryable || attempts >= INTEGRATION_MAX_ATTEMPTS) return { dead: true, nextAttemptAt: null };
    const providerDelay = error instanceof IntegrationProviderError ? error.retryAfterMs ?? 0 : 0;
    return { dead: false, nextAttemptAt: new Date(now().getTime() + Math.max(retryDelayMs(attempts), providerDelay)) };
  }

  // ── Inbound ───────────────────────────────────────────────────────────────

  /** A provider's endpoint check (no signature yet), or null when this is not one. */
  async function webhookHandshake(input: { integrationId: string; method: string; query: Record<string, unknown> }) {
    const row = await loadIntegration(db, input.integrationId);
    const provider = row ? integrationProvider(row.type) : null;
    if (!row || !provider?.handshake || row.status === "disconnected") return null;
    let secret: string | null = null;
    try {
      secret = decryptWebhookSecret(row);
    } catch {
      return null;
    }
    return provider.handshake({ method: input.method, query: input.query, secret, config: row.config });
  }

  async function receiveWebhook(input: {
    integrationId: string;
    rawBody: Buffer;
    headers: Record<string, string | string[] | undefined>;
    query?: Record<string, unknown>;
    ip: string | null;
  }): Promise<WebhookResult> {
    const row = await loadIntegration(db, input.integrationId);
    const provider = row ? integrationProvider(row.type) : null;
    const reject = async (reason: string) => {
      if (row && auditRejection(`${row.id}:${reason}`)) {
        await recordAuditEvent(db, {
          companyId: row.companyId, actorType: "anonymous", action: "integration.webhook_rejected", outcome: "denied",
          resourceType: "integration", resourceId: row.id, ip: input.ip, details: { provider: row.type, reason },
        });
      }
      return { status: 401 } as const;
    };
    if (!row || !provider || row.status === "disconnected") return reject("unknown_integration");
    let secret: string | null;
    try {
      secret = decryptWebhookSecret(row);
    } catch {
      return reject("secret_unreadable");
    }
    const verdict = provider.verifyWebhook({ rawBody: input.rawBody, headers: input.headers, query: input.query ?? {}, secret, now: now() });
    if (!verdict.ok) return reject(verdict.reason);
    const event = verdict.event;
    const inserted = await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.integrationDelivery);
      return tx.insert(integrationEvents).values({
        companyId: row.companyId,
        integrationId: row.id,
        providerEventId: event.providerEventId,
        idempotencyKey: event.idempotencyKey,
        eventType: event.eventType,
        signatureOk: true,
        payloadRedacted: sanitizeRecord(event.payload),
      }).onConflictDoNothing().returning({ id: integrationEvents.id });
    });
    return { status: 200, duplicate: inserted.length === 0 };
  }

  async function claimEvents() {
    const at = now();
    return db.transaction(async (tx) => {
      const rows = await tx.select().from(integrationEvents).where(or(
        eq(integrationEvents.status, "received"),
        and(inArray(integrationEvents.status, ["failed", "processing"]), isNotNull(integrationEvents.nextAttemptAt), lte(integrationEvents.nextAttemptAt, at)),
      )).orderBy(asc(integrationEvents.receivedAt)).limit(BATCH).for("update", { skipLocked: true });
      if (rows.length === 0) return rows;
      await tx.update(integrationEvents).set({ status: "processing", nextAttemptAt: new Date(at.getTime() + LEASE_MS) })
        .where(inArray(integrationEvents.id, rows.map((row) => row.id)));
      return rows;
    });
  }

  async function processEvent(event: typeof integrationEvents.$inferSelect, cache: Map<string, IntegrationRow | null>, signal: AbortSignal) {
    if (!cache.has(event.integrationId)) cache.set(event.integrationId, await loadIntegration(db, event.integrationId));
    const row = cache.get(event.integrationId) ?? null;
    const provider = row ? integrationProvider(row.type) : null;
    const settle = (patch: Partial<typeof integrationEvents.$inferInsert>) =>
      db.update(integrationEvents).set(patch).where(eq(integrationEvents.id, event.id));
    if (!row || !provider) return settle({ status: "ignored", lastError: "Integration no longer exists", nextAttemptAt: null, processedAt: now() });
    if (row.status === "paused" || row.status === "disconnected") {
      // Kept, not due: resuming the integration requeues it (see resumeHeldEvents).
      return settle({ status: "failed", lastError: `Integration ${row.status}`, nextAttemptAt: null });
    }
    const attempts = event.attempts + 1;
    try {
      const outcome = await provider.handleEvent(await contextFor(row, signal), { eventType: event.eventType, payload: event.payloadRedacted }, createIntegrationSink(db, row));
      await settle({ status: outcome, attempts, lastError: null, nextAttemptAt: null, processedAt: now() });
    } catch (error) {
      const result = failure(attempts, error);
      const message = errorMessage(error);
      await settle({ status: result.dead ? "dead" : "failed", attempts, lastError: message, nextAttemptAt: result.nextAttemptAt });
      if (error instanceof IntegrationProviderError && (error.status === 401 || error.status === 403)) await markIntegrationError(row, message);
      if (result.dead) await announceDead(row, `processing a ${event.eventType} event`, message);
    }
  }

  // ── Outbound ──────────────────────────────────────────────────────────────

  /** Queue the outbound messages a committed task change produces for linked integrations. */
  async function onActivity(publication: ActivityPublication) {
    const payload = publication.payload as { entityType?: string; entityId?: string; issueId?: string | null; action?: string; actorId?: string; details?: Record<string, unknown> | null };
    if (payload.entityType !== "issue" || typeof payload.entityId !== "string" || typeof payload.action !== "string") return;
    if (isIntegrationActor(payload.actorId)) return; // A change an integration made: never echo it back.
    const active = await db.select().from(integrations)
      .where(and(eq(integrations.companyId, publication.companyId), eq(integrations.status, "active")));
    if (active.length === 0) return;
    const [issue] = await db.select({ projectId: issues.projectId }).from(issues)
      .where(and(eq(issues.id, payload.entityId), eq(issues.companyId, publication.companyId)));
    if (!issue) return;
    for (const row of active) {
      if (row.projectId && row.projectId !== issue.projectId) continue;
      const message = integrationProvider(row.type)?.outboundForActivity?.({
        action: payload.action, entityType: payload.entityType, entityId: payload.entityId,
        issueId: payload.issueId ?? null, details: payload.details ?? null,
      });
      if (!message) continue;
      await enqueueOutbound(row, message);
    }
  }

  async function enqueueOutbound(row: IntegrationRow, message: { kind: string; payload: Record<string, unknown>; issueId: string | null }) {
    await db.transaction(async (tx) => {
      // Coalesce whole-record syncs: one waiting upsert per task already sends the latest state.
      if (message.kind.endsWith(".upsert") && message.issueId) {
        const [waiting] = await tx.select({ id: outboundMessages.id }).from(outboundMessages).where(and(
          eq(outboundMessages.integrationId, row.id), eq(outboundMessages.kind, message.kind),
          eq(outboundMessages.issueId, message.issueId), eq(outboundMessages.status, "pending"))).limit(1);
        if (waiting) return;
      }
      // A comment is sent once; anything else (an upsert, a close) may happen again later.
      const stableKey = typeof message.payload.commentId === "string" ? JSON.stringify(message.payload) : randomUUID();
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.integrationDelivery);
      await tx.insert(outboundMessages).values({
        companyId: row.companyId,
        integrationId: row.id,
        issueId: message.issueId,
        kind: message.kind,
        payload: message.payload,
        idempotencyKey: `${message.kind}:${stableKey}`.slice(0, 300),
      }).onConflictDoNothing();
    });
  }

  async function claimOutbound() {
    const at = now();
    return db.transaction(async (tx) => {
      const rows = await tx.select().from(outboundMessages).where(or(
        eq(outboundMessages.status, "pending"),
        and(inArray(outboundMessages.status, ["failed", "sending"]), isNotNull(outboundMessages.nextAttemptAt), lte(outboundMessages.nextAttemptAt, at)),
      )).orderBy(asc(outboundMessages.createdAt)).limit(BATCH).for("update", { skipLocked: true });
      if (rows.length === 0) return rows;
      await tx.update(outboundMessages).set({ status: "sending", nextAttemptAt: new Date(at.getTime() + LEASE_MS) })
        .where(inArray(outboundMessages.id, rows.map((row) => row.id)));
      return rows;
    });
  }

  async function sendOne(message: typeof outboundMessages.$inferSelect, cache: Map<string, IntegrationRow | null>, signal: AbortSignal) {
    if (!cache.has(message.integrationId)) cache.set(message.integrationId, await loadIntegration(db, message.integrationId));
    const row = cache.get(message.integrationId) ?? null;
    const provider = row ? integrationProvider(row.type) : null;
    const settle = (patch: Partial<typeof outboundMessages.$inferInsert>) =>
      db.update(outboundMessages).set(patch).where(eq(outboundMessages.id, message.id));
    if (!row || !provider) return settle({ status: "discarded", lastError: "Integration no longer exists", nextAttemptAt: null });
    if (row.status === "paused" || row.status === "disconnected") {
      return settle({ status: "failed", lastError: `Integration ${row.status}`, nextAttemptAt: null });
    }
    const attempts = message.attempts + 1;
    try {
      const result = await provider.send(await contextFor(row, signal), { kind: message.kind, payload: message.payload, issueId: message.issueId }, createIntegrationSink(db, row));
      await settle({ status: "sent", attempts, lastError: null, nextAttemptAt: null, sentAt: now(), providerMessageId: result.providerMessageId ?? null });
    } catch (error) {
      const result = failure(attempts, error);
      const text = errorMessage(error);
      await settle({ status: result.dead ? "dead" : "failed", attempts, lastError: text, nextAttemptAt: result.nextAttemptAt });
      if (error instanceof IntegrationProviderError && (error.status === 401 || error.status === 403)) await markIntegrationError(row, text);
      if (result.dead) await announceDead(row, `sending ${message.kind}`, text);
    }
  }

  // ── Maintenance (provider upkeep with a real deadline) ────────────────────

  const MAINTENANCE_RETRY_MS = 15 * 60_000;

  async function requestMaintenance(integrationId: string) {
    await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.integrationDelivery);
      await tx.update(integrations).set({ nextMaintenanceAt: now() }).where(eq(integrations.id, integrationId));
    });
  }

  async function claimMaintenance() {
    const at = now();
    return db.transaction(async (tx) => {
      const rows = await tx.select().from(integrations).where(and(
        eq(integrations.status, "active"), isNotNull(integrations.nextMaintenanceAt), lte(integrations.nextMaintenanceAt, at),
      )).limit(BATCH).for("update", { skipLocked: true });
      if (rows.length === 0) return rows;
      await tx.update(integrations).set({ nextMaintenanceAt: new Date(at.getTime() + LEASE_MS) })
        .where(inArray(integrations.id, rows.map((row) => row.id)));
      return rows;
    });
  }

  async function maintainOne(row: IntegrationRow, signal: AbortSignal) {
    const provider = integrationProvider(row.type);
    if (!provider?.maintain) {
      await db.update(integrations).set({ nextMaintenanceAt: null }).where(eq(integrations.id, row.id));
      return;
    }
    try {
      const result = await provider.maintain(await contextFor(row, signal));
      await db.update(integrations).set({ state: result.state, nextMaintenanceAt: result.nextMaintenanceAt, updatedAt: now() })
        .where(eq(integrations.id, row.id));
    } catch (error) {
      const message = errorMessage(error);
      const retryable = !(error instanceof IntegrationProviderError) || error.retryable;
      const providerDelay = error instanceof IntegrationProviderError ? error.retryAfterMs ?? 0 : 0;
      await db.update(integrations).set({
        nextMaintenanceAt: retryable ? new Date(now().getTime() + Math.max(MAINTENANCE_RETRY_MS, providerDelay)) : null,
        ...(retryable ? {} : {
          status: "error",
          lastHealth: { ok: false, checkedAt: now().toISOString(), message } as unknown as Record<string, unknown>,
          lastHealthAt: now(),
        }),
        updatedAt: now(),
      }).where(eq(integrations.id, row.id));
      if (!retryable) await announceDead(row, "keeping the connection alive", message);
    }
  }

  // ── Worker ────────────────────────────────────────────────────────────────

  async function refreshDeadline() {
    const [events] = await db.select({ at: min(integrationEvents.nextAttemptAt) }).from(integrationEvents)
      .where(and(inArray(integrationEvents.status, ["failed", "processing"]), isNotNull(integrationEvents.nextAttemptAt)));
    const [outbound] = await db.select({ at: min(outboundMessages.nextAttemptAt) }).from(outboundMessages)
      .where(and(inArray(outboundMessages.status, ["failed", "sending"]), isNotNull(outboundMessages.nextAttemptAt)));
    const [upkeep] = await db.select({ at: min(integrations.nextMaintenanceAt) }).from(integrations)
      .where(and(eq(integrations.status, "active"), isNotNull(integrations.nextMaintenanceAt)));
    const times = [events?.at, outbound?.at, upkeep?.at].filter((value): value is Date => value instanceof Date).map((value) => value.getTime());
    nextDeadline = times.length > 0 ? Math.min(...times) : null;
  }

  async function run(signal: AbortSignal) {
    const cache = new Map<string, IntegrationRow | null>();
    for (const row of await claimMaintenance()) {
      if (signal.aborted) break;
      await maintainOne(row, signal);
    }
    for (let round = 0; round < 50 && !signal.aborted; round += 1) {
      const events = await claimEvents();
      for (const event of events) {
        if (signal.aborted) break;
        await processEvent(event, cache, signal);
      }
      const outbound = await claimOutbound();
      for (const message of outbound) {
        if (signal.aborted) break;
        await sendOne(message, cache, signal);
      }
      if (events.length < BATCH && outbound.length < BATCH) break;
    }
    await refreshDeadline();
  }

  async function hasPending(): Promise<boolean> {
    const at = now();
    const [event] = await db.select({ id: integrationEvents.id }).from(integrationEvents).where(or(
      eq(integrationEvents.status, "received"),
      and(inArray(integrationEvents.status, ["failed", "processing"]), isNotNull(integrationEvents.nextAttemptAt), lte(integrationEvents.nextAttemptAt, at)),
    )).limit(1);
    if (event) return true;
    const [message] = await db.select({ id: outboundMessages.id }).from(outboundMessages).where(or(
      eq(outboundMessages.status, "pending"),
      and(inArray(outboundMessages.status, ["failed", "sending"]), isNotNull(outboundMessages.nextAttemptAt), lte(outboundMessages.nextAttemptAt, at)),
    )).limit(1);
    if (message) return true;
    const [upkeep] = await db.select({ id: integrations.id }).from(integrations).where(and(
      eq(integrations.status, "active"), isNotNull(integrations.nextMaintenanceAt), lte(integrations.nextMaintenanceAt, at),
    )).limit(1);
    return Boolean(upkeep);
  }

  // ── Dead letters ──────────────────────────────────────────────────────────

  /** Items that need a person: given up (`dead`), or held while the integration was paused. */
  async function listDeadLetters(companyId: string, integrationIds: string[]): Promise<IntegrationDeadLetter[]> {
    if (integrationIds.length === 0) return [];
    const [events, outbound] = await Promise.all([
      db.select().from(integrationEvents).where(and(eq(integrationEvents.companyId, companyId),
        inArray(integrationEvents.integrationId, integrationIds), or(eq(integrationEvents.status, "dead"), and(eq(integrationEvents.status, "failed"), isNull(integrationEvents.nextAttemptAt)))))
        .orderBy(sql`${integrationEvents.receivedAt} desc`).limit(200),
      db.select().from(outboundMessages).where(and(eq(outboundMessages.companyId, companyId),
        inArray(outboundMessages.integrationId, integrationIds), or(eq(outboundMessages.status, "dead"), and(eq(outboundMessages.status, "failed"), isNull(outboundMessages.nextAttemptAt)))))
        .orderBy(sql`${outboundMessages.createdAt} desc`).limit(200),
    ]);
    return [
      ...events.map((row) => ({ id: row.id, direction: "inbound" as const, integrationId: row.integrationId, kind: row.eventType, status: row.status, attempts: row.attempts, lastError: row.lastError, createdAt: row.receivedAt.toISOString() })),
      ...outbound.map((row) => ({ id: row.id, direction: "outbound" as const, integrationId: row.integrationId, kind: row.kind, status: row.status, attempts: row.attempts, lastError: row.lastError, createdAt: row.createdAt.toISOString() })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function retryDeadLetter(companyId: string, direction: "inbound" | "outbound", id: string): Promise<{ integrationId: string } | null> {
    return db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.integrationDelivery);
      if (direction === "inbound") {
        const [row] = await tx.update(integrationEvents).set({ status: "received", attempts: 0, nextAttemptAt: null, lastError: null })
          .where(and(eq(integrationEvents.id, id), eq(integrationEvents.companyId, companyId), inArray(integrationEvents.status, ["dead", "failed"])))
          .returning({ integrationId: integrationEvents.integrationId });
        return row ?? null;
      }
      const [row] = await tx.update(outboundMessages).set({ status: "pending", attempts: 0, nextAttemptAt: null, lastError: null })
        .where(and(eq(outboundMessages.id, id), eq(outboundMessages.companyId, companyId), inArray(outboundMessages.status, ["dead", "failed"])))
        .returning({ integrationId: outboundMessages.integrationId });
      return row ?? null;
    });
  }

  async function discardDeadLetter(companyId: string, direction: "inbound" | "outbound", id: string): Promise<{ integrationId: string } | null> {
    if (direction === "inbound") {
      const [row] = await db.update(integrationEvents).set({ status: "ignored", nextAttemptAt: null, processedAt: now() })
        .where(and(eq(integrationEvents.id, id), eq(integrationEvents.companyId, companyId), inArray(integrationEvents.status, ["dead", "failed"])))
        .returning({ integrationId: integrationEvents.integrationId });
      return row ?? null;
    }
    const [row] = await db.update(outboundMessages).set({ status: "discarded", nextAttemptAt: null })
      .where(and(eq(outboundMessages.id, id), eq(outboundMessages.companyId, companyId), inArray(outboundMessages.status, ["dead", "failed"])))
      .returning({ integrationId: outboundMessages.integrationId });
    return row ?? null;
  }

  /** After an integration is resumed, requeue what was held while it was paused. */
  async function resumeHeldItems(integrationId: string) {
    await db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.integrationDelivery);
      await tx.update(integrationEvents).set({ status: "received", lastError: null })
        .where(and(eq(integrationEvents.integrationId, integrationId), eq(integrationEvents.status, "failed"), isNull(integrationEvents.nextAttemptAt)));
      await tx.update(outboundMessages).set({ status: "pending", lastError: null })
        .where(and(eq(outboundMessages.integrationId, integrationId), eq(outboundMessages.status, "failed"), isNull(outboundMessages.nextAttemptAt)));
    });
  }

  // One activity at a time in this process, so the coalescing check above cannot race itself.
  // (Across replicas a duplicate upsert is harmless: the second finds nothing changed.)
  let outboxChain: Promise<void> = Promise.resolve();
  const queueActivity = (publication: ActivityPublication) => {
    const next = outboxChain.then(() => onActivity(publication)).catch((err) => {
      logger.warn({ err }, "integration outbox could not queue a task change");
    });
    outboxChain = next;
    return next;
  };

  return {
    webhookHandshake,
    receiveWebhook,
    onActivity: queueActivity,
    enqueueOutbound,
    run,
    hasPending,
    nextRunAt: () => nextDeadline,
    listDeadLetters,
    retryDeadLetter,
    discardDeadLetter,
    resumeHeldItems,
    requestMaintenance,
  };
}

export type IntegrationDeliveryService = ReturnType<typeof integrationDeliveryService>;
