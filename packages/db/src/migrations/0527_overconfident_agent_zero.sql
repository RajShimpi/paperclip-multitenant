-- paperclip:migration-compat online_compatible: adds one nullable column to agents; the previous release never reads or writes it, so its agents stay ordinary company agents.
-- Personal agents created by Members (docs/MULTITENANT.md, "Personal agents").
ALTER TABLE "agents" ADD COLUMN "personal_owner_user_id" text;
