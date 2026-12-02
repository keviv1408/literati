SET LOCAL search_path = pg_catalog;
DO $$
DECLARE
  rel record;
  occupied boolean;
  grant_row record;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'literati_game_writer') OR EXISTS (
    SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','S','v','m','f')
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  ) OR EXISTS (
    SELECT FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.oid IS DISTINCT FROM to_regprocedure('public.rls_auto_enable()')
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  ) THEN RAISE SQLSTATE 'P3001'; END IF;

  -- Keep signups and uploads from racing the empty-target check.
  LOCK TABLE auth.users, auth.identities, storage.objects, storage.buckets IN SHARE ROW EXCLUSIVE MODE;
  FOR rel IN SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p') AND ((n.nspname IN ('auth','supabase_migrations') AND (n.nspname,c.relname) <> ('auth','schema_migrations'))
      OR (n.nspname = 'storage' AND c.relname IN ('objects','buckets')))
  LOOP
    EXECUTE format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE',rel.nspname,rel.relname);
    EXECUTE format('SELECT EXISTS (SELECT FROM %I.%I)',rel.nspname,rel.relname) INTO occupied;
    IF occupied THEN RAISE SQLSTATE 'P3001'; END IF;
  END LOOP;

  IF EXISTS (SELECT FROM pg_event_trigger WHERE evtname = 'ensure_rls' AND evtfoid = to_regprocedure('public.rls_auto_enable()')) THEN
    DROP EVENT TRIGGER ensure_rls;
  END IF;
  DROP FUNCTION IF EXISTS public.rls_auto_enable();
  DROP TABLE IF EXISTS supabase_migrations.seed_files, supabase_migrations.schema_migrations;
  DROP SCHEMA IF EXISTS supabase_migrations;

  -- Otherwise fresh Supabase grants on new objects can reopen revoked player columns and RPCs.
  FOR grant_row IN
    SELECT DISTINCT d.defaclobjtype, a.grantee FROM pg_default_acl d, aclexplode(d.defaclacl) a
    WHERE d.defaclrole = current_user::regrole AND d.defaclnamespace = 'public'::regnamespace
  LOOP
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON %s FROM %s',
      CASE grant_row.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' END,
      CASE WHEN grant_row.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grant_row.grantee)) END);
  END LOOP;
END $$;
