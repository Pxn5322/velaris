/**
 * Explicit row policies for the audit application role (T6.10; D-103, D-104).
 *
 * D-103 gave `velaris_app` BYPASSRLS because Supabase enables row security on
 * every public table and this project has no policies. The grants stayed the
 * audit boundary, but the attribute also removed row security from the ordinary
 * tables. Migration 0033 takes the attribute back and writes one policy per
 * table: SELECT and INSERT on `audit_events`, SELECT on the head, the ledger,
 * the holds and the policy, and a permissive policy elsewhere.
 *
 * Supabase creates every new table with row security, so the policy must follow
 * the table. The platform's `rls_auto_enable` trigger now calls the same helper.
 * These tests read the committed migration and the probe, so a policy that
 * does not match the grants, a restored bypass, or a probe that stops checking
 * the policies fails here. No database is needed.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0033_audit_app_role_policies/migration.sql',
    import.meta.url,
  ),
);
const OLDER_MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../../../prisma/migrations/0032_audit_app_role/migration.sql',
    import.meta.url,
  ),
);
const PROBE_PATH = fileURLToPath(
  new URL('../../../../../scripts/probe-audit-app-role.mjs', import.meta.url),
);

function migrationSql(): string {
  expect(existsSync(MIGRATION_PATH)).toBe(true);
  return readFileSync(MIGRATION_PATH, 'utf8');
}

function read(path: string): string {
  expect(existsSync(path)).toBe(true);
  return readFileSync(path, 'utf8');
}

describe('D-104 explicit audit application policies', () => {
  it('takes the bypass back from the role', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/ALTER ROLE "velaris_app" NOBYPASSRLS/);
    // The only BYPASSRLS left is the NO-prefixed removal.
    expect(sql).not.toMatch(/[^O]BYPASSRLS/);
  });

  it('defines one policy helper and keeps it off the public execute list', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/FUNCTION "velaris_app_policy"\(p_table REGCLASS\)/);
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION "velaris_app_policy"\(REGCLASS\) FROM PUBLIC/,
    );
    // Idempotent: a new month or a repeated call must not raise.
    expect(sql).toMatch(/FROM pg_policies/);
    expect(sql).toMatch(/policyname = 'velaris_app_access'/);
  });

  it('writes a policy for every existing table that has row security', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/c\.relrowsecurity/);
    expect(sql).toMatch(/PERFORM "velaris_app_policy"\(v_table\.oid\)/);
    // The migration history is not application data and keeps no policy.
    expect(sql).toMatch(/v_name = '_prisma_migrations'/);
  });

  it('matches each audit table policy to the privileges it was granted', () => {
    const sql = migrationSql();

    // audit_events: append and read.
    expect(sql).toMatch(
      /CREATE POLICY "velaris_app_select" ON %s FOR SELECT TO "velaris_app" USING \(true\)/,
    );
    expect(sql).toMatch(
      /CREATE POLICY "velaris_app_insert" ON %s FOR INSERT TO "velaris_app" WITH CHECK \(true\)/,
    );
    // The head, ledger, holds and policy: read only.
    expect(sql).toMatch(
      /'audit_chains', 'audit_purge_ledger', 'audit_legal_holds',/,
    );
    expect(sql).toMatch(/'audit_retention_policy'/);
    // No permissive ALL policy is written for an audit table.
    expect(sql).not.toMatch(
      /CREATE POLICY "velaris_app_access" ON %s FOR ALL[^']*audit_/,
    );
  });

  it('gives a new table the same policy through the platform trigger', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.rls_auto_enable/);
    expect(sql).toMatch(/PERFORM public\."velaris_app_policy"\(cmd\.objid\)/);
    // The trigger still enables row security before it adds the policy.
    expect(sql.indexOf('enable row level security')).toBeLessThan(
      sql.indexOf('PERFORM public."velaris_app_policy"(cmd.objid)'),
    );
  });

  it('keeps a new audit month aligned when the trigger is unavailable', () => {
    const sql = migrationSql();

    expect(sql).toMatch(/PERFORM "velaris_app_policy"\(v_name::regclass\)/);
    const policy = sql.lastIndexOf(
      'PERFORM "velaris_app_policy"(v_name::regclass)',
    );
    const returned = sql.lastIndexOf('RETURN v_name;');
    expect(policy).toBeGreaterThanOrEqual(0);
    expect(policy).toBeLessThan(returned);
  });

  it('keeps the earlier role and grant contract in place', () => {
    const older = read(OLDER_MIGRATION_PATH);

    expect(older).toMatch(
      /GRANT SELECT, INSERT ON TABLE "audit_events" TO "velaris_app"/,
    );
    expect(older).toMatch(
      /GRANT SELECT ON TABLE "audit_chains" TO "velaris_app"/,
    );
    // 0033 must not widen the grants; the only GRANT is the existing partition
    // grant the month job repeats.
    expect(migrationSql()).not.toMatch(
      /GRANT (UPDATE|DELETE|ALL|TRUNCATE|REFERENCES|TRIGGER)/i,
    );
  });

  it('requires the probe to report no bypass and to read the policies', () => {
    const probe = read(PROBE_PATH);

    expect(probe).toMatch(/check\('bypassrls', role\.bypassrls, false\)/);
    expect(probe).toMatch(/pg_policies/);
    expect(probe).toMatch(/velaris_app_access/);
    expect(probe).toMatch(/velaris_app_select/);
  });
});
