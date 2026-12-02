import { Router, type Request } from "express";
import { and, eq } from "drizzle-orm";
import { withTenantContext, type Db } from "@paperclipai/db";
import { integrationLinks, integrationPermissions, integrations, issues } from "@paperclipai/db";
import {
  createIntegrationSchema,
  integrationPermissionSchema,
  updateIntegrationSchema,
} from "@paperclipai/shared";
import { z } from "zod";
import { forbidden, notFound, unprocessable } from "../errors.js";
import { authorizationService } from "../services/authorization.js";
import { issueService } from "../services/issues.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { recordRequestAuditEvent } from "../services/audit-logs.js";
import { assertCompanyAccess, hasCompanyAccess } from "./authz.js";
import { availableIntegrationProviders, integrationProvider } from "../integrations/registry.js";
import {
  createIntegration,
  loadIntegration,
  providerContext,
  recordIntegrationHealth,
  toIntegrationSummary,
  updateIntegration,
  type IntegrationRow,
} from "../integrations/integration-store.js";
import {
  actorIsProjectScoped,
  canManageIntegration,
  canManageIntegrationsInCompany,
  canUseIntegration,
} from "../integrations/integration-access.js";
import type { IntegrationDeliveryService } from "../integrations/integration-delivery.js";
import { createWindowLimiter } from "../integrations/webhook-rate-limit.js";

/**
 * Integration framework API (docs/MULTITENANT_PLAN.md §7).
 *
 * Integrations a person may not see answer 404, the same as ones that do not exist.
 * Credentials and webhook secrets are write-only: responses carry `hasCredential`,
 * `credentialLast4` and `hasWebhookSecret`, never the values.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface IntegrationRouteOptions {
  delivery: IntegrationDeliveryService;
  /** Webhook requests allowed per integration and client IP per minute (default 600). */
  webhookPerMinute?: number;
  publicBaseUrl?: string | null;
  fetchImpl?: typeof fetch;
}

function boardUserId(req: Request): string | null {
  return req.actor.type === "board" ? req.actor.userId ?? null : null;
}

