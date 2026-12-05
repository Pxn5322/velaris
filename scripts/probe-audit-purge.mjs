#!/usr/bin/env node
/**
 * Audit purge probe (T6.10; D-90, D-95, D-97, D-98, D-99, D-100).
 *
 * `audit_purge_expired_partitions` refuses while the retention period is
 * unapproved, so no approved purge has ever run in this project, and the probe
 * that proved its per-partition counts was thrown away with its transaction.
 * This script keeps that proof and stays safe to rerun: it does everything in
 * one transaction and throws at the end, so the database is unchanged.
 *
 * One transaction does all of it:
 *   1. approves the retention policy for the duration of the transaction only;
 *   2. creates three month partitions: two that end before the cutoff, and one
 *      that starts at the cutoff month and ends after it;
 *   3. seeds two synthetic scopes with sealed chains: one whole inside the newer
 *      partition, one split across both, and both with rows in the current
 *      month that retention keeps;
 *   4. counts the sealed rows of each partition it is about to lose, per scope,
 *      by reading that partition's rows;
 *   5. calls `audit_purge_expired_partitions(now())`, which drops the two older
 *      partitions, counts each partition's sealed rows per scope, writes one
 *      ledger row per scope and moves the floor;
 *   6. reads the ledger row, the head and the walk of each scope back through
 *      the same store the scheduled job uses, and compares the counts the record
 *      names with the counts step 4 measured;
 *   7. counts the partition that starts at the cutoff month, then calls
 *      `audit_purge_expired_partitions` again with a clock months ahead, so that
 *      partition ends before the new cutoff, and the scope that still holds rows
 *      there is purged a second time;
 *   8. reads that second ledger row, the head and the walk again, compares its
 *      counts with the measured ones, and reads the first ledger row of the same
 *      scope to prove the second record was appended beside the first;
 *   9. rotates the counts of a real record over the rows it measured and
 *      confirms the comparison reports every partition that disagrees;
 *  10. checks that nothing it wrote survived, prints that result, then throws,
 *      so the transaction rolls back.
 *
 * The rollback line comes before the failure lines on purpose. A failing run
 * used to print only its failures, so the reader had to trust the sentence that
 * said the transaction rolled back. The script now reads the database back and
 * prints the rollback result before it prints any failure, so a failed run shows
 * that it kept nothing as well as what it could not prove.
 *
 * The scope in two partitions is the part a single-partition probe cannot see.
 * The function visits both partitions for that scope, and the highest floor wins
 * (GREATEST) while the second partition name, its count and its rows are
 * appended to the first. The head floor must therefore be the highest sequence
 * of the two partitions plus one, and the recorded counts must add up to it.
 *
 * The scope purged twice is the part one purge cannot see. The second call reads
 * a floor the first one already moved, so its ledger row starts from that floor
 * and not from 1, and the walk after it starts from the new floor while the rows
 * the first purge kept stay in place.
 *
 * The measured counts are the part neither purge can check by itself. A ledger
 * row whose counts add up to the floor movement can still name the wrong
 * partitions or split the rows wrongly between them, because the movement alone
 * does not say which partition held what. The probe counts each partition before
 * the drop and fails a record whose per-partition counts, or whose total, do not
 * match those rows.
 *
 * The negative control is the part the measured counts cannot check by itself.
 * A comparison that never reports anything would pass every run above. Step 9
 * takes the record of the two-partition scope, swaps its two counts so the total
 * still matches, and requires the same comparison to report both partitions. The
 * probe prints what the control reported and fails when it reports nothing.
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
import {
  partitionCountProblems,
  probeValueText,
  sameValue,
} from '../apps/api/src/common/audit-probe-check.ts';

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

/** The sum of the sealed rows a set of partitions holds. */
function sumRows(counts) {
  return Object.values(counts).reduce((total, rows) => total + rows, 0n);
}

/**
 * The scopes the probe seeds. `rows` names the month each sequence was written
 * in, so `old1` and `old2` are the partitions the first purge drops and `mid`
 * is the partition the second purge drops. `first` and `second` are the
 * expectations of the two purges; a scope without `second` is dropped once.
 */
