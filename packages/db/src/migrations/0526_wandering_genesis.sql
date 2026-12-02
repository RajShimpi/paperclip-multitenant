-- paperclip:migration-compat online_compatible: creates one new table (with row-level security), adds three nullable columns to gitlab_instances (created in 0517 of this release), and adds a defaulted column plus a NOT VALID check to project_access_members; the previous release never writes source, so every row it inserts gets 'manual', and no existing row is rewritten or scanned.
-- GitLab-synced project access (docs/integrations/gitlab.md, "Access from GitLab").
CREATE TABLE "gitlab_access_exclusions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gitlab_instances" ADD COLUMN "access_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gitlab_instances" ADD COLUMN "next_access_sync_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gitlab_instances" ADD COLUMN "access_sync_error" text;--> statement-breakpoint
ALTER TABLE "project_access_members" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "gitlab_access_exclusions" ADD CONSTRAINT "gitlab_access_exclusions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_access_exclusions" ADD CONSTRAINT "gitlab_access_exclusions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_access_exclusions_project_user_uq" ON "gitlab_access_exclusions" USING btree ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "gitlab_access_exclusions_company_idx" ON "gitlab_access_exclusions" USING btree ("company_id");--> statement-breakpoint
ALTER TABLE "project_access_members" ADD CONSTRAINT "project_access_members_source_check" CHECK ("project_access_members"."source" in ('manual', 'gitlab')) NOT VALID;--> statement-breakpoint
ALTER TABLE "gitlab_access_exclusions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY paperclip_app_full ON "gitlab_access_exclusions" USING (current_user <> 'paperclip_tenant') WITH CHECK (current_user <> 'paperclip_tenant');--> statement-breakpoint
CREATE POLICY paperclip_tenant_isolation ON "gitlab_access_exclusions" USING ("company_id" = paperclip_current_org_id()) WITH CHECK ("company_id" = paperclip_current_org_id());