SELECT to_regclass('public.user_avatar_taunts') IS NOT NULL AS has_avatar_taunts \gset
\if :has_avatar_taunts
  \set taunt_table public.user_avatar_taunts
\else
  \set taunt_table public.user_taunts
\endif

WITH writer AS (
  SELECT * FROM pg_roles WHERE rolname = 'literati_game_writer'
), role_sql AS (
  SELECT 1 phase, format('CREATE ROLE %I %s %s CONNECTION LIMIT %s;',rolname,
    CASE WHEN rolcanlogin THEN 'LOGIN' ELSE 'NOLOGIN' END, CASE WHEN rolinherit THEN 'INHERIT' ELSE 'NOINHERIT' END, rolconnlimit) ddl FROM writer
  UNION ALL
  SELECT 2, format('ALTER ROLE %I SET %I TO %L;', rolname, split_part(setting,'=',1), substr(setting,strpos(setting,'=')+1))
    FROM writer, unnest(rolconfig) setting
  UNION ALL
  SELECT 3, format('GRANT %I TO %I%s%s;', pg_get_userbyid(m.roleid), pg_get_userbyid(m.member),
    CASE WHEN to_jsonb(m) ? 'inherit_option' THEN format(' WITH ADMIN %s, INHERIT %s, SET %s',
      m.admin_option::text, to_jsonb(m)->>'inherit_option', to_jsonb(m)->>'set_option')
      WHEN m.admin_option THEN ' WITH ADMIN OPTION' ELSE '' END,
    CASE WHEN to_jsonb(m) ? 'inherit_option' THEN format(' GRANTED BY %I',pg_get_userbyid(m.grantor)) ELSE '' END)
    FROM pg_auth_members m, writer w WHERE w.oid IN (m.roleid,m.member)
    -- PostgreSQL 16+ creates this bootstrap grant for the role creator. The fingerprint checks it.
    AND NOT (pg_get_userbyid(m.member) = 'postgres' AND pg_get_userbyid(m.grantor) = 'supabase_admin' AND m.roleid = w.oid)
), external_sql AS (
  SELECT pg_get_triggerdef(t.oid) || ';' || CASE WHEN t.tgenabled = 'O' THEN '' ELSE
    format(' ALTER TABLE %I.%I %s TRIGGER %I;', n.nspname,c.relname,
      CASE t.tgenabled WHEN 'D' THEN 'DISABLE' WHEN 'A' THEN 'ENABLE ALWAYS' WHEN 'R' THEN 'ENABLE REPLICA' END,t.tgname) END ddl
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid WHERE NOT t.tgisinternal AND n.nspname IN ('auth','storage','realtime') AND p.pronamespace = 'public'::regnamespace
  UNION ALL
  SELECT format('CREATE EVENT TRIGGER %I ON %I%s EXECUTE FUNCTION %s; ALTER EVENT TRIGGER %I OWNER TO %I; ALTER EVENT TRIGGER %I %s;',
    e.evtname,e.evtevent,CASE WHEN e.evttags IS NULL THEN '' ELSE format(' WHEN TAG IN (%s)',(SELECT string_agg(quote_literal(tag),', ') FROM unnest(e.evttags) tag)) END,
    p.oid::regprocedure,e.evtname,pg_get_userbyid(e.evtowner),e.evtname,
    CASE e.evtenabled WHEN 'D' THEN 'DISABLE' WHEN 'A' THEN 'ENABLE ALWAYS' WHEN 'R' THEN 'ENABLE REPLICA' ELSE 'ENABLE' END)
    FROM pg_event_trigger e JOIN pg_proc p ON p.oid = e.evtfoid WHERE p.pronamespace = 'public'::regnamespace
  UNION ALL
  SELECT format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s;', policyname,schemaname,tablename,permissive,cmd,
    (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END,', ') FROM unnest(roles) r),
    CASE WHEN qual IS NULL THEN '' ELSE format(' USING (%s)',qual) END,
    CASE WHEN with_check IS NULL THEN '' ELSE format(' WITH CHECK (%s)',with_check) END) FROM pg_policies
    WHERE schemaname = 'auth' OR (schemaname = 'storage' AND tablename IN ('objects','buckets')) OR (schemaname,tablename) = ('realtime','messages')
)
SELECT jsonb_build_object(
  'snapshot', pg_export_snapshot(), 'tables', pg_temp.literati_fingerprints(), 'security', pg_temp.literati_security(),
  'auth_columns', (SELECT jsonb_object_agg(table_key, columns) FROM (
    SELECT format('%I.%I','auth',c.relname) table_key, jsonb_agg(a.attname ORDER BY a.attnum) columns
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.relnamespace = 'auth'::regnamespace AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
      AND a.attnum > 0 AND NOT a.attisdropped
      AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
    GROUP BY c.oid, c.relname) auth_tables),
  'auth_sequences', pg_temp.literati_auth_sequences(),
  'has_history', to_regnamespace('supabase_migrations') IS NOT NULL,
  'missing_taunt', EXISTS (
    SELECT FROM :taunt_table t WHERE t.audio_path IS NOT NULL AND NOT EXISTS (
      SELECT FROM storage.objects o WHERE o.bucket_id = 'custom-taunts' AND o.name = t.audio_path
    )
  ),
  'unsafe_writer', EXISTS (SELECT FROM writer WHERE rolcreaterole OR rolcreatedb OR rolsuper OR rolbypassrls OR rolreplication),
  'role_sql', coalesce((SELECT jsonb_agg(ddl ORDER BY phase,ddl) FROM role_sql),'[]'),
  'external_sql', coalesce((SELECT jsonb_agg(ddl ORDER BY ddl) FROM external_sql),'[]'),
  'storage', jsonb_build_object('buckets', coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY id) FROM storage.buckets b),'[]'),
                               'objects', coalesce((SELECT jsonb_agg(to_jsonb(o) ORDER BY bucket_id,name) FROM storage.objects o),'[]'))
);
