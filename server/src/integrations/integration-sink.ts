import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, authUsers, integrationLinks, integrations, issueComments, issues } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../services/delivery-work-notifications.js";
import { LOW_TRUST_REVIEW_PRESET, LOW_TRUST_REVIEW_PRESET_VERSION, LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { issueService } from "../services/issues.js";
import { logActivity } from "../services/activity-log.js";
import type { IntegrationRow } from "./integration-store.js";
import type { IntegrationSink, SinkComment, SinkIssue, SinkLink } from "./types.js";

/**
 * The only way a provider reads or changes Paperclip. Every read and write is limited
 * to the integration's company and, when set, its project; a remote payload naming
 * another company's task finds nothing. Changes are logged as the integration
 * (`actorType: "system"`, `actorId: "integration:<id>"`), which the outbox skips so
 * an inbound change is never sent back out.
 */

export const integrationActorId = (integrationId: string) => `integration:${integrationId}`;
export const isIntegrationActor = (actorId: string | null | undefined) => typeof actorId === "string" && actorId.startsWith("integration:");

function toLink(row: typeof integrationLinks.$inferSelect): SinkLink {
  return {
    id: row.id,
    localKind: row.localKind as SinkLink["localKind"],
    localId: row.localId,
    remoteKind: row.remoteKind,
    remoteId: row.remoteId,
    remoteUrl: row.remoteUrl,
    remoteVersion: row.remoteVersion,
    localVersion: row.localVersion,
  };
}

/** Paperclip refuses `in_progress` without an assignee; an unassigned task waits at `todo` instead. */
function assignableStatus(status: string, hasAssignee: boolean): string {
  return status === "in_progress" && !hasAssignee ? "todo" : status;
}

export function issueFingerprint(issue: Pick<SinkIssue, "title" | "description" | "status" | "priority">): string {
  return createHash("sha256").update(JSON.stringify([issue.title, issue.description ?? "", issue.status, issue.priority])).digest("hex").slice(0, 32);
}

/** The agent an integration hands its tasks to (`config.agentId`), if it is in the same company. */
async function handlingAgentId(db: Db, integration: IntegrationRow): Promise<string | null> {
  const agentId = typeof integration.config.agentId === "string" ? integration.config.agentId : null;
  if (!agentId) return null;
  const [agent] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, integration.companyId)));
  return agent?.id ?? null;
}

/**
 * Customer content is outside content: the same low-trust review containment chat channels
 * apply (task-trust.ts). Only the integration's own agent may work on it, with read-only and
 * test tool classes, and its raw output goes through review.
 */
async function applyLowTrustContainment(db: Db, integration: IntegrationRow, issueId: string, agentId: string | null) {
  const [issue] = await db.select({ executionPolicy: issues.executionPolicy }).from(issues).where(eq(issues.id, issueId));
  const reviewPreset = {
    id: LOW_TRUST_REVIEW_PRESET,
    version: LOW_TRUST_REVIEW_PRESET_VERSION,
    rawOutputDisposition: LOW_TRUST_REVIEW_RAW_OUTPUT_DISPOSITION,
  } as const;
  const current = (issue?.executionPolicy ?? {}) as Record<string, unknown>;
  await db.update(issues).set({
    sourceTrust: { preset: LOW_TRUST_REVIEW_PRESET, disposition: "quarantined", sourceIssueId: issueId },
    executionPolicy: {
      mode: "normal",
      commentRequired: true,
      stages: [],
      ...current,
      reviewPreset,
      authorizationPolicy: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        reviewPreset,
        trustBoundary: {
          mode: LOW_TRUST_REVIEW_PRESET,
          companyId: integration.companyId,
          rootIssueId: issueId,
          issueIds: [issueId],
          allowedAgentIds: agentId ? [agentId] : [],
          allowedToolClasses: ["git.read", "tests.local"],
        },
      },
    } as never,
    updatedAt: new Date(),
  }).where(and(eq(issues.id, issueId), eq(issues.companyId, integration.companyId)));
}

