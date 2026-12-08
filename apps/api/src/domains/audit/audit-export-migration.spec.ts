/**
 * Migration 0034 contract for signed audit exports (T6.10; D-60, INV-08; D-107).
 *
 * The seven-day ceiling belongs in the database, not only in the service: a
 * row that outlives it is a copy of history kept past the period the owner
 * approved. The signing-key table is append-only for the same reason the purge
 * ledger is: a rotated key must stay published, so an artifact signed with it
 * still verifies, and no later statement may rewrite what it said.
 *
 * These cases read the committed migration, so a dropped CHECK, a missing
 * trigger or a missing grant fails here without a database.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0034_audit_export/migration.sql',
    import.meta.url,
  ),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

describe('0034 audit export migration (D-107)', () => {
  it('creates the signing key table with one algorithm and a safe key id', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CREATE TABLE "audit_signing_keys"/);
    expect(sql).toMatch(/"key_id" VARCHAR\(64\) PRIMARY KEY/);
    expect(sql).toMatch(/"public_key" TEXT NOT NULL/);
    expect(sql).toMatch(/CHECK \("algorithm" = 'ed25519'\)/);
    expect(sql).toMatch(/"key_id" ~ '\^\[A-Za-z0-9\._-\]\{1,64\}\$'/);
  });

  it('keeps a signing key append-only', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/"audit_signing_keys_no_update"/);
    expect(sql).toMatch(/"audit_signing_keys_no_delete"/);
    expect(sql).toMatch(/"audit_signing_keys_no_truncate"/);
    expect(sql).toMatch(/BEFORE UPDATE ON "audit_signing_keys"/);
    expect(sql).toMatch(/BEFORE DELETE ON "audit_signing_keys"/);
    expect(sql).toMatch(/audit_signing_keys is append-only/);
  });

  it('creates the artifact table with the tenant, the signature and the key', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CREATE TABLE "audit_export_artifacts"/);
    expect(sql).toMatch(/"tenant_id" UUID NOT NULL/);
    expect(sql).toMatch(/"scope_key" VARCHAR\(80\) NOT NULL/);
    expect(sql).toMatch(/"key_id" VARCHAR\(64\) NOT NULL/);
    expect(sql).toMatch(/"signature" TEXT NOT NULL/);
    expect(sql).toMatch(/"document" JSONB NOT NULL/);
    expect(sql).toMatch(/REFERENCES "tenants"\s*\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(
      /CREATE INDEX "audit_export_artifacts_tenant_created_idx"/,
    );
    expect(sql).toMatch(/CREATE INDEX "audit_export_artifacts_expires_idx"/);
  });

  it('bounds the artifact lifetime at seven days in the database', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/"audit_export_artifacts_ttl"/);
    expect(sql).toMatch(/"expires_at" > "created_at"/);
    expect(sql).toMatch(/"expires_at" <= "created_at" \+ interval '7 days'/);
  });

  it('lets the application role insert and read only', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON TABLE "audit_signing_keys" TO "velaris_app"/,
    );
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON TABLE "audit_export_artifacts" TO "velaris_app"/,
    );
    expect(sql).not.toMatch(
      /GRANT (UPDATE|DELETE|TRUNCATE|TRIGGER)[^;]*audit_/,
    );
    expect(sql).toMatch(
      /SELECT "velaris_app_policy"\('audit_signing_keys'::regclass\)/,
    );
    expect(sql).toMatch(
      /SELECT "velaris_app_policy"\('audit_export_artifacts'::regclass\)/,
    );
  });
});
