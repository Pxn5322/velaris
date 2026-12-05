#!/usr/bin/env node
/**
 * Least-privilege audit role probe (T6.10; D-60, D-104).
 *
 * D-102 showed the API's credential could not change the audit tables, but only
 * because the triggers refused the write: the credential was the owner and held
 * UPDATE, DELETE and TRIGGER, so it could disable a trigger. Migration 0032
 * adds `velaris_app` and the API connects as it through APP_DATABASE_URL.
 *
 * This probe reads that credential, not DATABASE_URL. It checks the role is not
 * a superuser and owns none of the audit tables, that the granted privileges are
 * only the ones the append path needs, that UPDATE, DELETE, TRUNCATE and
 * CREATE TRIGGER are refused with SQLSTATE 42501 on `audit_events`,
 * `audit_chains` and `audit_purge_ledger`, and that the append path itself still
 * works: the two security-definer head functions, the event insert and the
 * verification walk all succeed inside one transaction that is then rolled back.
 * It also reads `pg_policies`: every table with row security names a policy for
 * the role, and each audit table's policy commands match its grants.
 *
 * The role carries no RLS bypass: migration 0033 writes one policy per table
 * (D-104), so the probe reads the policies and the append path proves they
 * allow the writes the grants permit.
 *
 * Usage:
 *   npm run audit:app-role-probe
 *
 * Required environment: APP_DATABASE_URL. The script prints no secret. It is not
 * a CI check: it needs the development database and a credential for the role.
 *
 * Exit codes: 0 = every expectation held and nothing was kept, 1 = an
 * expectation failed or the database could not be read, 2 = APP_DATABASE_URL is
 * missing.
 */

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  auditEventHash,
  verifyScope,
} from '../apps/api/src/domains/audit/audit-chain.ts';
import { auditChainStore } from '../apps/api/src/domains/audit/audit-chain-store.ts';

const PROBE = 'audit-app-role-probe';
const ROLE = 'velaris_app';
const SCOPE = 'platform';
const ACTION = 'audit.app_role_probe';

/** Carries the positive-control evidence out of the rolled-back transaction. */
class Rollback extends Error {
  constructor(evidence) {
    super('rollback probe');
    this.evidence = evidence;
  }
}

/** The audit tables, the privileges the append path needs, and what it must not have. */
const TABLES = [
  {
    name: 'audit_events',
    triggerFunction: 'audit_events_reject_mutation',
    allowed: { SELECT: true, INSERT: true },
    refused: ['UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER'],
    insertSql:
      'INSERT INTO "audit_chains" ("scope_key", "last_seq") VALUES (\'probe:app-role\', 1)',
  },
  {
    name: 'audit_chains',
    triggerFunction: 'audit_chains_guard',
    allowed: { SELECT: true },
    refused: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER'],
    insertSql:
      'INSERT INTO "audit_chains" ("scope_key", "last_seq") VALUES (\'probe:app-role\', 1)',
  },
  {
    name: 'audit_purge_ledger',
    triggerFunction: 'audit_purge_ledger_guard',
    allowed: { SELECT: true },
    refused: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER'],
    insertSql:
      'INSERT INTO "audit_purge_ledger" ("scope_key", "floor_seq", "dropped_partitions", "policy_period_years") VALUES (\'probe:app-role\', 2, ARRAY[\'audit_events_2099_01\'], 7)',
  },
];

const UPDATE_COLUMN = {
  audit_events: 'action',
  audit_chains: 'last_seq',
  audit_purge_ledger: 'floor_seq',
};

function statementFor(table, privilege) {
  if (privilege === 'UPDATE') {
    const column = UPDATE_COLUMN[table];
    return `UPDATE "${table}" SET "${column}" = "${column}" WHERE false`;
  }
  if (privilege === 'DELETE') {
    return `DELETE FROM "${table}" WHERE false`;
  }
  if (privilege === 'TRUNCATE') {
    return `TRUNCATE TABLE "${table}"`;
  }
  return `CREATE TRIGGER "probe_app_role" BEFORE UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION "${TABLES.find((entry) => entry.name === table).triggerFunction}"()`;
}

