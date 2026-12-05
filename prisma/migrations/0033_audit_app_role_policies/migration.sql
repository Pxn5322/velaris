-- Explicit row policies in place of the RLS bypass (T6.10; D-103, D-104).
--
-- D-103 gave `velaris_app` the bypass attribute because Supabase's `ensure_rls`
-- event trigger enables row security on every table in `public` and this
-- project has no policies. The grants stayed the audit boundary, but the
-- attribute also removed row security from the ordinary tables, which is more
-- access than the API needs. This migration takes the attribute back and writes
-- one policy per table: SELECT and INSERT on `audit_events`, SELECT on the
-- chain head, the purge ledger, the legal holds and the retention policy, and a
-- permissive policy on every other table, where the grants are the limit.
--
-- Supabase creates every new table with row security, so the policy must follow
-- the table. `velaris_app_policy` is the one definition, and the platform's
-- `rls_auto_enable` trigger calls it after it enables row security. That
-- function is owned by `postgres` and is part of the Supabase installation: a
-- platform upgrade can replace it. If that happens, a new table has row
-- security and no policy for the role; run the loop below again, or add the
-- policy in the migration that creates the table.

ALTER ROLE "velaris_app" NOBYPASSRLS;

-- One policy per table, chosen by the table. `_prisma_migrations` keeps no
-- policy: the role holds no privilege on it, so a policy would grant nothing.
CREATE OR REPLACE FUNCTION "velaris_app_policy"(p_table REGCLASS)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_name TEXT;
  v_append BOOLEAN;
  v_read_only BOOLEAN;
BEGIN
  SELECT c.relname INTO v_name FROM pg_class c WHERE c.oid = p_table;
  IF v_name IS NULL OR v_name = '_prisma_migrations' THEN
    RETURN;
  END IF;

  -- The event table and every month partition of it: append and read.
  v_append := v_name = 'audit_events' OR EXISTS (
    SELECT 1
    FROM pg_inherits i
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE i.inhrelid = p_table AND p.relname = 'audit_events'
  );
  -- The tables the append path and the verification job only read.
  v_read_only := v_name IN (
    'audit_chains', 'audit_purge_ledger', 'audit_legal_holds',
    'audit_retention_policy'
  );

  IF v_append THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = v_name
        AND policyname = 'velaris_app_select'
    ) THEN
      EXECUTE format(
        'CREATE POLICY "velaris_app_select" ON %s FOR SELECT TO "velaris_app" USING (true)',
        p_table
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = v_name
        AND policyname = 'velaris_app_insert'
    ) THEN
      EXECUTE format(
        'CREATE POLICY "velaris_app_insert" ON %s FOR INSERT TO "velaris_app" WITH CHECK (true)',
        p_table
      );
    END IF;
    RETURN;
  END IF;

  IF v_read_only THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = v_name
        AND policyname = 'velaris_app_select'
    ) THEN
      EXECUTE format(
        'CREATE POLICY "velaris_app_select" ON %s FOR SELECT TO "velaris_app" USING (true)',
        p_table
      );
    END IF;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = v_name
      AND policyname = 'velaris_app_access'
  ) THEN
    EXECUTE format(
      'CREATE POLICY "velaris_app_access" ON %s FOR ALL TO "velaris_app" USING (true) WITH CHECK (true)',
      p_table
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION "velaris_app_policy"(REGCLASS) FROM PUBLIC;

-- Every table that has row security today. The helper also covers the month
-- partitions of `audit_events`, so a direct read of a partition follows the
-- same SELECT rule as the parent.
DO $$
DECLARE
  v_table RECORD;
BEGIN
  FOR v_table IN
    SELECT c.oid
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity
  LOOP
    PERFORM "velaris_app_policy"(v_table.oid);
  END LOOP;
END
$$;

-- New tables: enable row security, then give the role the policy that matches
-- its grants. The body keeps the platform behaviour and adds the second call.
CREATE OR REPLACE FUNCTION public.rls_auto_enable()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  cmd record;
  tbl name;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        SELECT c.relname INTO tbl FROM pg_catalog.pg_class c WHERE c.oid = cmd.objid;
        EXECUTE format('alter table if exists %I.%I enable row level security', cmd.schema_name, tbl);
        PERFORM public."velaris_app_policy"(cmd.objid);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$function$;

-- The month job creates a partition with CREATE TABLE, so the trigger above
-- already gives it the policy. The explicit call keeps the partition aligned
-- when a platform upgrade has replaced the trigger.
CREATE OR REPLACE FUNCTION "audit_ensure_month_partition"(p_month DATE)
RETURNS TEXT AS $$
DECLARE
  v_name TEXT := 'audit_events_' || to_char(p_month, 'YYYY_MM');
BEGIN
  IF to_regclass(v_name) IS NOT NULL THEN
    RETURN v_name;
  END IF;
  EXECUTE format(
    'CREATE TABLE %I PARTITION OF "audit_events" FOR VALUES FROM (%L) TO (%L)',
    v_name,
    date_trunc('month', p_month),
    date_trunc('month', p_month) + interval '1 month'
  );
  EXECUTE format(
    'REVOKE ALL PRIVILEGES ON TABLE %I FROM "velaris_app"', v_name
  );
  EXECUTE format(
    'GRANT SELECT, INSERT ON TABLE %I TO "velaris_app"', v_name
  );
  PERFORM "velaris_app_policy"(v_name::regclass);
  RETURN v_name;
END;
$$ LANGUAGE plpgsql;
