-- Reverts 0524_core_tenant_rls: removes the core-table tenant policies and restores the
-- tenant role's table grants (as 0513 set them).
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'paperclip_tenant_isolation' LOOP
    EXECUTE format('DROP POLICY IF EXISTS paperclip_tenant_isolation ON %I', t.tablename);
    EXECUTE format('DROP POLICY IF EXISTS paperclip_app_full ON %I', t.tablename);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_tenant') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO paperclip_tenant;
  END IF;
END $$;
