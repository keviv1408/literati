DO $fixture$
BEGIN
  IF NOT EXISTS (SELECT FROM supabase_migrations.schema_migrations WHERE name = 'disposable_fixture') THEN
    RAISE EXCEPTION 'Expected the disposable backup fixture';
  END IF;

  IF to_regprocedure('public.rls_auto_enable()') IS NULL THEN
    CREATE FUNCTION public.rls_auto_enable() RETURNS event_trigger
    LANGUAGE plpgsql SET search_path = '' AS $function$
    DECLARE
      command record;
    BEGIN
      FOR command IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
        IF command.schema_name = 'public' AND command.object_type = 'table' THEN
          EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', command.objid::regclass);
        END IF;
      END LOOP;
    END
    $function$;
  END IF;

  IF NOT EXISTS (SELECT FROM pg_event_trigger WHERE evtname = 'ensure_rls') THEN
    CREATE EVENT TRIGGER ensure_rls ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
      EXECUTE FUNCTION public.rls_auto_enable();
  END IF;
END
$fixture$;
