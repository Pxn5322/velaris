#!/usr/bin/env node
/**
 * Audit purge probe (T6.10; D-90, D-95, D-97).
 *
 * `audit_purge_expired_partitions` refuses while the retention period is
 * unapproved, so no approved purge has ever run in this project, and the probe
 * that proved its per-partition counts was thrown away with its transaction.
 * This script keeps that proof and stays safe to rerun: it does everything in
 * one transaction and throws at the end, so the database is unchanged.
 *
 * One transaction does all of it:
 *   1. approves the retention policy for the duration of the transaction only;
 *   2. creates two month partitions that end before the cutoff;
 *   3. seeds two synthetic scopes with sealed chains: one whole inside the newer
 *      partition, one split across both, and both with rows in the current
 *      month that retention keeps;
 *   4. calls `audit_purge_expired_partitions(now())`, which drops both
 *      partitions, counts each partition's sealed rows per scope, writes one
 *      ledger row per scope and moves the floor;
 *   5. reads the ledger row, the head and the walk of each scope back through
 *      the same store the scheduled job uses;
 *   6. throws, so the transaction rolls back.
 *
 * The scope in two partitions is the part a single-partition probe cannot see.
 * The function visits both partitions for that scope, and the highest floor wins
 * (GREATEST) while the second partition name, its count and its rows are
 * appended to the first. The head floor must therefore be the highest sequence
 * of the two partitions plus one, and the recorded counts must add up to it.
 *
 * Usage:
 *   npm run audit:purge-probe
 *
 * Required environment: DATABASE_URL. The script prints no secret and keeps no
 * row. It is not a CI check, and it is not a substitute for an approved purge:
 * the retention period stays unapproved because the transaction rolls back.
 *
 * Exit codes: 0 = every expectation held and nothing was kept, 1 = an
 * expectation failed or the database could not be read, 2 = DATABASE_URL is
 * missing.
 */

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  auditEventHash,
  verifyScope,
} from '../apps/api/src/domains/audit/audit-chain.ts';
import { auditChainStore } from '../apps/api/src/domains/audit/audit-chain-store.ts';

const PROBE = 'audit-purge-probe';

/** Carries the evidence out of the transaction, which then rolls back. */
class Rollback extends Error {
  constructor(evidence) {
    super('rollback probe');
    this.evidence = evidence;
  }
}

function monthStart(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function addMonths(date, months) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
}

function partitionName(date) {
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `audit_events_${date.getUTCFullYear()}_${month}`;
}

function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * The scopes the probe seeds. `rows` names the month each sequence was written
 * in, so `old1` and `old2` are the partitions the purge drops.
 */
const SCOPES = [
  {
    label: 'single partition',
    tenantId: '00000000-0000-4000-8000-000000000e21',
    rows: [
      { seq: 1n, month: 'old1' },
      { seq: 2n, month: 'old1' },
      { seq: 3n, month: 'old1' },
      { seq: 4n, month: 'kept' },
      { seq: 5n, month: 'kept' },
      { seq: 6n, month: 'kept' },
    ],
    expected: { priorFloorSeq: 1n, floor: 4n, sealed: 3n, dropped: { old1: 3n } },
  },
  {
    label: 'two partitions',
    tenantId: '00000000-0000-4000-8000-000000000e22',
    rows: [
      { seq: 1n, month: 'old2' },
      { seq: 2n, month: 'old2' },
      { seq: 3n, month: 'old1' },
      { seq: 4n, month: 'old1' },
      { seq: 5n, month: 'old1' },
      { seq: 6n, month: 'kept' },
      { seq: 7n, month: 'kept' },
      { seq: 8n, month: 'kept' },
    ],
    expected: {
      priorFloorSeq: 1n,
      floor: 6n,
      sealed: 5n,
      dropped: { old2: 2n, old1: 3n },
    },
  },
];

const text = (value) =>
  JSON.stringify(value, (_key, member) =>
    typeof member === 'bigint' ? `${member}n` : member,
  );

