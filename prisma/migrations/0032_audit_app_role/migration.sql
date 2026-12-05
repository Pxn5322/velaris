-- Least-privilege audit application role (T6.10; D-60, D-103; closes D-102).
--
-- D-102 showed that the API's credential could not change the audit tables, but
-- only because the triggers refused the write: the credential was the owner and
-- held UPDATE, DELETE and TRIGGER, so it could disable or drop a trigger. The
-- boundary D-60 states was therefore not enforced by privileges. This migration
-- adds `velaris_app`, the role the API connects as, with INSERT and SELECT on
-- `audit_events`, SELECT on the chain head and the purge ledger, and the
-- ordinary read and write access the other tables need. UPDATE, DELETE,
-- TRUNCATE, REFERENCES and TRIGGER are not granted on any audit table.
--
-- The append path reserved and sealed the chain head with an INSERT ... ON
-- CONFLICT and an UPDATE on `audit_chains`. A role without UPDATE cannot do
-- that, so those two writes move into SECURITY DEFINER functions that run as
-- the table owner. They are exactly the two statements the head guard accepts,
-- and the trigger still fires inside them, so the functions add no power the
-- append path did not already have.
--
-- `velaris_app` is created LOGIN without a password, because a password is a
-- secret and never belongs in a migration. The operator sets one out of band
-- and points the API at it with APP_DATABASE_URL (SETUP_GUIDE section 4).
--
-- The role carries BYPASSRLS. Supabase's `ensure_rls` event trigger enables row
-- level security on every table in `public`, and the project has no policies at
-- all: the owner connection passed only because a table owner bypasses RLS. A
-- new role without this attribute could not read a single row. Bypassing RLS
-- keeps the row access the API already had while the grants below are what
-- narrow it; the attribute grants no INSERT, UPDATE or DELETE. If this project
-- later adds real RLS policies, revisit this: a bypassing role would ignore
-- them.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'velaris_app') THEN
    CREATE ROLE "velaris_app" LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      BYPASSRLS;
  END IF;
END
$$;

-- Also for a role that already existed before this migration ran.
ALTER ROLE "velaris_app" BYPASSRLS;

GRANT USAGE ON SCHEMA "public" TO "velaris_app";

-- Every table the application already reads or writes. The audit tables are
-- reduced below; the migration history is not application data.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON ALL TABLES IN SCHEMA "public" TO "velaris_app";
GRANT USAGE, SELECT
  ON ALL SEQUENCES IN SCHEMA "public" TO "velaris_app";
REVOKE ALL PRIVILEGES ON TABLE "_prisma_migrations" FROM "velaris_app";

-- The audit tables: append and read rows, read the head and the ledger. A write
-- the triggers would refuse cannot even be attempted by this role.
REVOKE ALL PRIVILEGES
  ON TABLE
    "audit_events",
    "audit_chains",
    "audit_purge_ledger",
    "audit_legal_holds",
    "audit_retention_policy"
  FROM "velaris_app";
GRANT SELECT, INSERT ON TABLE "audit_events" TO "velaris_app";
GRANT SELECT ON TABLE "audit_chains" TO "velaris_app";
GRANT SELECT ON TABLE "audit_purge_ledger" TO "velaris_app";
GRANT SELECT ON TABLE "audit_legal_holds" TO "velaris_app";
GRANT SELECT ON TABLE "audit_retention_policy" TO "velaris_app";

-- A table a later migration creates gets the same ordinary access, so a new
-- feature does not fail on a missing grant. New audit partitions are tightened
-- by `audit_ensure_month_partition` below, because this default would otherwise
-- give the role UPDATE on every new month.
ALTER DEFAULT PRIVILEGES IN SCHEMA "public"
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "velaris_app";
ALTER DEFAULT PRIVILEGES IN SCHEMA "public"
  GRANT USAGE, SELECT ON SEQUENCES TO "velaris_app";

-- The two head writes the append path needs, owned by the table owner so the
-- role needs no UPDATE grant. The search path is fixed, so a caller cannot
-- shadow `audit_chains` with a table of its own.
CREATE OR REPLACE FUNCTION "audit_reserve_chain_seq"(p_scope_key VARCHAR(80))
RETURNS TABLE ("reserved_seq" BIGINT, "reserved_hash" CHAR(64))
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY
    INSERT INTO "audit_chains"
      ("scope_key", "last_seq", "last_hash", "updated_at")
    VALUES (p_scope_key, 1, NULL, CURRENT_TIMESTAMP)
    ON CONFLICT ("scope_key") DO UPDATE
      SET "last_seq" = "audit_chains"."last_seq" + 1,
          "updated_at" = CURRENT_TIMESTAMP
    RETURNING "audit_chains"."last_seq", "audit_chains"."last_hash";
END;
$$;

CREATE OR REPLACE FUNCTION "audit_seal_chain_seq"(
  p_scope_key VARCHAR(80),
  p_last_seq BIGINT,
  p_event_hash CHAR(64)
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  UPDATE "audit_chains"
  SET "last_hash" = p_event_hash, "updated_at" = CURRENT_TIMESTAMP
  WHERE "scope_key" = p_scope_key AND "last_seq" = p_last_seq;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION "audit_reserve_chain_seq"(VARCHAR(80)) FROM PUBLIC;
REVOKE ALL ON FUNCTION "audit_seal_chain_seq"(VARCHAR(80), BIGINT, CHAR(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "audit_reserve_chain_seq"(VARCHAR(80)) TO "velaris_app";
GRANT EXECUTE ON FUNCTION "audit_seal_chain_seq"(VARCHAR(80), BIGINT, CHAR(64)) TO "velaris_app";

-- The horizon job stays with the owner: it creates tables and the app role must
-- never own one. Its result also keeps only the append and read rights the
-- parent grants, so the default table grant above cannot open a new month.
REVOKE ALL ON FUNCTION "audit_ensure_month_partition"(DATE) FROM PUBLIC;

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
  RETURN v_name;
END;
$$ LANGUAGE plpgsql;

-- Retention is an owner operation; the application role may not drop a
-- partition, and it has no EXECUTE grant on the purge.
REVOKE ALL ON FUNCTION "audit_purge_expired_partitions"(TIMESTAMPTZ) FROM PUBLIC;
