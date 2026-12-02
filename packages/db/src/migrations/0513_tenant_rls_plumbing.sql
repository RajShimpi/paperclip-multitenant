-- paperclip:migration-compat online_compatible: adds a NOLOGIN role, two STABLE helper functions and RLS policies on audit_logs, a table created by 0512 in this same release that no previous release reads or writes; the permissive app policy keeps every non-tenant role's access unchanged and no existing table is locked.
-- Tenant row-level security plumbing (defense in depth; see docs/MULTITENANT_PLAN.md §2.3).
--
-- Request handlers that run inside `withTenantContext` switch to the restricted
-- `paperclip_tenant` role for their transaction and set `app.current_org_id` /
-- `app.current_user_id`. Policies scoped by those settings apply only to that
-- role. Every other role (migrations, the server's own connection, background
-- workers) matches the `*_app_full` policy and behaves exactly as before.
--
-- When the connecting user lacks CREATEROLE (some managed databases), the role
-- is not created. The server then reports tenant RLS as unavailable, and
-- `PAPERCLIP_RLS=enforce` refuses to start until an operator creates the role
-- (see docs/MULTITENANT_PLAN.md).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_tenant') THEN
    BEGIN
      CREATE ROLE paperclip_tenant NOLOGIN NOBYPASSRLS;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'paperclip_tenant was not created (insufficient privilege); tenant RLS context is unavailable until an operator creates it';
    END;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_tenant') THEN
    BEGIN
      EXECUTE format('GRANT paperclip_tenant TO %I', current_user);
    EXCEPTION WHEN insufficient_privilege OR invalid_grant_operation THEN
      RAISE NOTICE 'could not grant paperclip_tenant to %; grant it to the application role manually', current_user;
    END;
    GRANT USAGE ON SCHEMA public TO paperclip_tenant;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO paperclip_tenant;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO paperclip_tenant;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO paperclip_tenant;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO paperclip_tenant;
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_current_org_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.current_org_id', true), '')::uuid $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_current_user_id() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.current_user_id', true), '') $$;
--> statement-breakpoint
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "audit_logs_app_full" ON "audit_logs"
  USING (current_user <> 'paperclip_tenant')
  WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "audit_logs_tenant_isolation" ON "audit_logs"
  USING ("company_id" = paperclip_current_org_id())
  WITH CHECK ("company_id" = paperclip_current_org_id());
