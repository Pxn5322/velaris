/**
 * Least-privilege audit application role (T6.10; D-60, D-103; closes D-102).
 *
 * D-102 showed that the API's credential could not change the audit tables, but
 * only because the triggers refused the write: the credential owned the tables
 * and held UPDATE, DELETE and TRIGGER, so it could disable or drop a trigger.
 * Migration 0032 adds `velaris_app`, the role the API connects as, with INSERT
 * and SELECT on `audit_events` and SELECT on the chain head and the purge
 * ledger, and moves the two chain-head writes into security-definer functions.
 *
 * These tests read the committed migration, the append path and the probe, so a
 * grant of UPDATE, DELETE or TRIGGER on an audit table, a direct head write in
 * the service, or a probe that stops proving the refusals fails here. No
 * database is needed, so they run in the normal `npm run test` job.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0032_audit_app_role/migration.sql',
    import.meta.url,
  ),
);
const SERVICE_PATH = fileURLToPath(
  new URL('./audit.service.ts', import.meta.url),
);
const PRISMA_SERVICE_PATH = fileURLToPath(
  new URL('../../infrastructure/prisma/prisma.service.ts', import.meta.url),
);
const PROBE_PATH = fileURLToPath(
  new URL('../../../../../scripts/probe-audit-app-role.mjs', import.meta.url),
);
const PACKAGE_PATH = fileURLToPath(
  new URL('../../../../../package.json', import.meta.url),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

function read(path: string): string {
  expect(existsSync(path)).toBe(true);
  return readFileSync(path, 'utf8');
}

describe('D-103 least-privilege audit application role', () => {
  it('creates one non-superuser login role, once', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CREATE ROLE "velaris_app" LOGIN/);
    expect(sql).toMatch(/NOSUPERUSER/);
    expect(sql).toMatch(/NOCREATEDB/);
    expect(sql).toMatch(/NOCREATEROLE/);
    // The RLS decision is migration 0033 (D-104); this contract is the role and
    // its grants, which later migrations must keep.
    expect(sql).toMatch(
      /GRANT SELECT, INSERT ON TABLE "audit_events" TO "velaris_app"/,
    );
    // Roles are cluster-wide: a second run must not fail on an existing role.
    expect(sql).toMatch(
      /IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'velaris_app'\)/,
    );
  });

  it('grants the role insert and select on the event table only', () => {
    const sql = migrationSql();
    const auditGrants = sql
      .split(';')
      .filter(
        (statement) =>
          /GRANT/i.test(statement) && /ON TABLE "audit_/.test(statement),
      );

    expect(auditGrants.join(';')).toMatch(
      /GRANT SELECT, INSERT ON TABLE "audit_events" TO "velaris_app"/,
    );
    expect(auditGrants.join(';')).toMatch(
      /GRANT SELECT ON TABLE "audit_chains" TO "velaris_app"/,
    );
    expect(auditGrants.join(';')).toMatch(
      /GRANT SELECT ON TABLE "audit_purge_ledger" TO "velaris_app"/,
    );
    for (const statement of auditGrants) {
      expect(statement).toMatch(/"velaris_app"/);
      expect(statement).not.toMatch(
        /\b(UPDATE|DELETE|TRUNCATE|TRIGGER|REFERENCES)\b/,
      );
    }
  });

  it('takes every audit table back from the role before granting the least', () => {
    const sql = migrationSql();

    expect(sql).toMatch(
      /REVOKE ALL PRIVILEGES\s+ON TABLE\s+"audit_events",\s+"audit_chains",\s+"audit_purge_ledger",\s+"audit_legal_holds",\s+"audit_retention_policy"\s+FROM "velaris_app"/,
    );
    // The migration role's own history is not application data.
    expect(sql).toMatch(
      /REVOKE ALL PRIVILEGES ON TABLE "_prisma_migrations" FROM "velaris_app"/,
    );
    expect(sql).toMatch(
      /ALTER DEFAULT PRIVILEGES IN SCHEMA "public"\s+GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "velaris_app"/,
    );
  });

  it('moves the two chain-head writes into security-definer functions', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/FUNCTION "audit_reserve_chain_seq"/);
    expect(sql).toMatch(/FUNCTION "audit_seal_chain_seq"/);
    expect(
      sql.match(/SECURITY DEFINER\s+SET search_path = pg_catalog, public/g)
        ?.length,
    ).toBe(2);
    // A caller must not be able to shadow the head table through search_path.
    expect(sql.match(/SET search_path = pg_catalog, public/g)?.length).toBe(2);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION "audit_reserve_chain_seq"\(VARCHAR\(80\)\) FROM PUBLIC/,
    );
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION "audit_seal_chain_seq"\(VARCHAR\(80\), BIGINT, CHAR\(64\)\) FROM PUBLIC/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION "audit_reserve_chain_seq"\(VARCHAR\(80\)\) TO "velaris_app"/,
    );
    expect(sql).toMatch(
      /GRANT EXECUTE ON FUNCTION "audit_seal_chain_seq"\(VARCHAR\(80\), BIGINT, CHAR\(64\)\) TO "velaris_app"/,
    );
    // The functions are the only way to the head row; the role gets no UPDATE.
    expect(sql).not.toMatch(
      /GRANT[^;]*UPDATE[^;]*ON TABLE "audit_chains"[^;]*"velaris_app"/,
    );
  });

  it('tightens every month partition the horizon job creates', () => {
    const sql = migrationSql();
    const revoked = sql.indexOf(
      'REVOKE ALL PRIVILEGES ON TABLE %I FROM "velaris_app"',
    );
    const granted = sql.indexOf(
      'GRANT SELECT, INSERT ON TABLE %I TO "velaris_app"',
    );
    const returned = sql.lastIndexOf('RETURN v_name;');

    expect(revoked).toBeGreaterThanOrEqual(0);
    expect(granted).toBeGreaterThan(revoked);
    // The default grant must never leave a new month writable by the role.
    expect(granted).toBeLessThan(returned);
  });

  it('sends the API append path through the functions, not through the head table', () => {
    const service = read(SERVICE_PATH);

    expect(service).toMatch(/audit_reserve_chain_seq/);
    expect(service).toMatch(/audit_seal_chain_seq/);
    expect(service).not.toMatch(/INSERT INTO "audit_chains"/);
    expect(service).not.toMatch(/UPDATE "audit_chains"/);
  });

  it('lets the API connect as the role through its own variable', () => {
    const prismaService = read(PRISMA_SERVICE_PATH);

    expect(prismaService).toMatch(/APP_DATABASE_URL/);
  });

  it('ships a rerunnable probe that proves the refusals live', () => {
    const probe = read(PROBE_PATH);
    const packageJson = JSON.parse(read(PACKAGE_PATH)) as {
      scripts: Record<string, string>;
    };

    for (const table of [
      'audit_events',
      'audit_chains',
      'audit_purge_ledger',
    ]) {
      expect(probe).toContain(table);
    }
    expect(probe).toMatch(/APP_DATABASE_URL/);
    expect(probe).toMatch(/42501/);
    expect(probe).toMatch(/CREATE TRIGGER/);
    expect(probe).toMatch(/audit_reserve_chain_seq/);
    expect(probe).toMatch(/rolled back/);
    expect(packageJson.scripts['audit:app-role-probe']).toBe(
      'node --env-file-if-exists=.env scripts/probe-audit-app-role.mjs',
    );
  });
});
