CREATE FUNCTION pg_temp.literati_stage_auth(target regclass, columns jsonb) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  definition text;
BEGIN
  IF target IS NULL THEN RAISE SQLSTATE 'P3004'; END IF;
  -- A removed source column only needs storage for testing whether it held any value.
  SELECT string_agg(format('%I %s', col, coalesce(format_type(a.atttypid,a.atttypmod), 'text')), ', ' ORDER BY ord)
    INTO definition FROM jsonb_array_elements_text(columns) WITH ORDINALITY AS src(col,ord)
    LEFT JOIN pg_attribute a ON a.attrelid = target AND a.attname = col AND a.attnum > 0 AND NOT a.attisdropped;
  EXECUTE format('CREATE TEMP TABLE literati_auth_stage (%s) ON COMMIT DROP', definition);
END $$;

CREATE FUNCTION pg_temp.literati_load_auth(target regclass) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  missing text;
  writable text;
  has_values boolean;
BEGIN
  SELECT string_agg(format('%I IS NOT NULL', s.attname), ' OR ') FILTER (WHERE a.attname IS NULL),
         string_agg(quote_ident(s.attname), ', ' ORDER BY s.attnum) FILTER (WHERE a.attgenerated = '')
    INTO missing, writable FROM pg_attribute s
    LEFT JOIN pg_attribute a ON a.attrelid = target AND a.attname = s.attname AND a.attnum > 0 AND NOT a.attisdropped
    WHERE s.attrelid = 'pg_temp.literati_auth_stage'::regclass AND s.attnum > 0;
  IF missing IS NOT NULL THEN
    EXECUTE format('SELECT EXISTS (SELECT FROM pg_temp.literati_auth_stage WHERE %s)', missing) INTO has_values;
    IF has_values THEN RAISE SQLSTATE 'P3004'; END IF;
  END IF;
  IF writable IS NULL THEN RAISE SQLSTATE 'P3004'; END IF;
  EXECUTE format('INSERT INTO %s (%s) OVERRIDING SYSTEM VALUE SELECT %s FROM pg_temp.literati_auth_stage', target, writable, writable);
  DROP TABLE pg_temp.literati_auth_stage;
END $$;
