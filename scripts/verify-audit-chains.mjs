#!/usr/bin/env node
/**
 * Audit chain verification job (T6.10; D-60, D-89).
 *
 * D-60 verifies the audit hash chain on a schedule, or by a documented manual
 * or CI job until a scheduler exists. This is that job: it checks every scope
 * (each tenant chain plus the platform chain), reports the unsealed rows that
 * predate migration 0025, compares each head with an external anchor, and exits
 * non-zero when any chain fails so a run cannot read as a pass.
 *
 * The anchor also carries each scope's retention floor (D-90). Retention drops a
 * whole month partition, so a legitimate purge leaves the oldest rows out of the
 * database and the retained history starts above sequence 1. The floor records
 * that boundary, the walk starts there, and the anchor keeps the strongest floor
 * it ever verified, so a chain that starts higher without a recorded purge still
 * fails. A floor above 1 must also have its purge ledger row: the head guard
 * checks that only when a floor moves, so the run reads the record again and
 * fails the scope with `problem=floor_ledger` when it is absent. The record
 * must match the database too: a partition it calls dropped that the catalog
 * still holds fails the scope with `problem=floor_partition`.
 *
 * The anchor is a JSON file outside the database (`AUDIT_ANCHOR_FILE`, default
 * `.audit/audit-chain-anchor.json`). The hash chain and its head row live in the
 * same database, so a dropped partition next to a rewound head verifies clean;
 * the file records the strongest head ever verified, the run fails when a scope
 * falls below it, and the file is only advanced after a fully clean run. Keep it
 * where the database role cannot write: the nightly workflow stores it as a
 * GitHub artifact, not in the repository.
 *
 * Usage:
 *   npm run audit:verify
 *   AUDIT_ANCHOR_FILE=/secure/path/anchor.json DATABASE_URL=... node scripts/verify-audit-chains.mjs
 *
 * Required environment: DATABASE_URL. The job only reads the database; it
 * prints no secret and changes no row.
 *
 * Exit codes: 0 = every chain verified, 1 = at least one chain failed, the
 * anchor could not be read or written, or the database could not be read (fails
 * closed), 2 = DATABASE_URL is missing.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  DEFAULT_CHAIN_BATCH,
  verifyAllScopes,
} from '../apps/api/src/domains/audit/audit-chain.ts';
import { auditChainStore } from '../apps/api/src/domains/audit/audit-chain-store.ts';
import {
  advanceAnchor,
  parseAuditAnchor,
  serializeAuditAnchor,
} from '../apps/api/src/domains/audit/audit-anchor.ts';

const DEFAULT_ANCHOR_FILE = '.audit/audit-chain-anchor.json';

async function readAnchor(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  return parseAuditAnchor(text);
}

/** Writes through a temporary file, so a crash cannot leave half an anchor. */
async function writeAnchor(path, anchor) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, serializeAuditAnchor(anchor), 'utf8');
  await rename(temporary, path);
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('audit-verify: DATABASE_URL is required');
    process.exitCode = 2;
    return;
  }
  const anchorPath = process.env.AUDIT_ANCHOR_FILE ?? DEFAULT_ANCHOR_FILE;
  const anchor = await readAnchor(anchorPath);

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  try {
    const reports = await verifyAllScopes(
      auditChainStore(prisma),
      DEFAULT_CHAIN_BATCH,
      anchor?.scopes ?? {},
    );
    const sealed = reports.reduce((total, report) => total + report.sealed, 0);
    const unsealed = reports.reduce(
      (total, report) => total + report.unsealed,
      0,
    );
    const afterSeal = reports.reduce(
      (total, report) => total + report.unsealedAfterSeal,
      0,
    );

    console.log(
      `audit-verify: ${reports.length} scope(s), anchor ${anchorPath}`,
    );
    for (const report of reports) {
      const state = report.ok ? 'ok  ' : 'FAIL';
      const head = report.head ? report.head.lastSeq.toString() : '-';
      const detail = report.ok
        ? ''
        : `  problem=${report.problem}  firstMismatchSeq=${
            report.firstMismatchSeq ?? '-'
          }`;
      const gap =
        report.unsealedAfterSeal > 0
          ? `  afterSeal=${report.unsealedAfterSeal}`
          : '';
      console.log(
        `  ${state}  ${report.scopeKey}  floor=${report.floor}  sealed=${report.sealed}  head=${head}  unsealed=${report.unsealed}${gap}${detail}`,
      );
    }

    const failed = reports.filter((report) => !report.ok);
    if (failed.length > 0) {
      console.error(
        `audit-verify: FAIL - ${failed.length} of ${reports.length} scope(s) did not verify`,
      );
      if (afterSeal > 0) {
        console.error(
          `audit-verify: FAIL - ${afterSeal} unsealed row(s) written after their chain was sealed`,
        );
      }
      const moved = failed.filter((report) => report.problem === 'anchor');
      if (moved.length > 0) {
        console.error(
          `audit-verify: FAIL - ${moved.length} scope(s) sit below their external anchor at ${anchorPath}`,
        );
      }
      const unbacked = failed.filter(
        (report) => report.problem === 'floor_ledger',
      );
      if (unbacked.length > 0) {
        console.error(
          `audit-verify: FAIL - ${unbacked.length} scope(s) have a retention floor with no purge ledger record; only audit_purge_expired_partitions may raise a floor`,
        );
      }
      const stale = failed.filter(
        (report) => report.problem === 'floor_partition',
      );
      if (stale.length > 0) {
        console.error(
          `audit-verify: FAIL - ${stale.length} scope(s) have a purge ledger row that names a partition the database still holds`,
        );
      }
      const unrecorded = failed.filter((report) => report.problem === 'floor');
      if (unrecorded.length > 0) {
        console.error(
          `audit-verify: FAIL - ${unrecorded.length} scope(s) do not match their recorded retention floor; only an approved partition drop may remove old rows, and a retained row below the floor means the purge record is false`,
        );
      }
      console.error('audit-verify: the anchor was not advanced');
      process.exitCode = 1;
      return;
    }

    const next = advanceAnchor(anchor, reports, new Date());
    await writeAnchor(anchorPath, next);
    console.log(
      `audit-verify: PASS - ${reports.length} scope(s), ${sealed} sealed row(s), ${unsealed} unsealed legacy row(s)`,
    );
    console.log(
      `audit-verify: anchor records ${Object.keys(next.scopes).length} scope(s) in ${anchorPath}`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(
    `audit-verify: FAIL - ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
});
