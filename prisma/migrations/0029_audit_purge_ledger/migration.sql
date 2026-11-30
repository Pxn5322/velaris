-- Audit purge ledger (T6.10; D-60, D-90).
--
-- Migration 0028 records how far a scope was purged on the head row, but that
-- floor is a claim with no evidence behind it: any role that can update
-- `audit_chains` could raise it, and the external anchor would then record the
-- shortened history as verified. `audit_purge_ledger` is the evidence: one row
-- per purge that moved a floor, written by `audit_purge_expired_partitions` in
-- the same transaction as the partition drop, and the head guard refuses a
-- floor rise that has no matching row.
--
-- The ledger is append-only. A purge record that can be edited or deleted
-- proves nothing, so UPDATE, DELETE and TRUNCATE all raise.

CREATE TABLE "audit_purge_ledger" (
  "id" BIGSERIAL PRIMARY KEY,
  "scope_key" VARCHAR(80) NOT NULL,
  "floor_seq" BIGINT NOT NULL,
  -- The partitions this purge dropped for the scope, so the record names the
  -- rows that left and not only where the retained history now starts.
  "dropped_partitions" TEXT[] NOT NULL,
  "policy_period_years" INTEGER NOT NULL,
  "purged_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "audit_purge_ledger_scope_floor_key"
    UNIQUE ("scope_key", "floor_seq"),
  -- No purge happens at sequence 1, so a ledger row always moves a floor.
  CONSTRAINT "audit_purge_ledger_floor_seq_min" CHECK ("floor_seq" >= 2)
);

CREATE FUNCTION "audit_purge_ledger_guard"()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_purge_ledger is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "audit_purge_ledger_append_only"
  BEFORE UPDATE OR DELETE ON "audit_purge_ledger"
  FOR EACH ROW EXECUTE FUNCTION "audit_purge_ledger_guard"();

CREATE TRIGGER "audit_purge_ledger_no_truncate"
  BEFORE TRUNCATE ON "audit_purge_ledger"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_purge_ledger_guard"();

-- The 0028 guard, now requiring the ledger entry that a purge writes in the
-- same transaction. Everything else stays exactly as it was: a lower floor is
-- still refused, and the two writes of the append path are still accepted.
CREATE OR REPLACE FUNCTION "audit_chains_guard"()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."scope_key" IS DISTINCT FROM OLD."scope_key" THEN
    RAISE EXCEPTION 'audit_chains scope key is immutable';
  END IF;

  -- A floor is a retention record: rows below it are gone because the policy
  -- dropped them, so a lower floor would claim rows back that no longer exist.
  IF NEW."floor_seq" < OLD."floor_seq" THEN
    RAISE EXCEPTION 'audit_chains retention floor never moves backward';
  END IF;

  -- The reservation step: exactly one sequence forward, same predecessor hash.
  IF NEW."last_seq" = OLD."last_seq" + 1
     AND NEW."last_hash" IS NOT DISTINCT FROM OLD."last_hash" THEN
    RETURN NEW;
  END IF;

  -- The seal step: the hash for the sequence just reserved. A stored hash can
  -- never be cleared, because that would leave a sealed sequence unsealed.
  IF NEW."last_seq" = OLD."last_seq"
     AND NEW."last_hash" IS DISTINCT FROM OLD."last_hash"
     AND NOT (OLD."last_hash" IS NOT NULL AND NEW."last_hash" IS NULL) THEN
    RETURN NEW;
  END IF;

  -- The retention step: only the floor moves, only forward, and only with the
  -- purge record that says which rows left. A role that can update the head
  -- cannot shorten history without that record.
  IF NEW."last_seq" = OLD."last_seq"
     AND NEW."last_hash" IS NOT DISTINCT FROM OLD."last_hash"
     AND NEW."floor_seq" > OLD."floor_seq" THEN
    IF NOT EXISTS (
      SELECT 1
      FROM "audit_purge_ledger" AS l
      WHERE l."scope_key" = NEW."scope_key"
        AND l."floor_seq" = NEW."floor_seq"
    ) THEN
      RAISE EXCEPTION 'audit_chains floor rise needs a purge ledger entry';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'audit_chains allows only a one-step advance';
END;
$$ LANGUAGE plpgsql;

