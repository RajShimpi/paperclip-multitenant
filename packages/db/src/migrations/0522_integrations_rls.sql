-- paperclip:migration-compat online_compatible: enables RLS with a permissive policy for every non-tenant role on five tables created by 0521 in this same release; no previous release reads them and no existing table is touched.
-- Tenant row-level security for the integration tables (see 0513). Under the
-- paperclip_tenant role a request sees only its company rows. Every other role keeps full access.
ALTER TABLE "integrations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "integrations_app_full" ON "integrations" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "integrations_tenant_isolation" ON "integrations" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "integration_permissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "integration_permissions_app_full" ON "integration_permissions" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "integration_permissions_tenant_isolation" ON "integration_permissions" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "integration_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "integration_events_app_full" ON "integration_events" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "integration_events_tenant_isolation" ON "integration_events" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "outbound_messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "outbound_messages_app_full" ON "outbound_messages" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "outbound_messages_tenant_isolation" ON "outbound_messages" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "integration_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "integration_links_app_full" ON "integration_links" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "integration_links_tenant_isolation" ON "integration_links" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
