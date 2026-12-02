import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companyMemberships, gitlabProjectLinks, userGitlabCredentials } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { recordAuditEvent } from "../audit-logs.js";
import { authorizationService } from "../authorization.js";
import { credentialUsable } from "../gitlab/gitlab-credentials.js";
import { userBudgetBlocksNewWork } from "../user-budgets.js";
import { notifyUser } from "../notifications.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";

/**
 * Re-verifies, at every run start, that the person an agent acts for may still do this
 * work (docs/MULTITENANT_PLAN.md §6):
 *
 * - The acting person is the task's responsible person, else the agent's `acting_user_id`.
 *   There is never a fallback to anyone else.
 * - That person must still be an active member of the company (an archived or suspended
 *   membership stops the run) and able to see the task's project.
 * - When the project is linked to GitLab, they need a usable GitLab credential for every
 *   linked instance. An agent working on a GitLab-linked project without an acting person
 *   cannot start, since it would have no credential to use.
 *
 * On failure the run ends as `configuration_incomplete`, which is not retried, with the
 * reason and where to fix it. An agent dedicated to that person (`acting_user_id`) is also
 * paused, so its other queued work stops until someone fixes the access and resumes it.
 */

export type ActingUserDenialReason =
  | "acting_user_not_member"
  | "acting_user_no_project_access"
  | "acting_user_required"
  | "gitlab_credential_required"
  | "gitlab_credential_unusable"
  | "acting_user_budget_exceeded";

export type ActingUserAccessDecision =
  | { ok: true; actingUserId: string | null }
  | { ok: false; actingUserId: string | null; reason: ActingUserDenialReason; message: string };

export function effectiveActingUserId(input: { responsibleUserId: string | null | undefined; agentActingUserId: string | null | undefined }) {
  return input.responsibleUserId || input.agentActingUserId || null;
}

/** An agent's default acting person: its `acting_user_id`, else the person who created it. */
export function agentDefaultActingUserId(agent: { actingUserId?: string | null; createdByUserId?: string | null }): string | null {
  return agent.actingUserId || agent.createdByUserId || null;
}

export async function decideActingUserAccess(
  db: Db,
  input: { companyId: string; actingUserId: string | null; projectId: string | null },
): Promise<ActingUserAccessDecision> {
  const links = input.projectId
    ? await db.select({ instanceId: gitlabProjectLinks.gitlabInstanceId }).from(gitlabProjectLinks)
      .where(and(eq(gitlabProjectLinks.companyId, input.companyId), eq(gitlabProjectLinks.projectId, input.projectId)))
    : [];
  const actingUserId = input.actingUserId;
  if (!actingUserId) {
    if (links.length > 0) {
      return { ok: false, actingUserId, reason: "acting_user_required", message: "This project is linked to GitLab, so the agent needs a person to act for (set the task's responsible person or the agent's acting person)." };
    }
    return { ok: true, actingUserId };
  }

  const membership = await db.select({ status: companyMemberships.status }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, input.companyId),
    eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, actingUserId),
  )).then((rows) => rows[0] ?? null);
  // Revoking access archives or suspends the membership row, so a row that is no
  // longer active means access was taken away. A principal with no row at all (the
  // local trusted board, a legacy run) has no company role to re-check.
  if (membership && membership.status !== "active") {
    return { ok: false, actingUserId, reason: "acting_user_not_member", message: "The person this agent acts for is no longer an active member of the company." };
  }

  if (membership && input.projectId) {
    const decision = await authorizationService(db).decide({
      actor: { type: "board", userId: actingUserId, source: "session" },
      action: "project:read",
      resource: { type: "project", companyId: input.companyId, projectId: input.projectId },
    });
    if (!decision.allowed) {
      return { ok: false, actingUserId, reason: "acting_user_no_project_access", message: "The person this agent acts for no longer has access to this project." };
    }
  }

  for (const instanceId of new Set(links.map((link) => link.instanceId))) {
    const credential = await db.select({ status: userGitlabCredentials.status, expiresAt: userGitlabCredentials.expiresAt })
      .from(userGitlabCredentials)
      .where(and(eq(userGitlabCredentials.gitlabInstanceId, instanceId), eq(userGitlabCredentials.userId, actingUserId)))
      .then((rows) => rows[0] ?? null);
    if (!credential) {
      return { ok: false, actingUserId, reason: "gitlab_credential_required", message: "The person this agent acts for has not connected their GitLab account." };
    }
    if (!credentialUsable(credential)) {
      return { ok: false, actingUserId, reason: "gitlab_credential_unusable", message: `The GitLab token of the person this agent acts for is ${credential.status}; they need to reconnect it.` };
    }
  }
  const overBudget = await userBudgetBlocksNewWork(db, { companyId: input.companyId, userId: actingUserId });
  if (overBudget) {
    return { ok: false, actingUserId, reason: "acting_user_budget_exceeded", message: "The person this agent acts for has reached their monthly spend limit." };
  }
  return { ok: true, actingUserId };
}

