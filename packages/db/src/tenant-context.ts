import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

/**
 * Tenant row-level security context (defense in depth).
 *
 * `withTenantContext` runs a callback in one transaction that:
 *   1. sets `app.current_org_id` and `app.current_user_id` (transaction-local), and
 *   2. switches to the restricted `paperclip_tenant` role (`SET LOCAL ROLE`).
 *
 * Tables with tenant policies (migration 0513 onward) then return and accept only
 * rows of that company, even if an application-level check was missed. Outside
 * this helper nothing changes: connections keep their own role, and the
 * `*_app_full` policies keep their access as before.
 *
 * Mode (`PAPERCLIP_RLS`):
 * - `auto` (default): switch roles when the role exists and this connection may
 *   assume it; otherwise only set the session variables.
 * - `enforce`: fail closed when the role cannot be assumed.
 * - `off`: set the session variables only.
 */

export const TENANT_DB_ROLE = "paperclip_tenant";
export const TENANT_RLS_MODES = ["auto", "enforce", "off"] as const;
export type TenantRlsMode = (typeof TENANT_RLS_MODES)[number];

export type TenantContext = {
  companyId: string;
  userId?: string | null;
};

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TenantRlsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantRlsUnavailableError";
  }
}

export function resolveTenantRlsMode(env: NodeJS.ProcessEnv = process.env): TenantRlsMode {
  const raw = env.PAPERCLIP_RLS?.trim().toLowerCase();
  if (!raw) return "auto";
  if ((TENANT_RLS_MODES as readonly string[]).includes(raw)) return raw as TenantRlsMode;
  throw new Error(`PAPERCLIP_RLS must be one of ${TENANT_RLS_MODES.join(", ")} (got "${env.PAPERCLIP_RLS}")`);
}

const availabilityByDb = new WeakMap<object, Promise<boolean>>();

/**
 * Whether this connection can assume the tenant role. Cached per Db handle: the
 * role is created by a migration and its membership changes only by operator
 * action, so a restart picks up changes.
 */
export function tenantRlsAvailable(db: Db): Promise<boolean> {
  const cached = availabilityByDb.get(db);
  if (cached) return cached;
  const probe = db
    .execute(sql`select exists (
      select 1 from pg_roles where rolname = ${TENANT_DB_ROLE}
    ) and (
      (select rolsuper from pg_roles where rolname = current_user)
      or pg_has_role(current_user, ${TENANT_DB_ROLE}, 'MEMBER')
    ) as available`)
    .then((result) => {
      const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ available?: boolean }>;
      return rows[0]?.available === true;
    })
    .catch((error: unknown) => {
      availabilityByDb.delete(db);
      throw error;
    });
  availabilityByDb.set(db, probe);
  return probe;
}

/** Test hook: forget the cached availability probe for a Db handle. */
export function resetTenantRlsAvailabilityCache(db: Db): void {
  availabilityByDb.delete(db);
}

export async function withTenantContext<T>(
  db: Db,
  context: TenantContext,
  work: (tx: DbTransaction) => Promise<T>,
  options: { mode?: TenantRlsMode } = {},
): Promise<T> {
  if (!UUID_RE.test(context.companyId)) {
    throw new TypeError("withTenantContext requires a company UUID");
  }
  const mode = options.mode ?? resolveTenantRlsMode();
  const switchRole = mode === "off" ? false : await tenantRlsAvailable(db);
  if (mode === "enforce" && !switchRole) {
    throw new TenantRlsUnavailableError(
      `PAPERCLIP_RLS=enforce but this database connection cannot assume the ${TENANT_DB_ROLE} role`,
    );
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select
      set_config('app.current_org_id', ${context.companyId}, true),
      set_config('app.current_user_id', ${context.userId ?? ""}, true)`);
    if (switchRole) {
      await tx.execute(sql.raw(`set local role ${TENANT_DB_ROLE}`));
    }
    return work(tx);
  });
}