const SCOPES = [
  {
    label: 'purged twice',
    tenantId: '00000000-0000-4000-8000-000000000e21',
    rows: [
      { seq: 1n, month: 'old1' },
      { seq: 2n, month: 'old1' },
      { seq: 3n, month: 'old1' },
      { seq: 4n, month: 'mid' },
      { seq: 5n, month: 'mid' },
      { seq: 6n, month: 'kept' },
      { seq: 7n, month: 'kept' },
      { seq: 8n, month: 'kept' },
    ],
    first: { priorFloorSeq: 1n, floor: 4n, sealed: 3n, dropped: { old1: 3n } },
    second: { priorFloorSeq: 4n, floor: 6n, sealed: 2n, dropped: { mid: 2n } },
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
    first: {
      priorFloorSeq: 1n,
      floor: 6n,
      sealed: 5n,
      dropped: { old2: 2n, old1: 3n },
    },
  },
];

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

/**
 * Counts the sealed rows one partition holds, per scope. This reads the rows in
 * the partition, so the numbers it returns do not come from the probe's own seed
 * list or from the floor a purge moves (D-99).
 */
async function countSealed(tx, partition) {
  const rows = await tx.$queryRawUnsafe(
    `SELECT "scope_key" AS "scopeKey", count(*)::bigint AS "sealed"
     FROM "${partition}"
     WHERE "chain_seq" IS NOT NULL
     GROUP BY "scope_key"`,
  );
  return Object.fromEntries(rows.map((row) => [row.scopeKey, row.sealed]));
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
    if (!sameValue(actual, expected)) {
      failures.push(
        `${label}: expected ${probeValueText(expected)}, got ${probeValueText(actual)}`,
      );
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
      mid: monthStart(cutoff),
      kept: monthStart(now),
    };
    // Oldest first: this order creates the partitions and names them. The
    // partition that starts at the cutoff month is created too, but its end is
    // after the cutoff, so only the second purge drops it.
    const partitions = [months.old2, months.old1, months.mid];
    const names = partitions.map(partitionName);
    const nameOf = { old2: names[0], old1: names[1], mid: names[2] };
    const firstDropped = [nameOf.old2, nameOf.old1];
    // The second purge reads a clock three months ahead: its cutoff is past the
    // end of the cutoff month, and still years below the current month's
    // partition, so no row that retention keeps leaves.
    const laterNow = addMonths(monthStart(now), 3);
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
          for (const month of partitions) {
            const end = addMonths(month, 1);
            await tx.$executeRawUnsafe(
              `CREATE TABLE "${partitionName(month)}"
               PARTITION OF "audit_events"
               FOR VALUES FROM ('${isoDay(month)}') TO ('${isoDay(end)}')`,
            );
          }
          console.log(`${PROBE}: created ${names.join(', ')}`);

          const seeded = [];
          for (const scope of SCOPES) {
            seeded.push({ scope, ...(await seedScope(tx, scope, months)) });
          }

          const store = auditChainStore(tx);
          // The ledger row for the floor the head carries, the head and the
          // walk: the same three reads the scheduled job makes.
          const read = async (entry, floor) => ({
            scope: entry.scope,
            scopeKey: entry.scopeKey,
            lastHash: entry.lastHash,
            lastSeq: entry.lastSeq,
            record: await store.purgeRecord(entry.scopeKey, floor),
            head: await store.chainHead(entry.scopeKey),
            report: await verifyScope(store, entry.scopeKey),
          });

          // Measured before the drop: the record the purge writes must name
          // these numbers, per partition and in total.
          const measuredFirst = {};
          for (const name of firstDropped) {
            measuredFirst[name] = await countSealed(tx, name);
          }

          const firstReturned = await tx.$queryRawUnsafe(
            `SELECT "dropped_partition"::text AS name
             FROM "audit_purge_expired_partitions"(now())`,
          );
          const first = [];
          for (const entry of seeded) {
            first.push(await read(entry, entry.scope.first.floor));
          }

          const measuredSecond = {
            [nameOf.mid]: await countSealed(tx, nameOf.mid),
          };
          const secondReturned = await tx.$queryRawUnsafe(
            `SELECT "dropped_partition"::text AS name
             FROM "audit_purge_expired_partitions"($1::timestamptz)`,
            laterNow.toISOString(),
          );
          const twice = seeded.find((entry) => entry.scope.second);
          const second = await read(twice, twice.scope.second.floor);
          // The ledger is append-only, so the row of the first purge is still
          // there beside the row the second purge wrote.
          const prior = await store.purgeRecord(
            twice.scopeKey,
            twice.scope.first.floor,
          );

          // Negative control (D-100): rotate the counts of a real record over
          // the rows it measured. The total still matches, so only the
          // per-partition comparison can report this, and it must.
          const control = first.find(
            (entry) => entry.scope.label === 'two partitions',
          );
          if (control.record === null) {
            throw new Error('the negative control has no ledger row to rotate');
          }
          const controlNames = control.record.droppedPartitions;
          const controlMeasured = Object.fromEntries(
            controlNames.map((name) => [
              name,
              measuredFirst[name]?.[control.scopeKey] ?? 0n,
            ]),
          );
          const controlRecorded = Object.fromEntries(
            controlNames.map((name, index) => [
              name,
              controlMeasured[controlNames[(index + 1) % controlNames.length]],
            ]),
          );
          const controlProblems = partitionCountProblems(
            controlRecorded,
            controlMeasured,
          );
          const controlEvidence = {
            problems: controlProblems,
            partitions: controlNames.length,
            totalMatched:
              sumRows(controlRecorded) === sumRows(controlMeasured),
          };
          const ledgerRows = await tx.auditPurgeLedger.count();

          throw new Rollback({
            firstReturned: firstReturned.map((row) => row.name),
            secondReturned: secondReturned.map((row) => row.name),
            measuredFirst,
            measuredSecond,
            first,
            second,
            prior,
            control: controlEvidence,
            ledgerRows,
          });
        },
        { timeout: 60000, maxWait: 10000 },
      );
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      evidence = error.evidence;
    }

    // The rollback is the safety property: nothing the probe wrote may remain.
    for (const name of names) {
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
    // Every rollback check above runs before any failure line below, so a
    // failing run shows that it kept nothing, not only what it could not prove.
    if (failures.length === 0) {
      console.log(
        `${PROBE}: rolled back; ledger rows ${ledgerBefore}, no probe row, head or tenant left`,
      );
    }

    // Every purge appends one row per scope whose floor it moves: the first
    // purge for both scopes, the second one for the twice-purged scope only.
    check(
      'partitions dropped by the first purge',
      evidence.firstReturned.slice().sort(),
      firstDropped.slice().sort(),
    );
    check('partitions dropped by the second purge', evidence.secondReturned, [
      nameOf.mid,
    ]);
    check(
      'ledger rows written in the transaction',
      evidence.ledgerRows,
      ledgerBefore + SCOPES.length + 1,
    );

    /**
     * Checks one purge's record, head and walk for one scope. The walk counts
     * the rows it walks above the floor, so its total is the rows that purge
     * kept, not the dropped rows the ledger row counts. `measured` holds the
     * sealed rows each partition held for each scope before that purge ran.
     */
    const checkScope = (round, entry, expected, measured) => {
      const { scope } = entry;
      const label = `${PROBE}: ${scope.label} (${round})`;
      const retained = scope.rows.filter(
        (row) => row.seq >= expected.floor,
      ).length;
      check(`${scope.label} ${round} ledger row exists`, entry.record !== null, true);
      if (entry.record === null) return;

      const recordedCounts = Object.fromEntries(
        entry.record.droppedPartitions.map((name, index) => [
          name,
          entry.record.droppedSealedRows?.[index] ?? null,
        ]),
      );
      const measuredCounts = Object.fromEntries(
        entry.record.droppedPartitions.map((name) => [
          name,
          measured[name]?.[entry.scopeKey] ?? 0n,
        ]),
      );
      const measuredTotal = sumRows(measuredCounts);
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
        `${label} measured before the purge: ${Object.entries(measuredCounts)
          .map(([name, rows]) => `${name}:${rows}`)
          .join(', ')}`,
      );
      console.log(
        `${label} head: lastSeq=${entry.head?.lastSeq} floor=${entry.head?.floorSeq}`,
      );
      console.log(
        `${label} walk: ok=${entry.report.ok} problem=${entry.report.problem} floor=${entry.report.floor} sealed=${entry.report.sealed}`,
      );

      check(`${scope.label} ${round} prior floor`, entry.record.priorFloorSeq, expected.priorFloorSeq);
      check(`${scope.label} ${round} floor`, entry.head?.floorSeq, expected.floor);
      check(`${scope.label} ${round} sealed rows`, entry.record.sealedRows, expected.sealed);
      check(`${scope.label} ${round} partitions`, entry.record.droppedPartitions, Object.keys(expected.dropped).map((month) => nameOf[month]));
      check(`${scope.label} ${round} per-partition counts`, recordedCounts, expectedCounts);
      // The recorded counts must be the rows each partition held, not only
      // numbers that add up to the movement: a record that names the wrong
      // partition or splits the rows wrongly still passes the floor check.
      check(`${scope.label} ${round} measured counts match the expectation`, measuredCounts, expectedCounts);
      for (const problem of partitionCountProblems(
        recordedCounts,
        measuredCounts,
      )) {
        failures.push(
          `${scope.label} ${round} recorded counts match the measured rows: ${problem}`,
        );
      }
      check(`${scope.label} ${round} recorded total matches the measured rows`, entry.record.sealedRows, measuredTotal);
      // GREATEST kept the highest floor of the dropped partitions, and the head
      // kept its last sequence and hash: retention removes old rows, not new ones.
      check(`${scope.label} ${round} last sequence`, entry.head?.lastSeq, entry.lastSeq);
      check(`${scope.label} ${round} last hash`, entry.head?.lastHash, entry.lastHash);
      check(`${scope.label} ${round} walk ok`, entry.report.ok, true);
      check(`${scope.label} ${round} walk floor`, entry.report.floor, expected.floor);
      check(`${scope.label} ${round} walk sealed`, entry.report.sealed, retained);
    };

    for (const entry of evidence.first) {
      checkScope('first purge', entry, entry.scope.first, evidence.measuredFirst);
    }
    checkScope(
      'second purge',
      evidence.second,
      evidence.second.scope.second,
      evidence.measuredSecond,
    );

    // The second ledger row is appended, not written over the first: the record
    // of the first purge still names its own floor, rows and partition.
    const twice = SCOPES.find((scope) => scope.second);
    check('first record of the twice-purged scope still exists', evidence.prior !== null, true);
    if (evidence.prior !== null) {
      check('first record prior floor', evidence.prior.priorFloorSeq, twice.first.priorFloorSeq);
      check('first record sealed rows', evidence.prior.sealedRows, twice.first.sealed);
      check('first record partitions', evidence.prior.droppedPartitions, [nameOf.old1]);
    }

    // The negative control must fail the way the live checks would: the rotated
    // record keeps its total, so the movement check cannot see it, and every
    // partition whose count changed has to be named.
    check(
      'negative control keeps the recorded total',
      evidence.control.totalMatched,
      true,
    );
    check(
      'negative control reports every disagreeing partition',
      evidence.control.problems.length,
      evidence.control.partitions,
    );
    for (const problem of evidence.control.problems) {
      console.log(`${PROBE}: negative control reported ${problem}`);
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
    const twiceCount = SCOPES.filter((scope) => scope.second).length;
    console.log(
      `${PROBE}: negative control reported ${evidence.control.problems.length} disagreeing partition(s) on a record whose total still matched`,
    );
    console.log(
      `${PROBE}: PASS - ${SCOPES.length} scope(s) verified on a real drop, ${twiceCount} purged twice over an advanced floor, ${SCOPES.length + twiceCount} ledger row(s) checked against the measured rows, 1 negative control reported, nothing committed`,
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
