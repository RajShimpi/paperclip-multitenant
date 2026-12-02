import type { Request } from "express";
import { and, desc, eq, gte, isNull, like, lt, lte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { auditLogs } from "@paperclipai/db";
import {
  looksLikeCredentialToken,
  type AuditAction,
  type AuditActorType,
  type AuditLogEntry,
  type AuditLogListQuery,
  type AuditOutcome,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { redactSensitive } from "../middleware/redact-sensitive.js";

/**
 * Security audit trail (`audit_logs`). Recording never fails the caller's
 * operation: a write error is logged (without details) and swallowed, so an
 * audit outage cannot lock people out. Details are redacted before insert.
 */

export type AuditEventInput = {
  companyId?: string | null;
  actorType: AuditActorType;
  actorUserId?: string | null;
  actorAgentId?: string | null;
  action: AuditAction;
  resourceType?: string | null;
  resourceId?: string | null;
  outcome?: AuditOutcome;
  ip?: string | null;
  userAgent?: string | null;
  details?: Record<string, unknown> | null;
};

const MAX_USER_AGENT = 512;
const MAX_DETAIL_STRING = 2_000;

function scrubStrings(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (typeof value === "string") {
    if (looksLikeCredentialToken(value)) return "[REDACTED]";
    return value.length > MAX_DETAIL_STRING ? `${value.slice(0, MAX_DETAIL_STRING)}…` : value;
  }
  if (Array.isArray(value)) return value.map((entry) => scrubStrings(entry, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubStrings(entry, depth + 1)]));
  }
  return value;
}

export function redactAuditDetails(details: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!details) return null;
  return scrubStrings(redactSensitive(details)) as Record<string, unknown>;
}

/** IP and user agent of the request, for audit rows. `req.ip` honours the configured trust-proxy setting. */
export function auditRequestContext(req: Pick<Request, "ip" | "headers"> | null | undefined): { ip: string | null; userAgent: string | null } {
  if (!req) return { ip: null, userAgent: null };
  const ua = req.headers?.["user-agent"];
  return {
    ip: typeof req.ip === "string" && req.ip ? req.ip : null,
    userAgent: typeof ua === "string" ? ua.slice(0, MAX_USER_AGENT) : null,
  };
}

/** Audit actor fields from an Express request's resolved actor. */
export function auditActorFromRequest(req: Request): Pick<AuditEventInput, "actorType" | "actorUserId" | "actorAgentId"> {
  const actor = req.actor;
  if (actor?.type === "agent") return { actorType: "agent", actorUserId: actor.onBehalfOfUserId ?? null, actorAgentId: actor.agentId ?? null };
  if (actor?.type === "board") return { actorType: "user", actorUserId: actor.userId ?? null, actorAgentId: null };
  return { actorType: "anonymous", actorUserId: null, actorAgentId: null };
}

export async function recordAuditEvent(db: Db, input: AuditEventInput): Promise<void> {
  try {
    await db.insert(auditLogs).values({
      companyId: input.companyId ?? null,
      actorType: input.actorType,
      actorUserId: input.actorUserId ?? null,
      actorAgentId: input.actorAgentId ?? null,
      action: input.action,
      resourceType: input.resourceType ?? null,
      resourceId: input.resourceId ?? null,
      outcome: input.outcome ?? "success",
      ip: input.ip ?? null,
      userAgent: input.userAgent ? input.userAgent.slice(0, MAX_USER_AGENT) : null,
      details: redactAuditDetails(input.details),
    });
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error), action: input.action }, "audit event not recorded");
  }
}

/** Record an event for a request, taking actor, IP and user agent from it. */
export function recordRequestAuditEvent(
  db: Db,
  req: Request,
  input: Omit<AuditEventInput, "actorType" | "actorUserId" | "actorAgentId" | "ip" | "userAgent">
    & Partial<Pick<AuditEventInput, "actorType" | "actorUserId" | "actorAgentId">>,
): Promise<void> {
  return recordAuditEvent(db, {
    ...auditActorFromRequest(req),
    ...auditRequestContext(req),
    ...input,
  });
}

function parseCursor(value: string | undefined): { createdAt: Date; id: string } | null {
  if (!value) return null;
  const [at, id] = value.split("|");
  const createdAt = at ? new Date(at) : null;
  if (!createdAt || Number.isNaN(createdAt.getTime()) || !id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { createdAt, id };
}

function toEntry(row: typeof auditLogs.$inferSelect): AuditLogEntry {
  return {
    id: row.id,
    companyId: row.companyId,
    actorType: row.actorType as AuditActorType,
    actorUserId: row.actorUserId,
    actorAgentId: row.actorAgentId,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    outcome: row.outcome as AuditOutcome,
    ip: row.ip,
    userAgent: row.userAgent,
    details: row.details ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * List audit rows for one company (`companyId`), or instance-level rows
 * (`companyId: null`, account events). Newest first, keyset-paginated.
 */
export async function listAuditLogs(
  db: Pick<Db, "select">,
  scope: { companyId: string | null },
  query: AuditLogListQuery,
): Promise<{ entries: AuditLogEntry[]; nextCursor: string | null }> {
  const conditions: SQL[] = [
    scope.companyId ? eq(auditLogs.companyId, scope.companyId) : isNull(auditLogs.companyId),
  ];
  if (query.action) {
    conditions.push(query.action.endsWith(".") ? like(auditLogs.action, `${query.action}%`) : eq(auditLogs.action, query.action));
  }
  if (query.actorUserId) conditions.push(eq(auditLogs.actorUserId, query.actorUserId));
  if (query.outcome) conditions.push(eq(auditLogs.outcome, query.outcome));
  if (query.resourceType) conditions.push(eq(auditLogs.resourceType, query.resourceType));
  if (query.resourceId) conditions.push(eq(auditLogs.resourceId, query.resourceId));
  if (query.from) conditions.push(gte(auditLogs.createdAt, query.from));
  if (query.to) conditions.push(lte(auditLogs.createdAt, query.to));
  const cursor = parseCursor(query.before);
  if (cursor) {
    conditions.push(or(
      lt(auditLogs.createdAt, cursor.createdAt),
      and(eq(auditLogs.createdAt, cursor.createdAt), sql`${auditLogs.id} < ${cursor.id}`),
    )!);
  }
  const rows = await db
    .select()
    .from(auditLogs)
    .where(and(...conditions))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    entries: page.map(toEntry),
    nextCursor: rows.length > query.limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
  };
}
