import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { costEvents, userBudgetLimits } from "@paperclipai/db";

/**
 * Per-person monthly spend limits (`user_budget_limits`). Spend is the sum of
 * `cost_events.cost_cents` recorded with this person as `responsible_user_id` since the
 * start of the current UTC month. A hard stop refuses new runs acting for them (checked
 * at run start, see heartbeat/acting-user-access.ts). The existing company, agent and
 * project budget policies still apply on top.
 *
 * Known limit: spend counts recorded cost events only. Work already admitted and still
 * running is not reserved against the person's limit, so it can overshoot by up to the
 * cost of the runs in flight when the limit is reached.
 */

type BudgetDb = Pick<Db, "select">;

export function utcMonthStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export async function userSpendThisMonthCents(db: BudgetDb, input: { companyId: string; userId: string; now?: Date }): Promise<number> {
  const [row] = await db
    .select({ total: sql<string | null>`coalesce(sum(${costEvents.costCents}), 0)` })
    .from(costEvents)
    .where(and(
      eq(costEvents.companyId, input.companyId),
      eq(costEvents.responsibleUserId, input.userId),
      gte(costEvents.occurredAt, utcMonthStart(input.now)),
    ));
  return Math.round(Number(row?.total ?? 0));
}

export async function getUserBudgetLimit(db: BudgetDb, input: { companyId: string; userId: string }) {
  return db.select().from(userBudgetLimits)
    .where(and(eq(userBudgetLimits.companyId, input.companyId), eq(userBudgetLimits.userId, input.userId)))
    .then((rows) => rows[0] ?? null);
}

export type UserBudgetStatus = {
  userId: string;
  monthlyCents: number;
  hardStopEnabled: boolean;
  spentCents: number;
  exceeded: boolean;
};

export async function userBudgetStatus(db: BudgetDb, input: { companyId: string; userId: string; now?: Date }): Promise<UserBudgetStatus | null> {
  const limit = await getUserBudgetLimit(db, input);
  if (!limit) return null;
  const spentCents = await userSpendThisMonthCents(db, input);
  return {
    userId: input.userId,
    monthlyCents: limit.monthlyCents,
    hardStopEnabled: limit.hardStopEnabled,
    spentCents,
    exceeded: spentCents >= limit.monthlyCents,
  };
}

/** True when a hard-stop limit for this person is reached; new runs acting for them must not start. */
export async function userBudgetBlocksNewWork(db: BudgetDb, input: { companyId: string; userId: string; now?: Date }): Promise<UserBudgetStatus | null> {
  const status = await userBudgetStatus(db, input);
  return status && status.hardStopEnabled && status.exceeded ? status : null;
}

export async function listUserBudgets(db: BudgetDb, companyId: string, now: Date = new Date()): Promise<UserBudgetStatus[]> {
  const limits = await db.select().from(userBudgetLimits).where(eq(userBudgetLimits.companyId, companyId));
  const spend = await db
    .select({ userId: costEvents.responsibleUserId, total: sql<string>`coalesce(sum(${costEvents.costCents}), 0)` })
    .from(costEvents)
    .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, utcMonthStart(now))))
    .groupBy(costEvents.responsibleUserId);
  const byUser = new Map(spend.map((row) => [row.userId, Math.round(Number(row.total))]));
  return limits.map((limit) => {
    const spentCents = byUser.get(limit.userId) ?? 0;
    return { userId: limit.userId, monthlyCents: limit.monthlyCents, hardStopEnabled: limit.hardStopEnabled, spentCents, exceeded: spentCents >= limit.monthlyCents };
  });
}

export async function setUserBudgetLimit(
  db: Db,
  input: { companyId: string; userId: string; monthlyCents: number; hardStopEnabled: boolean; actorUserId: string | null },
) {
  const now = new Date();
  const [row] = await db.insert(userBudgetLimits).values({
    companyId: input.companyId,
    userId: input.userId,
    monthlyCents: input.monthlyCents,
    hardStopEnabled: input.hardStopEnabled,
    createdByUserId: input.actorUserId,
  }).onConflictDoUpdate({
    target: [userBudgetLimits.companyId, userBudgetLimits.userId],
    set: { monthlyCents: input.monthlyCents, hardStopEnabled: input.hardStopEnabled, updatedAt: now },
  }).returning();
  return row!;
}

export async function deleteUserBudgetLimit(db: Db, input: { companyId: string; userId: string }): Promise<boolean> {
  const removed = await db.delete(userBudgetLimits)
    .where(and(eq(userBudgetLimits.companyId, input.companyId), eq(userBudgetLimits.userId, input.userId)))
    .returning({ id: userBudgetLimits.id });
  return removed.length > 0;
}
