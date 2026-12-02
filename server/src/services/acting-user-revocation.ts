import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { recordAuditEvent } from "./audit-logs.js";

/**
 * When a person loses access to a company (removed, suspended), work running on their
 * behalf stops right away instead of at the next heartbeat (docs/MULTITENANT_PLAN.md §6):
 *
 * - every queued or running run whose responsible person they are is cancelled, and
 * - every agent dedicated to them (`acting_user_id`) is paused.
 *
 * Run admission re-checks access anyway (heartbeat/acting-user-access.ts). This only
 * makes the stop immediate. Failures are logged, not thrown: the membership change
 * itself has already succeeded.
 */

const ACTIVE_RUN_STATUSES = ["queued", "scheduled_retry", "running"] as const;

export type RevocationStopResult = { cancelledRunIds: string[]; pausedAgentIds: string[] };

export async function stopWorkForRevokedUser(
  db: Db,
  input: { companyId: string; userId: string; reason: "member_removed" | "member_suspended" | "project_access_removed" },
  deps: {
    cancelRun?: (runId: string, reason: string) => Promise<unknown>;
    pauseAgent?: (agentId: string) => Promise<unknown>;
  } = {},
): Promise<RevocationStopResult> {
  const result: RevocationStopResult = { cancelledRunIds: [], pausedAgentIds: [] };
  try {
    const cancelRun = deps.cancelRun ?? (async (runId: string, reason: string) => {
      const { heartbeatService } = await import("./heartbeat.js");
      return heartbeatService(db).cancelRun(runId, reason);
    });
    const pauseAgent = deps.pauseAgent ?? (async (agentId: string) => {
      const { createAgentLifecycle } = await import("./agent-lifecycle.js");
      return createAgentLifecycle(db).pauseAgent(agentId, "system");
    });

    const runs = await db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.responsibleUserId, input.userId),
      inArray(heartbeatRuns.status, [...ACTIVE_RUN_STATUSES]),
    ));
    for (const run of runs) {
      try {
        await cancelRun(run.id, "The person this run acts for lost access to the company");
        result.cancelledRunIds.push(run.id);
      } catch (error) {
        logger.warn({ runId: run.id, err: error instanceof Error ? error.message : String(error) }, "could not cancel run after access revocation");
      }
    }

    // Dedicated agents: acting for this person explicitly, or by default as their creator.
    const dedicated = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.companyId, input.companyId), or(
        eq(agents.actingUserId, input.userId),
        and(isNull(agents.actingUserId), eq(agents.createdByUserId, input.userId)),
      )));
    for (const agent of dedicated) {
      try {
        await pauseAgent(agent.id);
        result.pausedAgentIds.push(agent.id);
      } catch (error) {
        logger.warn({ agentId: agent.id, err: error instanceof Error ? error.message : String(error) }, "could not pause agent after access revocation");
      }
    }

    if (result.cancelledRunIds.length > 0 || result.pausedAgentIds.length > 0) {
      await recordAuditEvent(db, {
        companyId: input.companyId,
        actorType: "system",
        action: "agent.stopped",
        resourceType: "user",
        resourceId: input.userId,
        details: { reason: input.reason, cancelledRunIds: result.cancelledRunIds, pausedAgentIds: result.pausedAgentIds },
      });
    }
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error), companyId: input.companyId }, "stopping work after access revocation failed");
  }
  return result;
}