-- Same fail-closed purge, now recording its evidence before it moves a floor.
-- The floor each scope advances is read from the partition before the drop, and
-- the ledger row names every partition dropped for that scope in this call.
CREATE OR REPLACE FUNCTION "audit_purge_expired_partitions"(p_now TIMESTAMPTZ DEFAULT now())
RETURNS TABLE ("dropped_partition" TEXT) AS $$
DECLARE
  v_policy RECORD;
  v_partition RECORD;
  v_cutoff TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
BEGIN
  IF EXISTS (SELECT 1 FROM "audit_legal_holds" WHERE "released_at" IS NULL) THEN
    RAISE EXCEPTION 'audit purge blocked: legal hold active';
  END IF;

  SELECT "period_years", "approved_at" INTO v_policy
  FROM "audit_retention_policy"
  WHERE "id" = 'platform';

  IF NOT FOUND OR v_policy."approved_at" IS NULL THEN
    RAISE EXCEPTION 'audit purge blocked: retention period not approved';
  END IF;

  v_cutoff := p_now - make_interval(years => v_policy."period_years");

  -- The floor each dropped partition advances, per scope, and the partitions
  -- that produced it, before any row is gone. A scope in several dropped
  -- partitions keeps the highest floor and lists every partition.
  DROP TABLE IF EXISTS "audit_purge_floor";
  CREATE TEMP TABLE "audit_purge_floor" (
    "scope_key" VARCHAR(80) PRIMARY KEY,
    "floor_seq" BIGINT NOT NULL,
    "dropped_partitions" TEXT[] NOT NULL
  ) ON COMMIT DROP;

  FOR v_partition IN
    SELECT c.relname AS name
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'audit_events'
      AND c.relname ~ '^audit_events_[0-9]{4}_[0-9]{2}$'
  LOOP
    v_end := make_date(
      substring(v_partition.name from 14 for 4)::INT,
      substring(v_partition.name from 19 for 2)::INT,
      1
    ) + interval '1 month';
    IF v_end <= v_cutoff THEN
      EXECUTE format(
        'INSERT INTO "audit_purge_floor" ("scope_key", "floor_seq", "dropped_partitions")
         SELECT "scope_key", max("chain_seq") + 1, ARRAY[%L] FROM %I
         WHERE "chain_seq" IS NOT NULL
         GROUP BY "scope_key"
         ON CONFLICT ("scope_key") DO UPDATE
           SET "floor_seq" = GREATEST("audit_purge_floor"."floor_seq", EXCLUDED."floor_seq"),
               "dropped_partitions" = "audit_purge_floor"."dropped_partitions" || EXCLUDED."dropped_partitions"',
        v_partition.name,
        v_partition.name
      );
      EXECUTE format('DROP TABLE %I', v_partition.name);
      "dropped_partition" := v_partition.name;
      RETURN NEXT;
    END IF;
  END LOOP;

  -- The evidence goes in first, in this transaction, so the head guard sees it
  -- when the floor moves below. Only a floor that actually advances is
  -- recorded; a scope whose floor already covers the drop keeps its old record.
  INSERT INTO "audit_purge_ledger" (
    "scope_key",
    "floor_seq",
    "dropped_partitions",
    "policy_period_years",
    "purged_at"
  )
  SELECT
    f."scope_key",
    f."floor_seq",
    f."dropped_partitions",
    v_policy."period_years",
    p_now
  FROM "audit_purge_floor" AS f
  JOIN "audit_chains" AS c ON c."scope_key" = f."scope_key"
  WHERE f."floor_seq" > c."floor_seq"
    AND f."floor_seq" <= c."last_seq" + 1
  ON CONFLICT ("scope_key", "floor_seq") DO NOTHING;

  -- Record the floor for the scopes the drop advanced. The last sequence stays
  -- where it is: retention removes old rows, never the newest write.
  UPDATE "audit_chains" AS c
  SET "floor_seq" = f."floor_seq"
  FROM "audit_purge_floor" AS f
  WHERE c."scope_key" = f."scope_key"
    AND f."floor_seq" > c."floor_seq"
    AND f."floor_seq" <= c."last_seq" + 1;

  DROP TABLE IF EXISTS "audit_purge_floor";
END;
$$ LANGUAGE plpgsql;
