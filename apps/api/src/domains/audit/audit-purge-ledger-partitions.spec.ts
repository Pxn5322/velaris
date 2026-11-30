/**
 * Audit purge ledger partition names (T6.10; D-60, D-90).
 *
 * A ledger row is the evidence for a floor rise, but 0029 accepted a row with
 * an empty `dropped_partitions`, and both the head guard and the verification
 * walk were satisfied by it. That row claims a purge without naming what left.
 * Migration 0030 adds a CHECK that requires at least one name and that every
 * name is a month partition of `audit_events` (`audit_events_YYYY_MM`).
 *
 * These tests read the committed migration, so a change that accepts an empty
 * list or a name outside the partition pattern fails here.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0030_audit_purge_ledger_partitions/migration.sql',
    import.meta.url,
  ),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

/** The exact month-partition pattern the purge function can drop. */
const PARTITION_PATTERN =
  '^audit_events_[0-9]{4}_[0-9]{2}(,audit_events_[0-9]{4}_[0-9]{2})*$';

describe('D-90 purge ledger partition names', () => {
  it('refuses a ledger row that names no partition', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /ALTER TABLE "audit_purge_ledger"\s+ADD CONSTRAINT "audit_purge_ledger_partitions_named"/,
    );
    expect(sql).toContain('CHECK (');
    // The joined list must match at least one name, so `{}` cannot pass.
    expect(sql).toContain(`array_to_string("dropped_partitions", ',')`);
    expect(sql).toContain(PARTITION_PATTERN);
  });

  it('requires every name to be an audit events month partition', () => {
    const sql = migrationSql();

    // Both anchors are part of the pattern, so a name with a prefix, a suffix
    // or a second segment outside the pattern cannot pass.
    expect(sql).toContain('^audit_events_');
    expect(sql).toContain('[0-9]{4}_[0-9]{2}(,audit_events_');
    // A null element is not a name, and `array_to_string` would skip it.
    expect(sql).toContain('array_position("dropped_partitions", NULL) IS NULL');
  });

  it('keeps the ledger append-only', () => {
    const sql = migrationSql();

    // The CHECK must not replace the 0029 triggers that refuse rewrites.
    expect(sql).not.toMatch(/DROP TRIGGER "audit_purge_ledger_append_only"/);
    expect(sql).not.toMatch(/DROP TRIGGER "audit_purge_ledger_no_truncate"/);
  });
});
