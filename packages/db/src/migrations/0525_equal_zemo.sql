-- paperclip:migration-compat requires_staging: widening the agent_file_roots primary key to (company_id, agent_id, home_key) cannot be split, because the running release upserts with ON CONFLICT (company_id, agent_id), which no longer matches a unique constraint; deploy with the previous release stopped (maintenance deploy). Accepted by the operator on 2026-12-02 when choosing per-project agent homes (option A).
-- Per-project agent homes (docs/MULTITENANT_PLAN.md, Phase 9 decision 2, approved 2026-12-02).
ALTER TABLE "agent_file_roots" ADD COLUMN "home_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_file_roots" DROP CONSTRAINT "agent_file_roots_company_id_agent_id_pk";--> statement-breakpoint
ALTER TABLE "agent_file_roots" ADD CONSTRAINT "agent_file_roots_company_id_agent_id_home_key_pk" PRIMARY KEY("company_id","agent_id","home_key");--> statement-breakpoint
ALTER TABLE "agent_instruction_working_copies" ADD COLUMN "home_project_id" uuid;
