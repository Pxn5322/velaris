/**
 * The runnable audit purge probe (T6.10; D-90, D-95, D-97, D-98).
 *
 * The purge function's per-partition counts were first proven by a throwaway
 * script. A throwaway proof cannot be rerun, so the probe is a committed script:
 * it approves the retention policy only inside one transaction, creates the old
 * month partitions, calls `audit_purge_expired_partitions`, checks the ledger
 * row it writes and the walk that reads it, and rolls everything back.
 *
 * These tests read the committed script, so a probe that commits its rows,
 * skips the purge function, drops the two-partition case or purges only once
 * fails here.
 */

import { readFileSync } from 'node:fs';
import { partitionCountProblems, sameValue } from './audit-probe-check.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT_PATH = fileURLToPath(
  new URL('../../../../scripts/probe-audit-purge.mjs', import.meta.url),
);
const PACKAGE_PATH = fileURLToPath(
  new URL('../../../../package.json', import.meta.url),
);

function script(): string {
  return readFileSync(SCRIPT_PATH, 'utf8');
}

describe('D-97 audit purge probe', () => {
  it('runs the purge function inside one transaction and rolls it back', () => {
    const text = script();

    expect(text).toMatch(/audit_purge_expired_partitions\(now\(\)\)/);
    expect(text).toMatch(/\$transaction\(/);
    // The evidence leaves the transaction through a sentinel and a rollback, so
    // a probe run cannot change the database.
    expect(text).toMatch(/throw new Rollback\(/);
    expect(text).toMatch(/catch \(error\)/);
  });

  it('approves the retention policy only inside that transaction', () => {
    const text = script();
    const transaction = text.indexOf('$transaction(');
    const approval = text.indexOf('UPDATE "audit_retention_policy"');

    expect(approval).toBeGreaterThan(transaction);
    expect(text).toMatch(/"approved_at" = now\(\)/);
    // The approval must undo itself by rolling back, never by an update.
    expect(text).not.toMatch(/SET "approved_at" = NULL/);
  });

  it('drops one scope from two partitions and another from one', () => {
    const text = script();

    // Both cases are the probe's expectations: four rows into a floor of four
    // for the single-partition scope, six into a floor of six for the scope in
    // two partitions, whose recorded counts must add up to five.
    expect(text).toMatch(/floor: 4n/);
    expect(text).toMatch(/sealed: 3n/);
    expect(text).toMatch(/floor: 6n/);
    expect(text).toMatch(/sealed: 5n/);
    // GREATEST keeps the higher floor when a scope sits in both partitions.
    expect(text).toMatch(/GREATEST|highest floor/);
  });

  it('purges one scope twice, the second time over its advanced floor', () => {
    const text = script();

    // The second call passes its own clock, far enough ahead that the partition
    // starting at the old cutoff now ends before the new one.
    expect(text).toMatch(/audit_purge_expired_partitions"\(\$1::timestamptz\)/);
    expect(text).toMatch(/laterNow/);
    // The twice-purged scope starts from the floor the first purge left, not
    // from its original one, and only the rows of that newer partition leave.
    expect(text).toMatch(/priorFloorSeq: 4n/);
    expect(text).toMatch(/sealed: 2n/);
    // The earlier ledger row stays readable, so the second record appended to
    // the ledger instead of replacing the first.
    expect(text).toMatch(/purgeRecord\(\s*twice\.scopeKey,/);
  });

  it('counts each dropped partition before the purge and compares the record', () => {
    const text = script();

    // The probe measures the sealed rows itself, from the partition table, so a
    // ledger row has to agree with the data and not only with the movement.
    expect(text).toMatch(/async function countSealed\(/);
    expect(text).toMatch(/count\(\*\)::bigint/);
    expect(text).toMatch(/recorded counts match the measured rows/);
    expect(text).toMatch(/recorded total matches the measured rows/);
  });

  it('reports a record whose counts disagree with the measured rows', () => {
    // The probe's negative control runs this rule, so a record that swaps two
    // counts while keeping the total must be reported, partition by partition.
    const measured = {
      audit_events_2019_10: 2n,
      audit_events_2019_11: 3n,
    };

    expect(
      partitionCountProblems(
        { audit_events_2019_10: 2n, audit_events_2019_11: 3n },
        measured,
      ),
    ).toEqual([]);
    expect(
      partitionCountProblems(
        { audit_events_2019_10: 3n, audit_events_2019_11: 2n },
        measured,
      ),
    ).toHaveLength(2);
  });

  it('runs a negative control whose record disagrees with the measured rows', () => {
    const text = script();

    expect(text).toMatch(/partitionCountProblems\(/);
    expect(text).toMatch(/negative control/);
    expect(text).toMatch(/negative control reported/);
  });

  it('prints the rollback confirmation before the failure lines', () => {
    const text = script();

    // A failing run must show that it kept nothing, so the rollback line comes
    // before the gate that prints the failures. This is the only order check
    // here, and it reads two anchors rather than the whole script.
    const rolledBack = text.indexOf('no probe row, head or tenant left');
    const failed = text.indexOf('expectation(s) did not hold');

    expect(rolledBack).toBeGreaterThan(0);
    expect(failed).toBeGreaterThan(rolledBack);
  });

  it('checks the ledger row, the head and the walk', () => {
    const text = script();

    expect(text).toMatch(/purgeRecord\(/);
    expect(text).toMatch(/chainHead\(/);
    expect(text).toMatch(/verifyScope\(/);
    expect(text).toMatch(/droppedSealedRows/);
    expect(text).toMatch(/priorFloorSeq/);
  });

  it('fails a bigint compared with a number', () => {
    // The ledger counts and the head floor arrive as bigints, and a number
    // prints the same as the bigint it must not match.
    expect(sameValue(4n, 4n)).toBe(true);
    expect(sameValue(4, 4)).toBe(true);
    expect(sameValue(4n, 4)).toBe(false);
    expect(sameValue(4, 4n)).toBe(false);
  });

  it('is wired as npm run audit:purge-probe and refuses without DATABASE_URL', () => {
    const scripts = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')).scripts as
      Record<string, string> | undefined;

    expect(scripts?.['audit:purge-probe']).toContain(
      'scripts/probe-audit-purge.mjs',
    );
    expect(script()).toMatch(/DATABASE_URL is required/);
    expect(script()).toMatch(/process\.exitCode = 2/);
  });
});
