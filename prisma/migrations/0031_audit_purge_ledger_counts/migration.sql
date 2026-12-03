-- Audit purge ledger sealed row counts (T6.10; D-60, D-90, D-95).
--
-- A ledger row named the partitions a purge dropped, but never how many sealed
-- rows they held. The floor was then the only number in the record: a row could
-- move a floor four above the prior one while naming a partition that held
-- three rows, and both the head guard and the verification walk read the claim
-- as evidence. The walk can now compare the movement with a count the purge
-- takes before it drops anything.
--
-- The floor and total columns are nullable because the ledger is append-only: a
-- row written before this migration cannot be given a count without rewriting
-- evidence, and a default of zero would read as a purge that removed nothing.
-- Prisma cannot hold a nullable list, so an older row carries an empty count
-- list and the null floor columns are what mark it as uncounted. The walk fails
-- such a row with `problem=floor_count` instead of trusting it.
--
-- The CHECK keeps a count list that lines up with the partition names: one
-- count per name, no null element and no negative value. It cannot tie a total
-- to what the partitions held, so the purge counts the rows and the walk checks
-- that the record adds up.

ALTER TABLE "audit_purge_ledger"
  ADD COLUMN "prior_floor_seq" BIGINT,
  ADD COLUMN "sealed_rows" BIGINT,
  ADD COLUMN "dropped_sealed_rows" BIGINT[] NOT NULL DEFAULT '{}';

ALTER TABLE "audit_purge_ledger"
  ADD CONSTRAINT "audit_purge_ledger_counts"
  CHECK (
    (
      -- An older row has no count list either; an empty list is not a count.
      "prior_floor_seq" IS NULL
      AND "sealed_rows" IS NULL
      AND cardinality("dropped_sealed_rows") = 0
    )
    OR (
      "prior_floor_seq" IS NOT NULL
      AND "sealed_rows" IS NOT NULL
      AND "dropped_sealed_rows" IS NOT NULL
      -- A purge always moves a floor, so the prior floor sits below it.
      AND "prior_floor_seq" >= 1
      AND "prior_floor_seq" < "floor_seq"
      AND "sealed_rows" >= 0
      -- One count per dropped partition, and a count list that a reader can
      -- line up with the names.
      AND cardinality("dropped_sealed_rows") = cardinality("dropped_partitions")
      AND array_position("dropped_sealed_rows", NULL) IS NULL
      -- `array_to_string` joins with a comma, so a sign anywhere fails.
      AND array_to_string("dropped_sealed_rows", ',') !~ '-'
    )
  );

-- The same fail-closed purge, now counting the sealed rows of each partition it
-- drops and recording the floor the scope started from. Both are taken before
-- the drop, in this transaction, so the record describes the rows that left.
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

  -- The floor each dropped partition advances, the sealed rows it held for the
  -- scope and the partitions that produced them, before any row is gone. A
  -- scope in several dropped partitions keeps the highest floor, lists every
  -- partition and sums their sealed rows.
  DROP TABLE IF EXISTS "audit_purge_floor";
  CREATE TEMP TABLE "audit_purge_floor" (
    "scope_key" VARCHAR(80) PRIMARY KEY,
    "floor_seq" BIGINT NOT NULL,
    "dropped_partitions" TEXT[] NOT NULL,
    "sealed_rows" BIGINT NOT NULL,
    "dropped_sealed_rows" BIGINT[] NOT NULL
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
        'INSERT INTO "audit_purge_floor" ("scope_key", "floor_seq", "dropped_partitions", "sealed_rows", "dropped_sealed_rows")
         SELECT "scope_key", max("chain_seq") + 1, ARRAY[%L], count(*), ARRAY[count(*)]
         FROM %I
         WHERE "chain_seq" IS NOT NULL
         GROUP BY "scope_key"
         ON CONFLICT ("scope_key") DO UPDATE
           SET "floor_seq" = GREATEST("audit_purge_floor"."floor_seq", EXCLUDED."floor_seq"),
               "dropped_partitions" = "audit_purge_floor"."dropped_partitions" || EXCLUDED."dropped_partitions",
               "sealed_rows" = "audit_purge_floor"."sealed_rows" + EXCLUDED."sealed_rows",
               "dropped_sealed_rows" = "audit_purge_floor"."dropped_sealed_rows" || EXCLUDED."dropped_sealed_rows"',
        v_partition.name,
        v_partition.name
      );
      EXECUTE format('DROP TABLE %I', v_partition.name);
      "dropped_partition" := v_partition.name;
      RETURN NEXT;
    END IF;
  END LOOP;

  -- The evidence goes in first, in this transaction, so the head guard sees it
  -- when the floor moves below. The prior floor is the head's floor in this same
  -- statement, so a record and the update it authorises cannot disagree.
  INSERT INTO "audit_purge_ledger" (
    "scope_key",
    "floor_seq",
    "dropped_partitions",
    "prior_floor_seq",
    "sealed_rows",
    "dropped_sealed_rows",
    "policy_period_years",
    "purged_at"
  )
  SELECT
    f."scope_key",
    f."floor_seq",
    f."dropped_partitions",
    c."floor_seq",
    f."sealed_rows",
    f."dropped_sealed_rows",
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