/** Pauses an agent dedicated to the person who lost access, and records why. Never throws. */
export async function pauseDedicatedAgentForDenial(
  db: Db,
  input: { companyId: string; agentId: string; actingUserId: string | null; reason: ActingUserDenialReason },
): Promise<void> {
  try {
    const [agent] = await db.select({ actingUserId: agents.actingUserId, createdByUserId: agents.createdByUserId })
      .from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
    if (!agent || !input.actingUserId || agentDefaultActingUserId(agent) !== input.actingUserId) return;
    const { createAgentLifecycle } = await import("../agent-lifecycle.js");
    await createAgentLifecycle(db).pauseAgent(input.agentId, "system");
    await notifyUser(db, {
      companyId: input.companyId,
      userId: input.actingUserId,
      kind: "agent_paused",
      title: "An agent working for you was paused",
      body: input.reason.startsWith("gitlab_")
        ? "It needs your GitLab account. Connect or reconnect it, then resume the agent."
        : "You no longer have the access its work needs. Ask an admin to restore access or assign the agent to someone else.",
      resourceType: "agent",
      resourceId: input.agentId,
      actionUrl: `/agents/${input.agentId}`,
      dedupeKey: `agent_paused:${input.agentId}`,
    });
    await recordAuditEvent(db, {
      companyId: input.companyId,
      actorType: "system",
      actorAgentId: input.agentId,
      action: "agent.paused",
      resourceType: "agent",
      resourceId: input.agentId,
      details: { reason: input.reason, actingUserId: input.actingUserId },
    });
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error), agentId: input.agentId }, "could not pause agent after acting-user denial");
  }
}

/** Heartbeat wiring: throws a non-retryable configuration failure when access is gone. */
export async function assertActingUserAccessForRun(
  db: Db,
  input: {
    companyId: string; agentId: string; agentActingUserId: string | null; responsibleUserId: string | null; projectId: string | null;
    /** Other projects the run touches, such as the project whose workspace it executes in. */
    extraProjectIds?: ReadonlyArray<string | null>;
  },
): Promise<string | null> {
  const actingUserId = effectiveActingUserId(input);
  const projectIds = [...new Set([input.projectId, ...(input.extraProjectIds ?? [])])];
  let decision: ActingUserAccessDecision = { ok: true, actingUserId };
  for (const projectId of projectIds) {
    decision = await decideActingUserAccess(db, { companyId: input.companyId, actingUserId, projectId });
    if (!decision.ok) break;
  }
  if (decision.ok) return decision.actingUserId;
  await recordAuditEvent(db, {
    companyId: input.companyId,
    actorType: "system",
    actorAgentId: input.agentId,
    action: "agent.stopped",
    outcome: "denied",
    resourceType: "agent",
    resourceId: input.agentId,
    details: { reason: decision.reason, actingUserId, projectId: input.projectId },
  });
  if (actingUserId && (decision.reason === "gitlab_credential_required" || decision.reason === "gitlab_credential_unusable")) {
    await notifyUser(db, {
      companyId: input.companyId, userId: actingUserId, kind: "gitlab_reconnect",
      title: decision.reason === "gitlab_credential_required" ? "Connect your GitLab account" : "Reconnect your GitLab account",
      body: "An agent working for you could not start because it needs your GitLab access.",
      actionUrl: "/company/settings/security/gitlab", dedupeKey: "gitlab_required",
    });
  } else if (actingUserId && decision.reason === "acting_user_budget_exceeded") {
    const month = new Date().toISOString().slice(0, 7);
    await notifyUser(db, {
      companyId: input.companyId, userId: actingUserId, kind: "spend_limit_reached",
      title: "You reached your monthly spend limit",
      body: "Agents working for you will not start new work until next month or until an admin raises your limit.",
      actionUrl: "/company/settings/security/spend", dedupeKey: `spend_limit:${month}`,
    });
  }
  // Off the run's own settlement path: pausing cancels other work for this agent. A spend
  // limit resets with the month, so it refuses runs without pausing the agent.
  if (decision.reason !== "acting_user_budget_exceeded") {
    void pauseDedicatedAgentForDenial(db, { companyId: input.companyId, agentId: input.agentId, actingUserId, reason: decision.reason });
  }
  throw new ConfigurationIncompleteFailure(decision.message, {
    configurationIncomplete: {
      reason: decision.reason,
      companyId: input.companyId,
      agentId: input.agentId,
      actionUrl: decision.reason.startsWith("gitlab_") ? "/settings/gitlab"
        : decision.reason === "acting_user_budget_exceeded" ? "/activity/budgets" : `/agents/${input.agentId}/configuration`,
      fingerprint: `${decision.reason}:${input.agentId}:${actingUserId ?? "none"}`,
    },
  });
}
