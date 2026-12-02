BEGIN;
DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM supabase_migrations.schema_migrations WHERE name = 'disposable_fixture') THEN
    RAISE EXCEPTION 'Expected the disposable backup fixture';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_event_trigger WHERE evtname = 'ensure_rls' AND evtenabled IN ('O','A')
                 AND evtfoid = to_regprocedure('public.rls_auto_enable()')) THEN
    RAISE EXCEPTION 'Automatic RLS event trigger missing or disabled';
  END IF;
  CREATE TABLE public.backup_fixture_rls_probe (value integer);
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.backup_fixture_rls_probe'::regclass) THEN
    RAISE EXCEPTION 'Automatic RLS did not enable row security';
  END IF;
END
$check$;
ROLLBACK;
