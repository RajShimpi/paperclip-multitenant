-- Reverts 0513_tenant_rls_plumbing. Run with `pnpm --filter @paperclipai/db rollback 0513_tenant_rls_plumbing --confirm`.
-- The paperclip_tenant role is cluster-wide and may serve other databases on the
-- same cluster, so this keeps the role and only removes its grants here. To drop it:
--   DROP OWNED BY paperclip_tenant; DROP ROLE paperclip_tenant;
DROP POLICY IF EXISTS "audit_logs_tenant_isolation" ON "audit_logs";
--> statement-breakpoint
DROP POLICY IF EXISTS "audit_logs_app_full" ON "audit_logs";
--> statement-breakpoint
ALTER TABLE "audit_logs" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP FUNCTION IF EXISTS paperclip_current_user_id();
--> statement-breakpoint
DROP FUNCTION IF EXISTS paperclip_current_org_id();
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_tenant') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM paperclip_tenant;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM paperclip_tenant;
    REVOKE USAGE ON SCHEMA public FROM paperclip_tenant;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM paperclip_tenant;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE USAGE, SELECT ON SEQUENCES FROM paperclip_tenant;
  END IF;
END $$;
