-- Reverts 0527_overconfident_agent_zero: personal agents become ordinary company agents again
-- (they keep acting for the same person through acting_user_id).
ALTER TABLE "agents" DROP COLUMN IF EXISTS "personal_owner_user_id";