export function createIntegrationSink(db: Db, integration: IntegrationRow): IntegrationSink {
  const actorId = integrationActorId(integration.id);
  const scope = (issueId: string) => and(
    eq(issues.id, issueId),
    eq(issues.companyId, integration.companyId),
    ...(integration.projectId ? [eq(issues.projectId, integration.projectId)] : []),
  );

  async function readIssue(issueId: string): Promise<SinkIssue | null> {
    const [row] = await db.select({
      id: issues.id, identifier: issues.identifier, title: issues.title, description: issues.description,
      status: issues.status, priority: issues.priority, assigneeEmail: authUsers.email,
    }).from(issues).leftJoin(authUsers, eq(authUsers.id, issues.assigneeUserId)).where(scope(issueId));
    return row ? { ...row, assigneeEmail: row.assigneeEmail ?? null } : null;
  }

  async function requireIssue(issueId: string) {
    const issue = await readIssue(issueId);
    if (!issue) throw notFound("Task not found for this integration");
    return issue;
  }

  return {
    issueFingerprint,

    async requestMaintenance(options) {
      await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.integrationDelivery);
        await tx.update(integrations).set({
          nextMaintenanceAt: new Date(),
          ...(options?.recreate ? { state: sql`${integrations.state} || '{"recreate": true}'::jsonb` } : {}),
        }).where(and(eq(integrations.id, integration.id), eq(integrations.companyId, integration.companyId)));
      });
    },

    async findLinkByRemote(remoteKind, remoteId) {
      const [row] = await db.select().from(integrationLinks).where(and(
        eq(integrationLinks.integrationId, integration.id), eq(integrationLinks.remoteKind, remoteKind), eq(integrationLinks.remoteId, remoteId)));
      return row ? toLink(row) : null;
    },

    async findLinkByLocal(localKind, localId) {
      const [row] = await db.select().from(integrationLinks).where(and(
        eq(integrationLinks.integrationId, integration.id), eq(integrationLinks.localKind, localKind), eq(integrationLinks.localId, localId)));
      return row ? toLink(row) : null;
    },

    async saveLink(input) {
      const values = {
        remoteKind: input.remoteKind,
        remoteId: input.remoteId,
        remoteUrl: input.remoteUrl ?? null,
        remoteVersion: input.remoteVersion ?? null,
        localVersion: input.localVersion ?? null,
        lastSyncedAt: new Date(),
      };
      try {
        const [row] = await db.insert(integrationLinks).values({
          companyId: integration.companyId,
          integrationId: integration.id,
          projectId: integration.projectId,
          localKind: input.localKind,
          localId: input.localId,
          ...values,
        }).onConflictDoUpdate({
          target: [integrationLinks.integrationId, integrationLinks.localKind, integrationLinks.localId],
          set: values,
        }).returning();
        return toLink(row!);
      } catch (error) {
        // The remote record is already linked to something else. Links are often saved right
        // after a send succeeded: failing here would retry, and send to the customer twice.
        type PgError = { code?: string; constraint?: string; constraint_name?: string };
        const cause = (error as { cause?: PgError }).cause ?? (error as PgError);
        if (cause?.code !== "23505" || (cause.constraint_name ?? cause.constraint) !== "integration_links_remote_uq") throw error;
        const [existing] = await db.select().from(integrationLinks).where(and(
          eq(integrationLinks.integrationId, integration.id), eq(integrationLinks.remoteKind, input.remoteKind), eq(integrationLinks.remoteId, input.remoteId)));
        if (!existing) throw error;
        return toLink(existing);
      }
    },

    readIssue,

    async readComment(commentId): Promise<SinkComment | null> {
      const [row] = await db.select({
        id: issueComments.id, issueId: issueComments.issueId, body: issueComments.body,
        userName: authUsers.name, agentName: agents.name,
      }).from(issueComments)
        .innerJoin(issues, eq(issues.id, issueComments.issueId))
        .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
        .leftJoin(agents, eq(agents.id, issueComments.authorAgentId))
        .where(and(eq(issueComments.id, commentId), eq(issueComments.companyId, integration.companyId),
          ...(integration.projectId ? [eq(issues.projectId, integration.projectId)] : [])));
      if (!row) return null;
      return { id: row.id, issueId: row.issueId, body: row.body, authorLabel: row.userName ?? row.agentName ?? "Paperclip" };
    },

    async createIssue(input) {
      const agentId = await handlingAgentId(db, integration);
      const created = await issueService(db).create(integration.companyId, {
        title: input.title,
        description: input.description,
        status: assignableStatus(input.status, Boolean(agentId)) as never,
        ...(agentId ? { assigneeAgentId: agentId } : {}),
        priority: (input.priority ?? "medium") as never,
        projectId: integration.projectId,
        // Unassigned unless the integration names its agent: otherwise a person decides.
        originKind: "integration",
        originId: `${integration.id}:${input.remoteKey}`.slice(0, 300),
        idempotencyKey: `integration:${integration.id}:${input.remoteKey}`.slice(0, 300),
      } as never);
      await logActivity(db, {
        companyId: integration.companyId, actorType: "system", actorId, action: "issue.created",
        entityType: "issue", entityId: created.id, details: { integrationId: integration.id, integrationType: integration.type },
      });
      if (input.untrusted) await applyLowTrustContainment(db, integration, created.id, agentId);
      return requireIssue(created.id);
    },

    async updateIssue(issueId, input) {
      await requireIssue(issueId);
      const patch: Record<string, unknown> = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.description !== undefined) patch.description = input.description;
      if (input.status !== undefined) {
        const [assignment] = await db.select({ agentId: issues.assigneeAgentId, userId: issues.assigneeUserId }).from(issues).where(scope(issueId));
        patch.status = assignableStatus(input.status, Boolean(assignment?.agentId || assignment?.userId));
      }
      if (input.priority !== undefined) patch.priority = input.priority;
      if (Object.keys(patch).length > 0) {
        await issueService(db).update(issueId, { ...patch, companyGuard: integration.companyId } as never);
        await logActivity(db, {
          companyId: integration.companyId, actorType: "system", actorId, action: "issue.updated",
          entityType: "issue", entityId: issueId, details: { ...patch, integrationId: integration.id, integrationType: integration.type },
        });
      }
      return requireIssue(issueId);
    },

    async addComment(issueId, input) {
      await requireIssue(issueId);
      // The integration link (saved by the provider) records which remote comment this is.
      const comment = await issueService(db).addComment(issueId, input.body, {}, {
        authorType: "system",
        ...(input.untrusted
          ? { sourceTrust: { preset: LOW_TRUST_REVIEW_PRESET, disposition: "quarantined" as const, sourceIssueId: issueId } }
          : {}),
      });
      await logActivity(db, {
        companyId: integration.companyId, actorType: "system", actorId, action: "issue.comment_added",
        entityType: "issue", entityId: issueId, details: { commentId: comment.id, integrationId: integration.id },
      });
      return { id: comment.id, issueId, body: input.body, authorLabel: integration.name };
    },
  };
}
