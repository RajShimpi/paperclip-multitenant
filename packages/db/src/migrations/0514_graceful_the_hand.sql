CREATE TABLE "invite_project_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"invite_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"project_role" text DEFAULT 'developer' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invite_project_assignments_role_check" CHECK ("invite_project_assignments"."project_role" in ('project_admin', 'developer', 'viewer'))
);
--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "last_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "send_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "project_access_members" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "invite_project_assignments" ADD CONSTRAINT "invite_project_assignments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_project_assignments" ADD CONSTRAINT "invite_project_assignments_invite_id_invites_id_fk" FOREIGN KEY ("invite_id") REFERENCES "public"."invites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_project_assignments" ADD CONSTRAINT "invite_project_assignments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invite_project_assignments_invite_project_uq" ON "invite_project_assignments" USING btree ("invite_id","project_id");--> statement-breakpoint
CREATE INDEX "invite_project_assignments_company_project_idx" ON "invite_project_assignments" USING btree ("company_id","project_id");--> statement-breakpoint
ALTER TABLE "project_access_members" ADD CONSTRAINT "project_access_members_role_check" CHECK ("project_access_members"."role" is null or "project_access_members"."role" in ('project_admin', 'developer', 'viewer')) NOT VALID;