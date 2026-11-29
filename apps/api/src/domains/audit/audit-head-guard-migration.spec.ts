/**
 * Chain head guard contract for migration 0027 (T6.10; D-60, D-89).
 *
 * `audit_chains` holds the newest sequence and hash of each scope. Without a
 * guard, one UPDATE can rewind it, and the pair "drop the newest partition,
 * rewind the head" verifies clean because the walk never sees the missing rows.
 * Migration 0027 allows only the two writes the append path makes (one sequence
 * forward, then the hash for that sequence) and refuses a delete or a truncate,
 * so a rewind needs to defeat the trigger as well as the chain.
 *
 * These tests read the committed migration. No database is needed, so they run
 * in the normal `npm run test` job.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0027_audit_head_guard/migration.sql',
    import.meta.url,
  ),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

describe('D-89 audit head guard migration', () => {
  it('allows exactly one sequence step forward', () => {
    const sql = migrationSql();
    expect(sql).toMatch(
      /NEW\."last_seq" = OLD\."last_seq" \+ 1\s+AND NEW\."last_hash" IS NOT DISTINCT FROM OLD\."last_hash"/,
    );
    expect(sql).toMatch(/BEFORE UPDATE ON "audit_chains"/);
    expect(sql).toMatch(
      /FOR EACH ROW EXECUTE FUNCTION "audit_chains_guard"\(\)/,
    );
  });

  it('refuses any other sequence change', () => {
    const sql = migrationSql();
    expect(sql).toMatch(
      /RAISE EXCEPTION 'audit_chains allows only a one-step advance'/,
    );
    // The only other accepted write stores the hash for the sequence just
    // reserved; it may not change the sequence or clear a stored hash.
    expect(sql).toMatch(
      /NEW\."last_seq" = OLD\."last_seq"\s+AND NEW\."last_hash" IS DISTINCT FROM OLD\."last_hash"/,
    );
    expect(sql).toMatch(
      /NOT \(OLD\."last_hash" IS NOT NULL AND NEW\."last_hash" IS NULL\)/,
    );
  });

  it('keeps the scope key of a head immutable', () => {
    const sql = migrationSql();
    expect(sql).toMatch(
      /NEW\."scope_key" IS DISTINCT FROM OLD\."scope_key"[\s\S]*?RAISE EXCEPTION 'audit_chains scope key is immutable'/,
    );
  });

  it('refuses a delete and a truncate, so a head cannot be dropped and re-inserted', () => {
    const sql = migrationSql();
    expect(sql).toMatch(/BEFORE DELETE ON "audit_chains"/);
    expect(sql).toMatch(/BEFORE TRUNCATE ON "audit_chains"/);
    expect(sql).toMatch(/RAISE EXCEPTION 'audit_chains is append-only'/);
  });
});
