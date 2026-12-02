-- paperclip:migration-compat online_compatible: enables row-level security on existing company tables with a permissive policy for every role except paperclip_tenant, which no released code assumes except the audit-log reader added in this release; the server's own role (the table owner) bypasses RLS, so a running release reads and writes exactly as before. Each ALTER takes a brief catalog lock and no data is rewritten or scanned.
-- Core-table tenant row-level security (docs/MULTITENANT_PLAN.md §2.3, Phase 9).
--
-- Applies only to transactions that `withTenantContext` switched to the restricted
-- `paperclip_tenant` role:
--   * every public table with a company_id column: rows of the current company only
--     (policy "paperclip_tenant_isolation"); every other role matches
--     "paperclip_app_full" and keeps full access;
--   * companies: the current company's row only;
--   * tables without a company_id column: the tenant role loses all access, except
--     the non-sensitive columns of "user" (id, name, image) and the global role matrix.
-- Tables that already have their own tenant policies (0513, 0518, 0522) are skipped.
-- When the paperclip_tenant role does not exist (no CREATEROLE), only the policies are
-- created; tenant context is then unavailable, as 0513 explains.
DO $$
DECLARE
  t record;
  tenant_exists boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_tenant');
BEGIN
  FOR t IN
    SELECT c.relname AS table_name,
           (SELECT a.atttypid::regtype::text FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped) AS company_type
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND NOT c.relispartition
      AND c.relname NOT LIKE '\_\_%'
  LOOP
    -- Leave tables that earlier migrations already gave tenant policies.
    IF EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.table_name AND p.policyname LIKE '%tenant_isolation') THEN
      CONTINUE;
    END IF;
    IF t.table_name = 'companies' THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.table_name);
      EXECUTE format('CREATE POLICY paperclip_app_full ON %I USING (current_user <> ''paperclip_tenant'') WITH CHECK (current_user <> ''paperclip_tenant'')', t.table_name);
      EXECUTE format('CREATE POLICY paperclip_tenant_isolation ON %I USING ("id" = paperclip_current_org_id()) WITH CHECK ("id" = paperclip_current_org_id())', t.table_name);
    ELSIF t.company_type IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.table_name);
      EXECUTE format('CREATE POLICY paperclip_app_full ON %I USING (current_user <> ''paperclip_tenant'') WITH CHECK (current_user <> ''paperclip_tenant'')', t.table_name);
      IF t.company_type = 'uuid' THEN
        EXECUTE format('CREATE POLICY paperclip_tenant_isolation ON %I USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id())', t.table_name);
      ELSE
        EXECUTE format('CREATE POLICY paperclip_tenant_isolation ON %I USING ("company_id"::text = paperclip_current_org_id()::text) WITH CHECK ("company_id"::text = paperclip_current_org_id()::text)', t.table_name);
      END IF;
    ELSIF tenant_exists AND t.table_name NOT IN ('access_roles', 'access_permissions', 'access_role_permissions') THEN
      -- No company column: instance data, sign-in secrets, sessions. Closed to tenant requests.
      EXECUTE format('REVOKE ALL ON %I FROM paperclip_tenant', t.table_name);
    END IF;
  END LOOP;
  IF tenant_exists AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'user') THEN
    GRANT SELECT ("id", "name", "image") ON "user" TO paperclip_tenant;
  END IF;
END $$;
