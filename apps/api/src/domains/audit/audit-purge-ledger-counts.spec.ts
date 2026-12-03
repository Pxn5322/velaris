/**
 * Audit purge ledger sealed row counts (T6.10; D-60, D-90, D-95).
 *
 * A ledger row named the partitions a purge dropped, but never how many sealed
 * rows they held. The floor was the only number in the record, so a row could
 * move a floor by four while naming a partition that held three and every later
 * run still read it as evidence. Migration 0031 records, per dropped partition,
 * the sealed rows it held, plus the floor the scope started from, and a CHECK
 * refuses a count list that does not line up with the names. The walk compares
 * the movement with those counts and fails a row that does not add up.
 *
 * These tests read the committed migration, so a purge that records no counts,
 * or a table that accepts mismatched lists, fails here.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0031_audit_purge_ledger_counts/migration.sql',
    import.meta.url,
  ),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

describe('D-95 purge ledger sealed row counts', () => {
  it('records the sealed rows of every dropped partition and the floor it moved from', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/ALTER TABLE "audit_purge_ledger"/);
    // The floor the scope had before this purge, so the movement is computable.
    expect(sql).toMatch(/"prior_floor_seq" BIGINT/);
    // The total the purge counted, and the count of each partition it named.
    expect(sql).toMatch(/"sealed_rows" BIGINT/);
    expect(sql).toMatch(/"dropped_sealed_rows" BIGINT\[\]/);
    // The ledger insert carries the counts, not only the names.
    expect(sql).toMatch(
      /"prior_floor_seq",\s+"sealed_rows",\s+"dropped_sealed_rows",/,
    );
  });

  it('accepts no counts only for a row written before the columns existed', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CONSTRAINT "audit_purge_ledger_counts"/);
    // All three, or none: a row cannot record a total without its parts. An
    // older row carries an empty list, because Prisma cannot hold a nullable one
    // and an empty list is not a count of anything.
    expect(sql).toMatch(
      /"prior_floor_seq" IS NULL\s+AND "sealed_rows" IS NULL\s+AND cardinality\("dropped_sealed_rows"\) = 0/,
    );
    expect(sql).toMatch(
      /"dropped_sealed_rows" BIGINT\[\] NOT NULL DEFAULT '\{\}'/,
    );
    // A count list that does not line up with the names is not a record.
    expect(sql).toMatch(
      /cardinality\("dropped_sealed_rows"\) = cardinality\("dropped_partitions"\)/,
    );
    expect(sql).toMatch(
      /array_position\("dropped_sealed_rows", NULL\) IS NULL/,
    );
    // The floor must have moved, and a count is never negative.
    expect(sql).toMatch(/"prior_floor_seq" < "floor_seq"/);
    expect(sql).toMatch(/"sealed_rows" >= 0/);
  });

  it('counts the sealed rows of each partition before the drop', () => {
    const sql = migrationSql();
    const counted = sql.indexOf('count(*)');
    const dropped = sql.indexOf("format('DROP TABLE %I'");

    expect(counted).toBeGreaterThanOrEqual(0);
    expect(counted).toBeLessThan(dropped);
    // Only rows with a chain position are sealed, so the count is the same
    // predicate the floor uses.
    expect(sql).toMatch(/WHERE "chain_seq" IS NOT NULL\s+GROUP BY "scope_key"/);
    expect(sql).toMatch(/ARRAY\[count\(\*\)\]/);
    // A scope dropped from several partitions keeps every count.
    expect(sql).toMatch(
      /"dropped_sealed_rows" = "audit_purge_floor"\."dropped_sealed_rows" \|\| EXCLUDED\."dropped_sealed_rows"/,
    );
    expect(sql).toMatch(
      /"sealed_rows" = "audit_purge_floor"\."sealed_rows" \+ EXCLUDED\."sealed_rows"/,
    );
  });

  it('writes the ledger before it moves the floor, with the floor it moved from', () => {
    const sql = migrationSql();
    const recorded = sql.indexOf('INSERT INTO "audit_purge_ledger"');
    const advanced = sql.indexOf('UPDATE "audit_chains" AS c');

    expect(recorded).toBeGreaterThanOrEqual(0);
    expect(advanced).toBeGreaterThan(recorded);
    // The prior floor is the head's floor read in the same statement, so the
    // record and the update cannot disagree.
    expect(sql).toMatch(
      /c\."floor_seq",\s+f\."sealed_rows",\s+f\."dropped_sealed_rows",/,
    );
  });

  it('keeps the ledger append-only', () => {
    const sql = migrationSql();

    expect(sql).not.toMatch(/DROP TRIGGER "audit_purge_ledger_append_only"/);
    expect(sql).not.toMatch(/DROP TRIGGER "audit_purge_ledger_no_truncate"/);
    // A backfill that rewrote old rows would be unrecorded evidence, so the
    // migration must not disable the triggers to fill the new columns.
    expect(sql).not.toMatch(
      /ALTER TABLE "audit_purge_ledger"\s+DISABLE TRIGGER/,
    );
  });
});
