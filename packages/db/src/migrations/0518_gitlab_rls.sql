-- paperclip:migration-compat online_compatible: enables RLS with a permissive policy for every non-tenant role on four tables created by 0517 in this same release; no previous release reads them and no existing table is touched.
-- Tenant row-level security for the GitLab tables (see 0513). Under the
-- paperclip_tenant role a request sees only its company rows, and only its own
-- GitLab credential rows. Every other role keeps full access.
ALTER TABLE "gitlab_instances" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "gitlab_instances_app_full" ON "gitlab_instances" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "gitlab_instances_tenant_isolation" ON "gitlab_instances" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "gitlab_project_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "gitlab_project_links_app_full" ON "gitlab_project_links" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "gitlab_project_links_tenant_isolation" ON "gitlab_project_links" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "gitlab_webhook_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "gitlab_webhook_deliveries_app_full" ON "gitlab_webhook_deliveries" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "gitlab_webhook_deliveries_tenant_isolation" ON "gitlab_webhook_deliveries" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());
--> statement-breakpoint
ALTER TABLE "user_gitlab_credentials" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "user_gitlab_credentials_app_full" ON "user_gitlab_credentials" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');
--> statement-breakpoint
CREATE POLICY "user_gitlab_credentials_tenant_isolation" ON "user_gitlab_credentials" USING ("company_id" = paperclip_current_org_id() AND "user_id" = paperclip_current_user_id()) WITH CHECK ("company_id" = paperclip_current_org_id() AND "user_id" = paperclip_current_user_id());
