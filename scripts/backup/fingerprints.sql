CREATE FUNCTION pg_temp.literati_fingerprints(auth_columns jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog SET timezone = 'UTC'
SET datestyle = 'ISO, YMD' SET intervalstyle = postgres SET bytea_output = hex SET extra_float_digits = 3 AS $$
DECLARE
  tab record;
  summary jsonb;
  table_key text;
  projection text;
  result jsonb := '{}';
BEGIN
  FOR tab IN
    SELECT n.nspname, c.relname, c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public','supabase_migrations','auth') AND c.relkind = 'r'
      AND (n.nspname, c.relname) <> ('auth','schema_migrations')
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    table_key := format('%I.%I', tab.nspname, tab.relname);
    projection := 't.*';
    IF tab.nspname = 'auth' AND auth_columns ? table_key THEN
      SELECT string_agg(CASE WHEN a.attname IS NULL THEN format('NULL AS %I', col) ELSE format('t.%I', col) END, ', ')
        INTO projection FROM jsonb_array_elements_text(auth_columns->table_key) col
        LEFT JOIN pg_attribute a ON a.attrelid = tab.oid AND a.attname = col AND a.attnum > 0 AND NOT a.attisdropped;
    END IF;
    EXECUTE format($q$
      SELECT jsonb_build_object('rows', count(*), 'sha256', encode(sha256(convert_to(
        coalesce(string_agg(h, '' ORDER BY h COLLATE "C"), ''), 'UTF8')), 'hex'))
      FROM (SELECT encode(sha256(convert_to(to_jsonb(r)::text, 'UTF8')), 'hex') AS h FROM (SELECT %s FROM ONLY %I.%I t) r) rows
    $q$, projection, tab.nspname, tab.relname) INTO summary;
    result := result || jsonb_build_object(table_key, summary);
  END LOOP;
  RETURN result;
END $$;

CREATE FUNCTION pg_temp.literati_security() RETURNS text LANGUAGE sql SET search_path = pg_catalog AS $$
  WITH objects AS (
    SELECT 'relation' kind, c.relname AS name, c.relowner AS owner, c.relrowsecurity, c.relforcerowsecurity,
           coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner)) acl
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','S','v','m','f')
    UNION ALL
    SELECT 'column', c.relname || '.' || a.attname, c.relowner, false, false, a.attacl
    FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid WHERE c.relnamespace = 'public'::regnamespace AND a.attacl IS NOT NULL
    UNION ALL
    SELECT 'routine', p.oid::regprocedure::text, p.proowner, p.prosecdef, false, coalesce(p.proacl, acldefault('f',p.proowner))
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
    UNION ALL
    SELECT 'default', d.defaclobjtype::text, d.defaclrole, false, false, d.defaclacl
    FROM pg_default_acl d WHERE d.defaclnamespace = 'public'::regnamespace
    UNION ALL
    SELECT 'schema', n.nspname, n.nspowner, false, false, coalesce(n.nspacl, acldefault('n',n.nspowner))
    FROM pg_namespace n WHERE n.nspname = 'public'
  ), canonical AS (
    SELECT jsonb_build_array(kind,name,pg_get_userbyid(owner),relrowsecurity,relforcerowsecurity,
      ARRAY(SELECT a::text FROM unnest(acl) a ORDER BY a::text COLLATE "C"))::text row FROM objects
    UNION ALL
    SELECT jsonb_build_array('function', p.oid::regprocedure::text, pg_get_functiondef(p.oid))::text
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p','w')
    UNION ALL
    SELECT jsonb_build_array('trigger',n.nspname,c.relname,t.tgname,pg_get_triggerdef(t.oid),t.tgenabled)::text
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid WHERE NOT t.tgisinternal AND (n.nspname = 'public'
      OR (n.nspname IN ('auth','storage','realtime') AND p.pronamespace = 'public'::regnamespace))
    UNION ALL
    SELECT jsonb_build_array('event',e.evtname,e.evtevent,e.evtenabled,e.evttags,p.oid::regprocedure::text,pg_get_userbyid(e.evtowner))::text
    FROM pg_event_trigger e JOIN pg_proc p ON p.oid = e.evtfoid WHERE p.pronamespace = 'public'::regnamespace
    UNION ALL
    SELECT jsonb_build_array('policy',schemaname,tablename,policyname,permissive,cmd,
      ARRAY(SELECT r FROM unnest(roles) r ORDER BY r COLLATE "C"),qual,with_check)::text
    FROM pg_policies WHERE schemaname IN ('public','auth') OR (schemaname = 'storage' AND tablename IN ('objects','buckets'))
      OR (schemaname,tablename) = ('realtime','messages')
    UNION ALL
    SELECT jsonb_build_array('writer',rolcanlogin,rolconnlimit,rolinherit,rolcreaterole,rolcreatedb,rolsuper,rolbypassrls,rolreplication,rolconfig)::text
    FROM pg_roles WHERE rolname = 'literati_game_writer'
    UNION ALL
    SELECT jsonb_build_array('membership',pg_get_userbyid(roleid),pg_get_userbyid(member),pg_get_userbyid(grantor),
      admin_option,to_jsonb(m)->>'inherit_option',to_jsonb(m)->>'set_option')::text
    FROM pg_auth_members m WHERE to_regrole('literati_game_writer') IN (m.roleid,m.member)
  ) SELECT encode(sha256(convert_to(coalesce(string_agg(row, E'\n' ORDER BY row COLLATE "C"),''),'UTF8')),'hex') FROM canonical
$$;

CREATE FUNCTION pg_temp.literati_auth_sequences() RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  seq record;
  state jsonb;
  result jsonb := '{}';
BEGIN
  FOR seq IN
    SELECT c.oid::regclass AS name, d.refobjid::regclass::text AS owned_by
    FROM pg_class c LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
      AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a','i')
    WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind = 'S'
  LOOP
    EXECUTE format('SELECT jsonb_build_object(''last_value'', last_value, ''is_called'', is_called) FROM %s', seq.name) INTO state;
    result := result || jsonb_build_object(seq.name::text, state || jsonb_build_object('owned_by', seq.owned_by));
  END LOOP;
  RETURN result;
END $$;
