-- paperclip:migration-compat online_compatible: replaces one trigger function with the same body plus a guard; for every trigger that passes column arguments the behaviour is identical, and the argument-less trigger on project_access_members, which the previous release never fires with UPDATE, stops failing on UPDATE.
-- paperclip_skill_access_runtime_changed (0348) looped over TG_ARGV even when its
-- trigger passes no arguments (project_access_members), and FOREACH over NULL
-- raises. No UPDATE of project_access_members existed before project roles
-- (Phase 3), so the failure was latent. With the guard, an argument-less trigger
-- treats any non-timestamp change as a change, as the rest of the function already does.
CREATE OR REPLACE FUNCTION paperclip_skill_access_runtime_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE previous jsonb; current jsonb; column_name text; changed boolean := false; company uuid; sources uuid[];
BEGIN
  IF TG_OP <> 'INSERT' THEN previous := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN current := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN
    IF TG_NARGS > 0 THEN
      FOREACH column_name IN ARRAY TG_ARGV LOOP
        IF previous->column_name IS DISTINCT FROM current->column_name THEN changed := true; END IF;
      END LOOP;
      IF NOT changed THEN RETURN NEW; END IF;
    END IF;
    IF (previous - ARRAY['updated_at', 'created_at']) IS NOT DISTINCT FROM
      (current - ARRAY['updated_at', 'created_at']) THEN RETURN NEW; END IF;
  END IF;
  company := coalesce((current->>'company_id')::uuid, (previous->>'company_id')::uuid);
  IF TG_TABLE_NAME = 'company_skill_sources' THEN
    sources := ARRAY[(previous->>'id')::uuid, (current->>'id')::uuid];
  ELSIF TG_TABLE_NAME = 'project_skill_sources' THEN
    sources := ARRAY[(previous->>'source_id')::uuid, (current->>'source_id')::uuid];
  ELSE
    SELECT array_agg(DISTINCT source_id) INTO sources FROM project_skill_sources WHERE company_id = company
      AND project_id = ANY(CASE WHEN TG_TABLE_NAME = 'projects'
        THEN ARRAY[(previous->>'id')::uuid, (current->>'id')::uuid]
        ELSE ARRAY[(previous->>'project_id')::uuid, (current->>'project_id')::uuid] END);
  END IF;
  PERFORM paperclip_invalidate_skill_source_runtimes(company, sources);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