async function main() {
  const databaseUrl = process.env.APP_DATABASE_URL;
  if (!databaseUrl) {
    console.error(`${PROBE}: APP_DATABASE_URL is required`);
    process.exitCode = 2;
    return;
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  const failures = [];
  const check = (label, actual, expected) => {
    if (actual !== expected) {
      failures.push(`${label}: expected ${expected}, got ${actual}`);
    }
  };

  try {
    const [role] = await prisma.$queryRawUnsafe(
      `SELECT current_user AS "role",
              r.rolsuper AS "superuser",
              r.rolcreaterole AS "createrole",
              r.rolbypassrls AS "bypassrls"
       FROM pg_roles r
       WHERE r.rolname = current_user`,
    );
    console.log(
      `${PROBE}: connected as ${role.role}, superuser=${role.superuser}, createrole=${role.createrole}, bypassrls=${role.bypassrls}`,
    );
    check('role name', role.role, ROLE);
    check('superuser', role.superuser, false);
    check('createrole', role.createrole, false);
    // Migration 0033 replaced the bypass with explicit row policies (D-104).
    check('bypassrls', role.bypassrls, false);

    const owners = await prisma.$queryRawUnsafe(
      `SELECT tablename, tableowner
       FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename = ANY($1::text[])`,
      TABLES.map((table) => table.name),
    );
    check('audit tables found', owners.length, TABLES.length);
    for (const table of TABLES) {
      const owner = owners.find((row) => row.tablename === table.name);
      check(`${table.name} owner`, owner?.tableowner, 'postgres');
      check(`${table.name} is not owned by the role`, owner?.tableowner === ROLE, false);
    }

    for (const table of TABLES) {
      const granted = {};
      for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER']) {
        const [row] = await prisma.$queryRawUnsafe(
          `SELECT has_table_privilege(current_user, $1, $2) AS "held"`,
          table.name,
          privilege,
        );
        granted[privilege] = row.held;
        check(
          `${table.name} ${privilege} privilege`,
          row.held,
          table.allowed[privilege] === true,
        );
      }
      console.log(
        `${PROBE}: ${table.name} select=${granted.SELECT} insert=${granted.INSERT} update=${granted.UPDATE} delete=${granted.DELETE} truncate=${granted.TRUNCATE} trigger=${granted.TRIGGER}`,
      );
    }

    // Ordinary reads: with the bypass gone, every one of these depends on the
    // permissive policy the migration wrote for the table.
    const ORDINARY = [
      'tenants',
      'users',
      'tickets',
      'conversations',
      'audit_events',
    ];
    const counts = {};
    for (const table of ORDINARY) {
      const [row] = await prisma.$queryRawUnsafe(
        `SELECT count(*)::int AS "rows" FROM "${table}"`,
      );
      counts[table] = row.rows;
      check(`${table} read`, Number.isInteger(row.rows), true);
    }
    console.log(
      `${PROBE}: ordinary reads ${ORDINARY.map((table) => `${table}=${counts[table]}`).join(', ')}`,
    );

    // One policy per table, chosen to match the grants (D-104).
    const AUDIT_POLICY_COMMANDS = {
      audit_events: ['INSERT', 'SELECT'],
      audit_chains: ['SELECT'],
      audit_purge_ledger: ['SELECT'],
      audit_legal_holds: ['SELECT'],
      audit_retention_policy: ['SELECT'],
    };
    const policies = await prisma.$queryRawUnsafe(
      `SELECT tablename, policyname, cmd
       FROM pg_policies
       WHERE schemaname = 'public' AND 'velaris_app' = ANY(roles)`,
    );
    const commands = new Map();
    const names = new Map();
    for (const row of policies) {
      const held = commands.get(row.tablename) ?? [];
      held.push(row.cmd);
      commands.set(row.tablename, held);
      const named = names.get(row.tablename) ?? [];
      named.push(row.policyname);
      names.set(row.tablename, named);
    }
    for (const [table, expected] of Object.entries(AUDIT_POLICY_COMMANDS)) {
      check(
        `${table} policies`,
        (commands.get(table) ?? []).slice().sort().join(','),
        expected.slice().sort().join(','),
      );
      const expectedNames = expected.map((command) =>
        command === 'INSERT' ? 'velaris_app_insert' : 'velaris_app_select',
      );
      check(
        `${table} policy names`,
        (names.get(table) ?? []).slice().sort().join(','),
        expectedNames.sort().join(','),
      );
    }
    const roots = await prisma.$queryRawUnsafe(
      `SELECT c.relname AS "name"
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p')
         AND c.relrowsecurity
         AND NOT c.relispartition
       ORDER BY c.relname`,
    );
    const special = new Set([
      ...Object.keys(AUDIT_POLICY_COMMANDS),
      '_prisma_migrations',
    ]);
    for (const row of roots) {
      if (special.has(row.name)) continue;
      check(
        `${row.name} policy`,
        (commands.get(row.name) ?? []).join(','),
        'ALL',
      );
      check(
        `${row.name} policy name`,
        (names.get(row.name) ?? []).join(','),
        'velaris_app_access',
      );
    }
    check(
      'migration history policy',
      commands.has('_prisma_migrations'),
      false,
    );
    console.log(
      `${PROBE}: policies on ${roots.length} root table(s); audit tables keep ${Object.keys(AUDIT_POLICY_COMMANDS).length} command-specific policies`,
    );

    for (const table of TABLES) {
      for (const privilege of table.refused) {
        const label = `${privilege} ${table.name}`;
        try {
          await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(statementFor(table.name, privilege));
            throw new Rollback({ accepted: true });
          });
        } catch (error) {
          if (error instanceof Rollback) {
            failures.push(`${label}: the database accepted the statement`);
            continue;
          }
          // Prisma wraps the driver error: the SQLSTATE is on the adapter
          // cause, and the raw message is repeated there.
          const cause = error?.meta?.driverAdapterError?.cause;
          const sqlState = cause?.code ?? error?.meta?.code ?? error?.code;
          const message =
            cause?.originalMessage ??
            (error instanceof Error ? error.message : String(error));
          if (sqlState !== '42501' || !/permission denied/.test(message)) {
            failures.push(
              `${label}: expected SQLSTATE 42501 permission denied, got ${sqlState} ${message.split('\n').filter(Boolean)[0] ?? ''}`,
            );
            continue;
          }
          console.log(`${PROBE}: refused ${label} with 42501`);
        }
      }
    }

    // The append path itself, as the same credential: reserve the head, insert
    // the row, seal the hash, then walk the chain the service verifies. The
    // whole thing runs in one transaction and is thrown away below.
    const probeId = randomUUID();
    const createdAt = new Date();
    const metadata = { probe: PROBE };
    let evidence;
    try {
      evidence = await prisma.$transaction(
        async (tx) => {
          const [before] = await tx.$queryRawUnsafe(
            `SELECT "last_seq" AS "seq" FROM "audit_chains" WHERE "scope_key" = $1`,
            SCOPE,
          );
          const [counted] = await tx.$queryRawUnsafe(
            `SELECT count(*)::int AS "rows" FROM "audit_events" WHERE "scope_key" = $1`,
            SCOPE,
          );
          const [reserved] = await tx.$queryRawUnsafe(
            `SELECT "reserved_seq" AS "seq", "reserved_hash" AS "hash"
             FROM "audit_reserve_chain_seq"($1)`,
            SCOPE,
          );
          const chainSeq = BigInt(reserved.seq);
          const prevHash = reserved.hash ?? null;
          const row = {
            id: probeId,
            tenantId: null,
            scopeKey: SCOPE,
            actorId: null,
            actorSnapshot: null,
            snapshotVersion: 1,
            action: ACTION,
            resourceType: 'audit_role',
            resourceId: null,
            metadata,
            requestId: null,
            createdAt,
          };
          const eventHash = auditEventHash(row, chainSeq, prevHash);
          await tx.$executeRawUnsafe(
            `INSERT INTO "audit_events" (
               "id", "tenant_id", "scope_key", "actor_id", "snapshot_version",
               "action", "resource_type", "resource_id", "metadata_json",
               "request_id", "chain_seq", "prev_hash", "event_hash", "created_at"
             ) VALUES (
               $1::uuid, NULL, $2, NULL, 1,
               $3, $4, NULL, $5::jsonb,
               NULL, $6::bigint, $7, $8, $9::timestamptz
             )`,
            probeId,
            SCOPE,
            ACTION,
            'audit_role',
            JSON.stringify(metadata),
            chainSeq,
            prevHash,
            eventHash,
            createdAt,
          );
          const [sealed] = await tx.$queryRawUnsafe(
            `SELECT "audit_seal_chain_seq"($1, $2::bigint, $3) AS "updated"`,
            SCOPE,
            chainSeq,
            eventHash,
          );
          const report = await verifyScope(auditChainStore(tx), SCOPE);
          throw new Rollback({
            beforeSeq: before?.seq ?? null,
            beforeRows: counted?.rows ?? 0,
            chainSeq,
            sealed: Number(sealed?.updated ?? 0),
            report,
          });
        },
        { timeout: 30000, maxWait: 10000 },
      );
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      evidence = error.evidence;
    }

    console.log(
      `${PROBE}: append path reserved sequence ${evidence.chainSeq}, sealed=${evidence.sealed}, walk ok=${evidence.report.ok} problem=${evidence.report.problem}`,
    );
    check('append path seal', evidence.sealed, 1);
    check('append path walk', evidence.report.ok, true);
    check('append path walk sealed rows', evidence.report.sealed > 0, true);

    const [left] = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS "rows" FROM "audit_events" WHERE "id" = $1::uuid`,
      probeId,
    );
    const [head] = await prisma.$queryRawUnsafe(
      `SELECT "last_seq" AS "seq" FROM "audit_chains" WHERE "scope_key" = $1`,
      SCOPE,
    );
    const [after] = await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS "rows" FROM "audit_events" WHERE "scope_key" = $1`,
      SCOPE,
    );
    check('probe row after rollback', left?.rows ?? 0, 0);
    check('platform head after rollback', BigInt(head?.seq ?? 0) >= BigInt(evidence.beforeSeq ?? 0), true);
    check('platform rows after rollback', (after?.rows ?? 0) >= evidence.beforeRows, true);
    if (failures.length === 0) {
      console.log(
        `${PROBE}: rolled back; platform head ${head?.seq}, no probe row left`,
      );
    }

    if (failures.length > 0) {
      for (const failure of failures) {
        console.error(`${PROBE}: FAIL - ${failure}`);
      }
      console.error(
        `${PROBE}: FAIL - ${failures.length} expectation(s) did not hold; nothing was kept`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `${PROBE}: PASS - ${ROLE} is not a superuser, table owner or RLS bypass, ${TABLES.length} audit table(s) grant only insert and select with matching policies, ${TABLES.reduce((total, table) => total + table.refused.length, 0)} write attempt(s) refused with 42501, the append path sealed and walked, nothing committed`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(
    `${PROBE}: FAIL - ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
