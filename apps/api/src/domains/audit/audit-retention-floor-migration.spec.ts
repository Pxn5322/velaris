/**
 * Audit chain retention floor contract for migration 0028 (T6.10; D-60, D-90).
 *
 * Retention drops a whole month partition, so the oldest rows of a scope leave
 * the database. The walk expected sequence 1 and reported a break on every run
 * afterwards. `audit_chains.floor_seq` records how far the history of a scope
 * was purged, the guard keeps that floor monotonic, and the purge function
 * records it before it drops the partition. These tests read the committed
 * migration, so a change that lets the floor move backward or drop a partition
 * without recording the floor fails here.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0028_audit_retention_floor/migration.sql',
    import.meta.url,
  ),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

describe('D-90 audit retention floor migration', () => {
  it('adds a per-scope floor that starts at the first sequence', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /ALTER TABLE "audit_chains"\s+ADD COLUMN "floor_seq" BIGINT NOT NULL DEFAULT 1/,
    );
    // A floor names only sequences that were written, so it cannot pass the
    // head by more than the one sequence a reservation would take.
    expect(sql).toMatch(
      /CHECK \("floor_seq" >= 1 AND "floor_seq" <= "last_seq" \+ 1\)/,
    );
  });

  it('refuses a floor that moves backward', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /NEW\."floor_seq" < OLD\."floor_seq"[\s\S]*?RAISE EXCEPTION 'audit_chains retention floor never moves backward'/,
    );
  });

  it('accepts the retention step that moves only the floor', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /NEW\."last_seq" = OLD\."last_seq"\s+AND NEW\."last_hash" IS NOT DISTINCT FROM OLD\."last_hash"\s+AND NEW\."floor_seq" > OLD\."floor_seq"[\s\S]*?RETURN NEW/,
    );
    // The two writes of the append path stay accepted, so adding the floor
    // cannot break the write side.
    expect(sql).toMatch(
      /NEW\."last_seq" = OLD\."last_seq" \+ 1\s+AND NEW\."last_hash" IS NOT DISTINCT FROM OLD\."last_hash"/,
    );
    expect(sql).toMatch(
      /RAISE EXCEPTION 'audit_chains allows only a one-step advance'/,
    );
  });

  it('records the floor of every scope before its partition is dropped', () => {
    const sql = migrationSql();
    const recorded = sql.indexOf('max("chain_seq") + 1');
    const dropped = sql.indexOf("format('DROP TABLE %I'");
    const advanced = sql.indexOf('UPDATE "audit_chains" AS c');

    expect(recorded).toBeGreaterThanOrEqual(0);
    // The rows are gone after the drop, so the floor must be read first.
    expect(dropped).toBeGreaterThan(recorded);
    expect(advanced).toBeGreaterThan(dropped);
    expect(sql).toMatch(/SET "floor_seq" = f\."floor_seq"/);
    // The purge still fails closed until the owner approves the period.
    expect(
      sql.indexOf('audit purge blocked: retention period not approved'),
    ).toBeLessThan(recorded);
  });
});
