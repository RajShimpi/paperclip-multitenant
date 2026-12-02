import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { withTenantContext } from "@paperclipai/db";
import { auditLogListQuerySchema } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { listAuditLogs } from "../services/audit-logs.js";
import { assertCan, assertInstanceAdmin } from "./authz.js";

/**
 * Security audit log readers.
 *
 * - `GET /companies/:companyId/audit-logs`: requires `audit:view` (owner/admin by
 *   default). Non-members get 404. Reads run under the tenant RLS context.
 * - `GET /instance/audit-logs`: instance-level account events (sign-in, reset,
 *   2FA). Instance admins only.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function auditLogRoutes(db: Db) {
  const router = Router();

  router.get("/companies/:companyId/audit-logs", async (req, res) => {
    const companyId = String(req.params.companyId);
    if (!UUID_RE.test(companyId)) throw notFound("Company not found");
    await assertCan(db, req, "audit:view", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    const query = auditLogListQuerySchema.parse(req.query);
    const page = await withTenantContext(
      db,
      { companyId, userId: req.actor.type === "board" ? req.actor.userId ?? null : null },
      (tx) => listAuditLogs(tx, { companyId }, query),
    );
    res.set("Cache-Control", "no-store");
    res.json(page);
  });

  router.get("/instance/audit-logs", async (req, res) => {
    assertInstanceAdmin(req);
    const query = auditLogListQuerySchema.parse(req.query);
    const page = await listAuditLogs(db, { companyId: null }, query);
    res.set("Cache-Control", "no-store");
    res.json(page);
  });

  return router;
}
