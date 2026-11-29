-- Audit chain retention floor (T6.10; D-60, D-90).
--
-- Retention drops a whole month partition, so the oldest rows of every scope in
-- that partition leave the database at once. The chain then starts above
-- sequence 1, and the walk that expected sequence 1 reported a break at every
-- later run, so a legitimate purge looked like tampering forever.
--
-- `audit_chains.floor_seq` records how far the history of a scope was purged:
-- every sequence below it left through an approved partition drop, so the walk
-- starts at the floor, and the first retained row's predecessor is the boundary
-- of what the database still holds. The external anchor carries the same floor
-- (D-89), so no later edit can lower it without failing the run.
--
-- The floor never moves backward, and it cannot name a sequence that was never
-- written. It moves only when the purge function drops a partition; the append
-- path never touches it, so its two writes stay accepted.

ALTER TABLE "audit_chains"
  ADD COLUMN "floor_seq" BIGINT NOT NULL DEFAULT 1;

ALTER TABLE "audit_chains"
  ADD CONSTRAINT "audit_chains_floor_seq_range"
  CHECK ("floor_seq" >= 1 AND "floor_seq" <= "last_seq" + 1);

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

  -- The retention step: only the floor moves, and only forward. The purge
  -- function makes this write once it has dropped the partitions.
  IF NEW."last_seq" = OLD."last_seq"
     AND NEW."last_hash" IS NOT DISTINCT FROM OLD."last_hash"
     AND NEW."floor_seq" > OLD."floor_seq" THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'audit_chains allows only a one-step advance';
END;
$$ LANGUAGE plpgsql;

-- Same fail-closed purge, now recording the floor of every scope it advances.
-- The rows of a partition are gone after the drop, so the highest sequence each
-- scope held there is read first, and the floor becomes that sequence plus one.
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

  -- The floor each dropped partition advances, per scope, before any row is
  -- gone. A scope in several dropped partitions keeps the highest floor.
  DROP TABLE IF EXISTS "audit_purge_floor";
  CREATE TEMP TABLE "audit_purge_floor" (
    "scope_key" VARCHAR(80) PRIMARY KEY,
    "floor_seq" BIGINT NOT NULL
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
        'INSERT INTO "audit_purge_floor" ("scope_key", "floor_seq")
         SELECT "scope_key", max("chain_seq") + 1 FROM %I
         WHERE "chain_seq" IS NOT NULL
         GROUP BY "scope_key"
         ON CONFLICT ("scope_key") DO UPDATE
           SET "floor_seq" = GREATEST("audit_purge_floor"."floor_seq", EXCLUDED."floor_seq")',
        v_partition.name
      );
      EXECUTE format('DROP TABLE %I', v_partition.name);
      "dropped_partition" := v_partition.name;
      RETURN NEXT;
    END IF;
  END LOOP;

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