async function seedScope(tx, scope, months) {
  const scopeKey = `tenant:${scope.tenantId}`;
  const organizationId = (
    await tx.$queryRawUnsafe(
      'SELECT id::text AS id FROM "enterprise_organizations" LIMIT 1',
    )
  )[0].id;
  await tx.tenant.create({
    data: {
      id: scope.tenantId,
      enterpriseOrganizationId: organizationId,
      name: `Purge probe ${scope.tenantId.slice(-3)}`,
      slug: `audit-purge-probe-${scope.tenantId.slice(-3)}`,
    },
  });

  let prevHash = null;
  let last = null;
  for (const { seq, month } of scope.rows) {
    const createdAt = new Date(months[month].getTime() + 10 * 60 * 60 * 1000);
    const row = {
      id: `00000000-0000-4000-8000-00000${String(seq).padStart(4, '0')}${scope.tenantId.slice(-3)}`,
      tenantId: scope.tenantId,
      scopeKey,
      actorId: null,
      actorSnapshot: null,
      snapshotVersion: 1,
      action: 'retention.probe',
      resourceType: 'retention_probe',
      resourceId: null,
      metadata: { seq: Number(seq) },
      requestId: null,
      createdAt,
    };
    const eventHash = auditEventHash(row, seq, prevHash);
    // `tenantId` is left out of the write: the relation is required on create,
    // and the hash ignores the live tenant id anyway (D-88).
    await tx.auditEvent.create({
      data: {
        id: row.id,
        tenant: { connect: { id: scope.tenantId } },
        scopeKey,
        actorId: null,
        actorSnapshot: null,
        snapshotVersion: 1,
        action: row.action,
        resourceType: row.resourceType,
        resourceId: null,
        metadataJson: row.metadata,
        requestId: null,
        createdAt,
        chainSeq: seq,
        prevHash,
        eventHash,
      },
    });
    prevHash = eventHash;
    last = { seq, eventHash };
  }

  await tx.auditChain.create({
    data: {
      scopeKey,
      lastSeq: last.seq,
      lastHash: last.eventHash,
      floorSeq: 1n,
    },
  });
  return { scopeKey, lastHash: last.eventHash, lastSeq: last.seq };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error(`${PROBE}: DATABASE_URL is required`);
    process.exitCode = 2;
    return;
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  const failures = [];
  const check = (label, actual, expected) => {
    // A bigint only equals a bigint: the ledger counts and the head floor are
    // bigints, so a number that prints the same is a defect, not a match.
    const same =
      typeof actual === 'bigint' || typeof expected === 'bigint'
        ? actual === expected
        : text(actual) === text(expected);
    if (!same) {
      failures.push(`${label}: expected ${text(expected)}, got ${text(actual)}`);
    }
  };

  try {
    const policy = await prisma.auditRetentionPolicy.findUnique({
      where: { id: 'platform' },
    });
    if (!policy) {
      console.error(`${PROBE}: FAIL - the retention policy row is missing`);
      process.exitCode = 1;
      return;
    }
    const holds = await prisma.auditLegalHold.count({
      where: { releasedAt: null },
    });
    if (holds > 0) {
      console.error(
        `${PROBE}: FAIL - ${holds} active legal hold(s) would block the purge`,
      );
      process.exitCode = 1;
      return;
    }

    const now = new Date();
    const cutoff = new Date(now.getTime());
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - policy.periodYears);
    const months = {
      old2: addMonths(monthStart(cutoff), -2),
      old1: addMonths(monthStart(cutoff), -1),
      kept: monthStart(now),
    };
    // Oldest first: this order creates the partitions and names them.
    const droppedMonths = [months.old2, months.old1];
    const dropped = droppedMonths.map(partitionName);
    const ledgerBefore = await prisma.auditPurgeLedger.count();

    console.log(
      `${PROBE}: policy ${policy.periodYears} year(s), cutoff ${isoDay(cutoff)}`,
    );

    let evidence;
    try {
      evidence = await prisma.$transaction(
        async (tx) => {
          // Approved for this transaction only: the rollback below removes it.
          await tx.$executeRawUnsafe(
            `UPDATE "audit_retention_policy"
             SET "approved_by" = '${PROBE}', "approved_at" = now()
             WHERE "id" = 'platform'`,
          );
          for (const month of droppedMonths) {
            const end = addMonths(month, 1);
            await tx.$executeRawUnsafe(
              `CREATE TABLE "${partitionName(month)}"
               PARTITION OF "audit_events"
               FOR VALUES FROM ('${isoDay(month)}') TO ('${isoDay(end)}')`,
            );
          }
          console.log(`${PROBE}: created ${dropped.join(', ')}`);

          const seeded = [];
          for (const scope of SCOPES) {
            seeded.push({ scope, ...(await seedScope(tx, scope, months)) });
          }

          const returned = await tx.$queryRawUnsafe(
            `SELECT "dropped_partition"::text AS name
             FROM "audit_purge_expired_partitions"(now())`,
          );

          const store = auditChainStore(tx);
          const scopes = [];
          for (const { scope, scopeKey, lastHash, lastSeq } of seeded) {
            const record = await store.purgeRecord(
              scopeKey,
              scope.expected.floor,
            );
            const head = await store.chainHead(scopeKey);
            const report = await verifyScope(store, scopeKey);
            scopes.push({
              label: scope.label,
              scopeKey,
              lastHash,
              lastSeq,
              record,
              head,
              report,
            });
          }
          throw new Rollback({
            returned: returned.map((row) => row.name),
            scopes,
          });
        },
        { timeout: 60000, maxWait: 10000 },
      );
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      evidence = error.evidence;
    }

    // The rollback is the safety property: nothing the probe wrote may remain.
    for (const name of dropped) {
      const present = await prisma.$queryRawUnsafe(
        `SELECT to_regclass('${name}')::text AS name`,
      );
      check(`partition ${name} after rollback`, present[0].name, null);
    }
    const afterPolicy = await prisma.auditRetentionPolicy.findUnique({
      where: { id: 'platform' },
    });
    check('policy approval after rollback', afterPolicy?.approvedAt, null);
    check(
      'ledger rows after rollback',
      await prisma.auditPurgeLedger.count(),
      ledgerBefore,
    );

    const nameOf = { old2: dropped[0], old1: dropped[1] };
    check(
      'dropped partitions returned by the purge',
      evidence.returned.slice().sort(),
      dropped.slice().sort(),
    );

    for (const entry of evidence.scopes) {
      const scope = SCOPES.find((entryScope) => entryScope.label === entry.label);
      const expected = scope.expected;
      // The walk counts the rows it walks above the floor, so its total is the
      // retained rows, not the dropped ones the ledger row counts.
      const retained = scope.rows.filter((row) => row.month === 'kept').length;
      const label = `${PROBE}: ${entry.label}`;
      check(`${entry.label} ledger row exists`, entry.record !== null, true);
      if (entry.record === null) continue;

      const counted = Object.fromEntries(
        entry.record.droppedPartitions.map((name, index) => [
          name,
          entry.record.droppedSealedRows?.[index] ?? null,
        ]),
      );
      const expectedCounts = Object.fromEntries(
        Object.entries(expected.dropped).map(([month, rows]) => [
          nameOf[month],
          rows,
        ]),
      );

      console.log(
        `${label}: prior=${entry.record.priorFloorSeq} floor=${entry.head?.floorSeq} sealed=${entry.record.sealedRows} dropped=${entry.record.droppedPartitions
          .map((name, index) => `${name}:${entry.record.droppedSealedRows?.[index]}`)
          .join(', ')}`,
      );
      console.log(
        `${label} head: lastSeq=${entry.head?.lastSeq} floor=${entry.head?.floorSeq}`,
      );
      console.log(
        `${label} walk: ok=${entry.report.ok} problem=${entry.report.problem} floor=${entry.report.floor} sealed=${entry.report.sealed}`,
      );

      check(`${entry.label} prior floor`, entry.record.priorFloorSeq, expected.priorFloorSeq);
      check(`${entry.label} floor`, entry.head?.floorSeq, expected.floor);
      check(`${entry.label} sealed rows`, entry.record.sealedRows, expected.sealed);
      check(`${entry.label} per-partition counts`, counted, expectedCounts);
      // GREATEST kept the highest floor of the two partitions, and the head kept
      // its last sequence and hash: retention removes old rows, not new ones.
      check(`${entry.label} last sequence`, entry.head?.lastSeq, entry.lastSeq);
      check(`${entry.label} last hash`, entry.head?.lastHash, entry.lastHash);
      check(`${entry.label} walk ok`, entry.report.ok, true);
      check(`${entry.label} walk floor`, entry.report.floor, expected.floor);
      check(`${entry.label} walk sealed`, entry.report.sealed, retained);
    }

    for (const scope of SCOPES) {
      const scopeKey = `tenant:${scope.tenantId}`;
      check(
        `${scope.label} rows after rollback`,
        await prisma.auditEvent.count({ where: { scopeKey } }),
        0,
      );
      check(
        `${scope.label} head after rollback`,
        await prisma.auditChain.count({ where: { scopeKey } }),
        0,
      );
      check(
        `${scope.label} tenant after rollback`,
        await prisma.tenant.count({ where: { id: scope.tenantId } }),
        0,
      );
    }

    if (failures.length > 0) {
      for (const failure of failures) {
        console.error(`${PROBE}: FAIL - ${failure}`);
      }
      console.error(
        `${PROBE}: FAIL - ${failures.length} expectation(s) did not hold; the transaction rolled back`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `${PROBE}: rolled back; ledger rows ${ledgerBefore}, no probe row, head or tenant left`,
    );
    console.log(
      `${PROBE}: PASS - ${SCOPES.length} scope(s) verified on a real drop, ${SCOPES.length} ledger row(s) checked, nothing committed`,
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
