-- 0516 only made paperclip_skill_access_runtime_changed tolerate argument-less
-- UPDATE triggers. Keeping the fixed function is safe for every older release,
-- so rolling back is a no-op.
SELECT 1;
