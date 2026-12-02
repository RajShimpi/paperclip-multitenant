-- Reverts 0518_gitlab_rls.
DROP POLICY IF EXISTS "gitlab_instances_tenant_isolation" ON "gitlab_instances";
--> statement-breakpoint
DROP POLICY IF EXISTS "gitlab_instances_app_full" ON "gitlab_instances";
--> statement-breakpoint
ALTER TABLE "gitlab_instances" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "gitlab_project_links_tenant_isolation" ON "gitlab_project_links";
--> statement-breakpoint
DROP POLICY IF EXISTS "gitlab_project_links_app_full" ON "gitlab_project_links";
--> statement-breakpoint
ALTER TABLE "gitlab_project_links" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "gitlab_webhook_deliveries_tenant_isolation" ON "gitlab_webhook_deliveries";
--> statement-breakpoint
DROP POLICY IF EXISTS "gitlab_webhook_deliveries_app_full" ON "gitlab_webhook_deliveries";
--> statement-breakpoint
ALTER TABLE "gitlab_webhook_deliveries" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "user_gitlab_credentials_tenant_isolation" ON "user_gitlab_credentials";
--> statement-breakpoint
DROP POLICY IF EXISTS "user_gitlab_credentials_app_full" ON "user_gitlab_credentials";
--> statement-breakpoint
ALTER TABLE "user_gitlab_credentials" DISABLE ROW LEVEL SECURITY;
