/**
 * Audit purge ledger contract for migration 0029 (T6.10; D-60, D-90).
 *
 * The retention floor of 0028 is a claim: every sequence below it left through
 * an approved partition drop. Without evidence, any role that can update
 * `audit_chains` could raise the floor and the external anchor would then
 * record the shortened history as verified. `audit_purge_ledger` carries that
 * evidence: one append-only row per purge that moved a floor, written by
 * `audit_purge_expired_partitions` in the same transaction as the drop, and the
 * head guard refuses a floor rise without the matching row.
 *
 * These tests read the committed migration, so a change that lets a floor rise
 * without a ledger entry, or a ledger that can be rewritten, fails here.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0029_audit_purge_ledger/migration.sql',
    import.meta.url,
  ),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

describe('D-90 audit purge ledger migration', () => {
  it('creates one append-only ledger row per purge that moved a floor', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CREATE TABLE "audit_purge_ledger"/);
    expect(sql).toMatch(/"scope_key" VARCHAR\(80\) NOT NULL/);
    expect(sql).toMatch(/"floor_seq" BIGINT NOT NULL/);
    // The record names the partitions whose rows left, not only the new floor.
    expect(sql).toMatch(/"dropped_partitions" TEXT\[\] NOT NULL/);
    expect(sql).toMatch(/"purged_at" TIMESTAMPTZ NOT NULL DEFAULT now\(\)/);
    expect(sql).toMatch(/UNIQUE \("scope_key", "floor_seq"\)/);
    // No purge happens at sequence 1, so a ledger row always moves a floor.
    expect(sql).toMatch(/CHECK \("floor_seq" >= 2\)/);
    expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "audit_purge_ledger"/);
    expect(sql).toMatch(/BEFORE TRUNCATE ON "audit_purge_ledger"/);
    expect(sql).toMatch(/audit_purge_ledger is append-only/);
  });

  it('refuses a floor rise that has no purge ledger entry', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /NEW\."last_seq" = OLD\."last_seq"\s+AND NEW\."last_hash" IS NOT DISTINCT FROM OLD\."last_hash"\s+AND NEW\."floor_seq" > OLD\."floor_seq"[\s\S]*?EXISTS \([\s\S]*?FROM "audit_purge_ledger"[\s\S]*?l\."scope_key" = NEW\."scope_key"[\s\S]*?l\."floor_seq" = NEW\."floor_seq"[\s\S]*?RAISE EXCEPTION 'audit_chains floor rise needs a purge ledger entry'/,
    );
  });

  it('keeps the backward-floor refusal and the append path', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /NEW\."floor_seq" < OLD\."floor_seq"[\s\S]*?RAISE EXCEPTION 'audit_chains retention floor never moves backward'/,
    );
    expect(sql).toMatch(
      /NEW\."last_seq" = OLD\."last_seq" \+ 1\s+AND NEW\."last_hash" IS NOT DISTINCT FROM OLD\."last_hash"/,
    );
    expect(sql).toMatch(
      /RAISE EXCEPTION 'audit_chains allows only a one-step advance'/,
    );
  });

  it('writes the ledger before it moves a floor, in the same transaction', () => {
    const sql = migrationSql();
    const dropped = sql.indexOf("format('DROP TABLE %I'");
    const recorded = sql.indexOf('INSERT INTO "audit_purge_ledger"');
    const advanced = sql.indexOf('UPDATE "audit_chains" AS c');

    expect(dropped).toBeGreaterThanOrEqual(0);
    expect(recorded).toBeGreaterThan(dropped);
    expect(advanced).toBeGreaterThan(recorded);
    // Every dropped partition of the scope reaches the ledger row.
    expect(sql).toMatch(
      /"dropped_partitions" = "audit_purge_floor"\."dropped_partitions" \|\| EXCLUDED\."dropped_partitions"/,
    );
  });

  it('records nothing while the purge still fails closed', () => {
    const sql = migrationSql();
    const hold = sql.indexOf('audit purge blocked: legal hold active');
    const approval = sql.indexOf(
      'audit purge blocked: retention period not approved',
    );
    const recorded = sql.indexOf('INSERT INTO "audit_purge_ledger"');

    expect(hold).toBeGreaterThanOrEqual(0);
    expect(approval).toBeGreaterThan(hold);
    expect(recorded).toBeGreaterThan(approval);
  });
});
