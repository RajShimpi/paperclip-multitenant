-- Reverts 0525_equal_zemo: removes per-project agent homes. The durable heads of project
-- homes are deleted (their files stay in object storage, unreferenced); shared homes are kept.
DELETE FROM "agent_file_roots" WHERE "home_key" <> '';
--> statement-breakpoint
ALTER TABLE "agent_file_roots" DROP CONSTRAINT IF EXISTS "agent_file_roots_company_id_agent_id_home_key_pk";
--> statement-breakpoint
ALTER TABLE "agent_file_roots" ADD CONSTRAINT "agent_file_roots_company_id_agent_id_pk" PRIMARY KEY("company_id","agent_id");
--> statement-breakpoint
ALTER TABLE "agent_file_roots" DROP COLUMN IF EXISTS "home_key";
--> statement-breakpoint
ALTER TABLE "agent_instruction_working_copies" DROP COLUMN IF EXISTS "home_project_id";
