import { Router } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { companyMemberships } from "@paperclipai/db";
import { notFound, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { deleteUserBudgetLimit, listUserBudgets, setUserBudgetLimit, userBudgetStatus } from "../services/user-budgets.js";
import { assertCan, assertCompanyAccess } from "./authz.js";

/**
 * Per-person monthly spend limits.
 * - GET /companies/:companyId/user-budgets, PUT/DELETE …/:userId: `budgets:manage`
 *   (owners and admins by default).
 * - GET /companies/:companyId/user-budgets/me: any member, their own limit and spend.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const setLimitSchema = z.object({
  monthlyCents: z.number().int().min(0).max(1_000_000_000),
  hardStopEnabled: z.boolean().optional(),
}).strict();

export function userBudgetRoutes(db: Db) {
  const router = Router();

  function companyIdOf(raw: unknown): string {
    const companyId = String(raw);
    if (!UUID_RE.test(companyId)) throw notFound("Company not found");
    return companyId;
  }

  router.get("/companies/:companyId/user-budgets/me", async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw notFound("No budget for this caller");
    res.json({ budget: await userBudgetStatus(db, { companyId, userId: req.actor.userId }) });
  });

  router.get("/companies/:companyId/user-budgets", async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    await assertCan(db, req, "budgets:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    res.json({ budgets: await listUserBudgets(db, companyId) });
  });

  router.put("/companies/:companyId/user-budgets/:userId", validate(setLimitSchema), async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    await assertCan(db, req, "budgets:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    const userId = String(req.params.userId);
    const [member] = await db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId),
    ));
    if (!member) throw unprocessable("Spend limits apply to members of this company");
    const actorUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    const row = await setUserBudgetLimit(db, {
      companyId, userId, monthlyCents: req.body.monthlyCents, hardStopEnabled: req.body.hardStopEnabled ?? true, actorUserId,
    });
    await logActivity(db, {
      companyId, actorType: "user", actorId: actorUserId ?? "board", action: "budget.user_limit_set",
      entityType: "user", entityId: userId, details: { monthlyCents: row.monthlyCents, hardStopEnabled: row.hardStopEnabled },
    });
    res.json({ budget: await userBudgetStatus(db, { companyId, userId }) });
  });

  router.delete("/companies/:companyId/user-budgets/:userId", async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    await assertCan(db, req, "budgets:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    const userId = String(req.params.userId);
    if (!(await deleteUserBudgetLimit(db, { companyId, userId }))) throw notFound("No spend limit for this person");
    await logActivity(db, {
      companyId, actorType: "user", actorId: req.actor.type === "board" ? req.actor.userId ?? "board" : "board",
      action: "budget.user_limit_removed", entityType: "user", entityId: userId, details: {},
    });
    res.json({ ok: true });
  });

  return router;
}