export function integrationRoutes(db: Db, options: IntegrationRouteOptions) {
  const router = Router();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const summary = (row: IntegrationRow) => toIntegrationSummary(row, options.publicBaseUrl ?? null);

  function companyIdOf(req: Request) {
    const companyId = String(req.params.companyId);
    if (!UUID_RE.test(companyId)) throw notFound("Company not found");
    assertCompanyAccess(req, companyId);
    return companyId;
  }

  /** The integration, if the actor may see it; otherwise 404. */
  async function visibleIntegration(req: Request): Promise<IntegrationRow> {
    const id = String(req.params.id);
    const row = UUID_RE.test(id) ? await loadIntegration(db, id) : null;
    if (!row || !hasCompanyAccess(req, row.companyId) || !(await canUseIntegration(db, req.actor, row))) {
      throw notFound("Integration not found");
    }
    return row;
  }

  async function manageableIntegration(req: Request): Promise<IntegrationRow> {
    const row = await visibleIntegration(req);
    if (!(await canManageIntegration(db, req.actor, row))) throw forbidden("Managing this integration needs integration management");
    return row;
  }

  async function activity(req: Request, row: IntegrationRow, action: string, details: Record<string, unknown> = {}) {
    await logActivity(db, {
      companyId: row.companyId,
      actorType: req.actor.type === "agent" ? "agent" : "user",
      actorId: (req.actor.type === "agent" ? req.actor.agentId : boardUserId(req)) ?? "unknown",
      action,
      entityType: "integration",
      entityId: row.id,
      details: { type: row.type, name: row.name, ...details },
    });
  }

  router.get("/companies/:companyId/integrations/providers", async (req, res) => {
    companyIdOf(req);
    res.json({ providers: availableIntegrationProviders() });
  });

  router.get("/companies/:companyId/integrations", async (req, res) => {
    const companyId = companyIdOf(req);
    // Database row-level security limits this read to the company as well (defense in depth).
    const rows = await withTenantContext(db, { companyId }, (tx) => tx.select().from(integrations).where(eq(integrations.companyId, companyId)));
    const manager = await canManageIntegrationsInCompany(db, req.actor, companyId);
    const projectScoped = actorIsProjectScoped(req.actor, companyId);
    const visible: IntegrationRow[] = [];
    for (const row of rows) {
      if (manager) visible.push(row);
      else if (projectScoped && !row.projectId) continue;
      else if (await canUseIntegration(db, req.actor, row)) visible.push(row);
    }
    res.set("Cache-Control", "no-store");
    res.json({ integrations: visible.map(summary) });
  });

  router.post("/companies/:companyId/integrations", validate(createIntegrationSchema), async (req, res) => {
    const companyId = companyIdOf(req);
    if (!(await canManageIntegrationsInCompany(db, req.actor, companyId))) {
      throw forbidden("Connecting integrations needs integration management");
    }
    const row = await createIntegration(db, { ...req.body, companyId, createdByUserId: boardUserId(req) });
    // Providers with upkeep (an Outlook subscription) start it at once.
    if (integrationProvider(row.type)?.maintain) await options.delivery.requestMaintenance(row.id);
    await recordRequestAuditEvent(db, req, {
      companyId, action: "integration.connected", resourceType: "integration", resourceId: row.id,
      details: { provider: row.type, name: row.name, projectId: row.projectId },
    });
    await activity(req, row, "integration.connected");
    res.status(201).json({ integration: summary(row) });
  });

  router.get("/integrations/:id", async (req, res) => {
    const row = await visibleIntegration(req);
    res.set("Cache-Control", "no-store");
    res.json({ integration: summary(row), canManage: await canManageIntegration(db, req.actor, row) });
  });

  router.patch("/integrations/:id", validate(updateIntegrationSchema), async (req, res) => {
    const row = await manageableIntegration(req);
    const updated = await updateIntegration(db, row, req.body);
    if (row.status !== "active" && updated.status === "active") await options.delivery.resumeHeldItems(row.id);
    const upkeepInputsChanged = req.body.config !== undefined || req.body.credential !== undefined || req.body.webhookSecret !== undefined
      || (row.status !== "active" && updated.status === "active");
    if (upkeepInputsChanged && updated.status === "active" && integrationProvider(row.type)?.maintain) {
      // A new secret is a new Graph clientState: the subscription must be recreated.
      if (req.body.webhookSecret !== undefined) {
        await db.update(integrations).set({ state: { ...(updated.state ?? {}), recreate: true } }).where(eq(integrations.id, row.id));
      }
      await options.delivery.requestMaintenance(row.id);
    }
    await recordRequestAuditEvent(db, req, {
      companyId: row.companyId, action: "integration.updated", resourceType: "integration", resourceId: row.id,
      details: {
        provider: row.type,
        fields: Object.keys(req.body).filter((key) => key !== "credential" && key !== "webhookSecret"),
        credentialChanged: req.body.credential !== undefined,
        webhookSecretChanged: req.body.webhookSecret !== undefined,
      },
    });
    await activity(req, updated, "integration.updated", { status: updated.status });
    res.json({ integration: summary(updated) });
  });

  router.delete("/integrations/:id", async (req, res) => {
    const row = await manageableIntegration(req);
    await db.delete(integrations).where(and(eq(integrations.id, row.id), eq(integrations.companyId, row.companyId)));
    await recordRequestAuditEvent(db, req, {
      companyId: row.companyId, action: "integration.disconnected", resourceType: "integration", resourceId: row.id,
      details: { provider: row.type, name: row.name },
    });
    await activity(req, row, "integration.disconnected");
    res.json({ ok: true });
  });

  router.post("/integrations/:id/test", async (req, res) => {
    const row = await manageableIntegration(req);
    const provider = integrationProvider(row.type);
    if (!provider) throw notFound("Integration not found");
    const health = await provider.validate(await providerContext(db, row, { fetchImpl, publicBaseUrl: options.publicBaseUrl ?? null }));
    await recordIntegrationHealth(db, row, health);
    await recordRequestAuditEvent(db, req, {
      companyId: row.companyId, action: "integration.tested", resourceType: "integration", resourceId: row.id,
      outcome: health.ok ? "success" : "failure", details: { provider: row.type, ok: health.ok },
    });
    res.json({ health });
  });

  // ── Permissions (company integration managers only) ──────────────────────

  async function assertCompanyManager(req: Request, row: IntegrationRow) {
    if (!(await canManageIntegrationsInCompany(db, req.actor, row.companyId))) {
      throw forbidden("Changing who may use an integration needs company integration management");
    }
  }

  router.get("/integrations/:id/permissions", async (req, res) => {
    const row = await manageableIntegration(req);
    const rows = await db.select().from(integrationPermissions)
      .where(and(eq(integrationPermissions.integrationId, row.id), eq(integrationPermissions.companyId, row.companyId)));
    res.json({ permissions: rows.map((grant) => ({ ...grant, createdAt: grant.createdAt.toISOString() })) });
  });

  router.put("/integrations/:id/permissions", validate(integrationPermissionSchema), async (req, res) => {
    const row = await manageableIntegration(req);
    await assertCompanyManager(req, row);
    const values = { canUse: req.body.canUse, canManage: req.body.canManage };
    const [grant] = await db.insert(integrationPermissions).values({
      companyId: row.companyId, integrationId: row.id, subjectType: req.body.subjectType, subjectId: req.body.subjectId, ...values,
    }).onConflictDoUpdate({
      target: [integrationPermissions.integrationId, integrationPermissions.subjectType, integrationPermissions.subjectId],
      set: values,
    }).returning();
    await recordRequestAuditEvent(db, req, {
      companyId: row.companyId, action: "integration.permission_changed", resourceType: "integration", resourceId: row.id,
      details: { subjectType: req.body.subjectType, subjectId: req.body.subjectId, ...values },
    });
    res.json({ permission: { ...grant!, createdAt: grant!.createdAt.toISOString() } });
  });

  router.delete("/integrations/:id/permissions/:permissionId", async (req, res) => {
    const row = await manageableIntegration(req);
    await assertCompanyManager(req, row);
    const permissionId = String(req.params.permissionId);
    if (!UUID_RE.test(permissionId)) throw notFound("Permission not found");
    const [removed] = await db.delete(integrationPermissions).where(and(
      eq(integrationPermissions.id, permissionId), eq(integrationPermissions.integrationId, row.id), eq(integrationPermissions.companyId, row.companyId),
    )).returning();
    if (!removed) throw notFound("Permission not found");
    await recordRequestAuditEvent(db, req, {
      companyId: row.companyId, action: "integration.permission_changed", resourceType: "integration", resourceId: row.id,
      details: { subjectType: removed.subjectType, subjectId: removed.subjectId, removed: true },
    });
    res.json({ ok: true });
  });

  // ── Dead letters ──────────────────────────────────────────────────────────

  async function manageableIds(req: Request, companyId: string) {
    const rows = await db.select().from(integrations).where(eq(integrations.companyId, companyId));
    const ids: string[] = [];
    for (const row of rows) if (await canManageIntegration(db, req.actor, row)) ids.push(row.id);
    return ids;
  }

  router.get("/companies/:companyId/integrations/dead-letters", async (req, res) => {
    const companyId = companyIdOf(req);
    res.set("Cache-Control", "no-store");
    res.json({ items: await options.delivery.listDeadLetters(companyId, await manageableIds(req, companyId)) });
  });

  const deadLetterAction = (action: "retry" | "discard") => async (req: Request, res: import("express").Response) => {
      const companyId = companyIdOf(req);
      const direction = String(req.params.direction);
      const itemId = String(req.params.itemId);
      if ((direction !== "inbound" && direction !== "outbound") || !UUID_RE.test(itemId)) throw notFound("Item not found");
      const allowed = new Set(await manageableIds(req, companyId));
      const items = await options.delivery.listDeadLetters(companyId, [...allowed]);
      if (!items.some((item) => item.id === itemId && item.direction === direction)) throw notFound("Item not found");
      const result = action === "retry"
        ? await options.delivery.retryDeadLetter(companyId, direction, itemId)
        : await options.delivery.discardDeadLetter(companyId, direction, itemId);
      if (!result) throw notFound("Item not found");
      await recordRequestAuditEvent(db, req, {
        companyId, action: action === "retry" ? "integration.dead_letter_retried" : "integration.dead_letter_discarded",
        resourceType: "integration", resourceId: result.integrationId, details: { direction, itemId },
      });
      res.json({ ok: true });
  };
  router.post("/companies/:companyId/integrations/dead-letters/:direction/:itemId/retry", deadLetterAction("retry"));
  router.post("/companies/:companyId/integrations/dead-letters/:direction/:itemId/discard", deadLetterAction("discard"));

  // ── Replies to the outside (customers) ───────────────────────────────────

  /**
   * Send a public reply on the conversation linked to a task (a Zammad ticket, a Crisp
   * chat, a WhatsApp or email thread). Ordinary task comments only ever go out as internal
   * notes; reaching a customer is always this explicit call. It needs both permission to
   * comment on the task and permission to use the integration.
   */
  router.post("/issues/:issueId/integration-replies", validate(z.object({
    body: z.string().trim().min(1).max(10_000),
    integrationId: z.string().uuid().optional(),
  }).strict()), async (req, res) => {
    const issueId = String(req.params.issueId);
    const [issue] = UUID_RE.test(issueId) ? await db.select().from(issues).where(eq(issues.id, issueId)) : [];
    if (!issue || !hasCompanyAccess(req, issue.companyId)) throw notFound("Task not found");
    const decision = await authorizationService(db).can(req.actor, "issue:comment", {
      type: "issue", companyId: issue.companyId, issueId: issue.id, projectId: issue.projectId,
      assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId, originKind: issue.originKind,
      originId: issue.originId, status: issue.status,
    });
    if (!decision.allowed) {
      if (decision.hide) throw notFound("Task not found");
      throw forbidden("You cannot comment on this task");
    }
    const links = await db.select({ integrationId: integrationLinks.integrationId }).from(integrationLinks)
      .where(and(eq(integrationLinks.companyId, issue.companyId), eq(integrationLinks.localKind, "issue"), eq(integrationLinks.localId, issue.id)));
    const candidates = req.body.integrationId ? links.filter((link) => link.integrationId === req.body.integrationId) : links;
    const replyable: IntegrationRow[] = [];
    for (const link of candidates) {
      const row = await loadIntegration(db, link.integrationId);
      if (row && row.status === "active" && integrationProvider(row.type)?.replyKinds?.includes("reply.public")
        && await canUseIntegration(db, req.actor, row)) replyable.push(row);
    }
    if (replyable.length === 0) throw unprocessable("This task is not linked to a conversation you can reply to");
    if (replyable.length > 1) throw unprocessable("This task is linked to several conversations: choose the integration");
    const row = replyable[0]!;
    const actorUser = boardUserId(req);
    const actorAgent = req.actor.type === "agent" ? req.actor.agentId ?? null : null;
    const comment = await issueService(db).addComment(issue.id, req.body.body,
      actorAgent ? { agentId: actorAgent, runId: req.actor.type === "agent" ? req.actor.runId ?? null : null } : { userId: actorUser ?? undefined },
      { authorType: actorAgent ? "agent" : "user" });
    await options.delivery.enqueueOutbound(row, { kind: "reply.public", payload: { commentId: comment.id }, issueId: issue.id });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actorAgent ? "agent" : "user",
      actorId: actorAgent ?? actorUser ?? "unknown",
      agentId: actorAgent,
      action: "issue.integration_reply_queued",
      entityType: "issue",
      entityId: issue.id,
      details: { commentId: comment.id, integrationId: row.id, integrationType: row.type },
    });
    await recordRequestAuditEvent(db, req, {
      companyId: issue.companyId, action: "integration.reply_sent", resourceType: "integration", resourceId: row.id,
      details: { issueId: issue.id, commentId: comment.id, provider: row.type },
    });
    res.status(202).json({ commentId: comment.id, integrationId: row.id });
  });

  // ── Webhooks (public: verified by the provider's signature) ───────────────

  // Endpoint checks some providers make before they sign anything (WhatsApp's GET
  // hub.challenge, Microsoft Graph's validationToken). Each provider decides what it accepts.
  const handshake = async (req: Request, res: import("express").Response) => {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return false;
    const answer = await options.delivery.webhookHandshake({ integrationId: id, method: req.method, query: req.query as Record<string, unknown> });
    if (!answer) return false;
    res.status(answer.status).type(answer.contentType).send(answer.body);
    return true;
  };

  const webhookAllowed = createWindowLimiter({ limit: options.webhookPerMinute ?? 600 });
  const limited = (req: Request, res: import("express").Response) => {
    if (webhookAllowed(`${String(req.params.id)}:${req.ip ?? "unknown"}`)) return false;
    res.set("Retry-After", "60").status(429).json({ error: "Too many webhook requests" });
    return true;
  };

  router.get("/integrations/:id/webhook", async (req, res) => {
    if (limited(req, res)) return;
    if (await handshake(req, res)) return;
    res.status(401).json({ error: "Webhook verification failed" });
  });

  router.post("/integrations/:id/webhook", async (req, res) => {
    if (limited(req, res)) return;
    if (await handshake(req, res)) return;
    const id = String(req.params.id);
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    // One answer for unknown integrations and bad signatures: nothing to enumerate.
    if (!UUID_RE.test(id) || !rawBody) {
      res.status(401).json({ error: "Webhook verification failed" });
      return;
    }
    const result = await options.delivery.receiveWebhook({
      integrationId: id, rawBody, headers: req.headers, query: req.query as Record<string, unknown>, ip: req.ip ?? null,
    });
    if (result.status === 401) {
      res.status(401).json({ error: "Webhook verification failed" });
      return;
    }
    res.status(200).json({ ok: true, duplicate: result.duplicate });
  });

  return router;
}
