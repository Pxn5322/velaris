/**
 * Whole-scope audit chain verification (T6.10; D-60).
 *
 * D-60 verifies integrity on a schedule, or by a manual or CI job until a
 * scheduler exists. The job must check every scope, so the walk lives in the
 * chain module as a function over a small reader interface: the API service
 * and the runnable script share it instead of each re-implementing the page
 * loop, the hash check or the head comparison.
 */

import { describe, expect, it } from 'vitest';
import {
  auditEventHash,
  verifyAllScopes,
  verifyScope,
  type AuditChainHead,
  type AuditChainStore,
  type PurgeRecord,
  type SealedAuditRow,
} from './audit-chain.js';
import type { AuditChainReport } from './audit-chain.js';

const BASE = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: 'tenant-a',
  scopeKey: 'tenant:tenant-a',
  actorId: null,
  actorSnapshot: null,
  snapshotVersion: 1,
  action: 'ticket.updated',
  resourceType: 'ticket',
  resourceId: 'ticket-1',
  metadata: { status: 'OPEN' },
  requestId: 'req-1',
  createdAt: new Date('2026-11-28T10:00:00.000Z'),
};

function sealed(
  seq: bigint,
  prevHash: string | null,
  id: string,
  createdAt: Date = BASE.createdAt,
) {
  const row = { ...BASE, id, createdAt };
  return {
    ...row,
    chainSeq: seq,
    prevHash,
    eventHash: auditEventHash(row, seq, prevHash),
  } satisfies SealedAuditRow;
}

/** In-memory reader that pages rows the way the database does. */
class MemoryStore implements AuditChainStore {
  readonly reads: Array<{
    scopeKey: string;
    afterSeq: bigint | null;
    take: number;
  }> = [];

  readonly unsealedReads: Array<{
    scopeKey: string;
    sealStartedAt: Date | null;
  }> = [];

  readonly belowFloorReads: Array<{ scopeKey: string; floorSeq: bigint }> = [];

  readonly ledgerReads: Array<{ scopeKey: string; floorSeq: bigint }> = [];

  readonly partitionReads: string[][] = [];

  constructor(
    private readonly rows: Record<string, SealedAuditRow[]>,
    private readonly heads: Record<string, AuditChainHead>,
    private readonly unsealed: Record<
      string,
      { legacy: number; afterSeal: number }
    > = {},
    /** Lowest retained sequence the fake store still holds below the floor. */
    private readonly retainedBelow: Record<string, bigint> = {},
    /** Purge records the fake ledger holds, per scope. */
    private readonly ledger: Record<
      string,
      Array<{
        floorSeq: bigint;
        droppedPartitions: string[];
        priorFloorSeq?: bigint | null;
        sealedRows?: bigint | null;
        droppedSealedRows?: bigint[] | null;
      }>
    > = {},
    /** Partitions the fake catalog still holds. */
    private readonly partitionsThatExist: string[] = [],
  ) {}

  async scopes(): Promise<string[]> {
    return Object.keys(this.rows).sort();
  }

  async sealedRows(
    scopeKey: string,
    afterSeq: bigint | null,
    take: number,
  ): Promise<SealedAuditRow[]> {
    this.reads.push({ scopeKey, afterSeq, take });
    return (this.rows[scopeKey] ?? [])
      .filter((row) => afterSeq === null || row.chainSeq > afterSeq)
      .slice(0, take);
  }

  async chainHead(scopeKey: string): Promise<AuditChainHead | null> {
    return this.heads[scopeKey] ?? null;
  }

  async retainedBelowFloor(
    scopeKey: string,
    floorSeq: bigint,
  ): Promise<bigint | null> {
    this.belowFloorReads.push({ scopeKey, floorSeq });
    return this.retainedBelow[scopeKey] ?? null;
  }

  async purgeRecord(
    scopeKey: string,
    floorSeq: bigint,
  ): Promise<PurgeRecord | null> {
    this.ledgerReads.push({ scopeKey, floorSeq });
    const record = (this.ledger[scopeKey] ?? []).find(
      (entry) => entry.floorSeq === floorSeq,
    );
    return record
      ? {
          droppedPartitions: record.droppedPartitions,
          priorFloorSeq: record.priorFloorSeq ?? null,
          sealedRows: record.sealedRows ?? null,
          droppedSealedRows: record.droppedSealedRows ?? null,
        }
      : null;
  }

  async existingPartitions(names: string[]): Promise<string[]> {
    this.partitionReads.push(names);
    return names.filter((name) => this.partitionsThatExist.includes(name));
  }

  async unsealedCount(
    scopeKey: string,
    sealStartedAt: Date | null,
  ): Promise<{ legacy: number; afterSeal: number }> {
    this.unsealedReads.push({ scopeKey, sealStartedAt });
    return this.unsealed[scopeKey] ?? { legacy: 0, afterSeal: 0 };
  }
}

function headOf(rows: SealedAuditRow[]): AuditChainHead {
  const last = rows[rows.length - 1];
  return { lastSeq: last.chainSeq, lastHash: last.eventHash, floorSeq: 1n };
}

/** A head whose scope has had its oldest rows purged (D-90). */
function headWithFloor(
  lastSeq: bigint,
  lastHash: string,
  floorSeq: bigint,
): AuditChainHead {
  return { lastSeq, lastHash, floorSeq };
}

describe('verifyScope', () => {
  it('accepts a sealed chain whose head matches its last row', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one, two] },
      { 'tenant:tenant-a': headOf([one, two]) },
    );

    const report: AuditChainReport = await verifyScope(
      store,
      'tenant:tenant-a',
    );

    expect(report).toMatchObject({
      scopeKey: 'tenant:tenant-a',
      ok: true,
      sealed: 2,
      unsealed: 0,
      problem: null,
    });
  });

  it('books every page of a long chain', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const three = sealed(3n, two.eventHash, 'row-3');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one, two, three] },
      { 'tenant:tenant-a': headOf([one, two, three]) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a', 2);

    expect(report).toMatchObject({ ok: true, sealed: 3 });
    expect(store.reads.map((read) => read.afterSeq)).toEqual([null, 2n]);
    expect(store.reads.map((read) => read.take)).toEqual([2, 2]);
  });

  it('reports a head that runs past the sealed rows', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one] },
      {
        'tenant:tenant-a': {
          lastSeq: 2n,
          lastHash: 'a'.repeat(64),
          floorSeq: 1n,
        },
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'head',
      firstMismatchSeq: 2n,
    });
  });

  it('keeps unsealed legacy rows out of the verified count', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { platform: [one] },
      { platform: headOf([one]) },
      { platform: { legacy: 195, afterSeal: 0 } },
    );

    const report = await verifyScope(store, 'platform');

    expect(report).toMatchObject({
      ok: true,
      sealed: 1,
      unsealed: 195,
      unsealedAfterSeal: 0,
    });
  });

  it('accepts a scope whose only rows predate the seal', async () => {
    const store = new MemoryStore(
      { platform: [] },
      {},
      { platform: { legacy: 3, afterSeal: 0 } },
    );

    const report = await verifyScope(store, 'platform');

    expect(report).toMatchObject({
      ok: true,
      sealed: 0,
      unsealed: 3,
      problem: null,
    });
  });

  // The seal starts at the scope's first sealed row. A row that has no seal and
  // was written after that instant did not come through AuditService, so the
  // chain is incomplete and the run must fail instead of counting it up.
  it('reads the unsealed rows against the first sealed row of the scope', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one] },
      { 'tenant:tenant-a': headOf([one]) },
    );

    await verifyScope(store, 'tenant:tenant-a');

    expect(store.unsealedReads).toEqual([
      { scopeKey: 'tenant:tenant-a', sealStartedAt: one.createdAt },
    ]);
  });

  it('fails a scope that gained an unsealed row after the seal', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one] },
      { 'tenant:tenant-a': headOf([one]) },
      { 'tenant:tenant-a': { legacy: 4, afterSeal: 1 } },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'unsealed',
      sealed: 1,
      unsealed: 4,
      unsealedAfterSeal: 1,
      firstMismatchSeq: null,
    });
  });

  it('reports a stored row whose content no longer matches its hash', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one, { ...two, action: 'ticket.deleted' }] },
      { 'tenant:tenant-a': headOf([one, two]) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'hash',
      firstMismatchSeq: 2n,
    });
  });

  // A shorter history whose rows and head agree still passes the walk. The
  // external anchor is the record of the head that was verified before, so a
  // chain below it is a rewind and not an older but valid chain (D-89).
  it('fails a chain that sits below its external anchor', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one, two] },
      { 'tenant:tenant-a': headOf([one, two]) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a', 500, {
      lastSeq: 3n,
      lastHash: 'a'.repeat(64),
      floorSeq: 1n,
    });

    expect(report).toMatchObject({
      ok: false,
      problem: 'anchor',
      sealed: 2,
      firstMismatchSeq: 3n,
      head: { lastSeq: 2n },
    });
  });

  it('fails a rebuilt chain that forks at the anchored sequence', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one, two] },
      { 'tenant:tenant-a': headOf([one, two]) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a', 500, {
      lastSeq: 2n,
      lastHash: 'a'.repeat(64),
      floorSeq: 1n,
    });

    expect(report).toMatchObject({
      ok: false,
      problem: 'anchor',
      firstMismatchSeq: 2n,
    });
  });

  it('accepts a chain that grew past its anchor and keeps the verified head', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one, two] },
      { 'tenant:tenant-a': headOf([one, two]) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a', 500, {
      lastSeq: 1n,
      lastHash: one.eventHash,
      floorSeq: 1n,
    });

    expect(report).toMatchObject({
      ok: true,
      problem: null,
      head: { lastSeq: 2n, lastHash: two.eventHash },
    });
  });

  // Retention drops whole partitions, so the oldest rows of a scope leave the
  // database and the retained history starts above sequence 1. The head row
  // records how far the history was purged, and the walk starts there instead
  // of reporting a break on every run (D-90).
  it('starts at the scope retention floor and accepts the first retained row', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const six = sealed(6n, five.eventHash, 'row-6');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five, six] },
      {
        'tenant:tenant-a': headWithFloor(6n, six.eventHash, 5n),
      },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [4n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: true,
      problem: null,
      sealed: 2,
      floor: 5n,
      head: { lastSeq: 6n },
    });
    // The purged row 4 is the declared boundary, so the walk starts after it.
    expect(store.reads[0]).toEqual({
      scopeKey: 'tenant:tenant-a',
      afterSeq: 4n,
      take: 500,
    });
  });

  // A row that is gone without a recorded purge is a break, not a floor: the
  // floor is the only statement that an old row left the database by policy.
  it('fails when the first retained row sits above the recorded floor', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headOf([five]) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'floor',
      firstMismatchSeq: 5n,
      floor: 1n,
    });
  });

  // A purge can remove every row of a small scope. The head stays where it was
  // and the floor moves past it, so there is no row left to compare.
  it('accepts a scope whose whole retained window was purged', async () => {
    const store = new MemoryStore(
      { 'tenant:tenant-a': [] },
      { 'tenant:tenant-a': headWithFloor(3n, 'a'.repeat(64), 4n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 4n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 3n,
            droppedSealedRows: [3n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: true,
      problem: null,
      sealed: 0,
      floor: 4n,
      head: { lastSeq: 3n, floorSeq: 4n },
    });
    expect(store.reads[0]).toEqual({
      scopeKey: 'tenant:tenant-a',
      afterSeq: 3n,
      take: 500,
    });
  });

  // The seal began at the oldest retained row, not at sequence 1, or every row
  // written after a purge would count as legacy and the gap would never fail.
  it('counts unsealed rows from the first retained row after a purge', async () => {
    const five = sealed(
      5n,
      'c'.repeat(64),
      'row-5',
      new Date('2026-11-20T10:00:00.000Z'),
    );
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [4n],
          },
        ],
      },
    );

    await verifyScope(store, 'tenant:tenant-a');

    expect(store.unsealedReads).toEqual([
      { scopeKey: 'tenant:tenant-a', sealStartedAt: five.createdAt },
    ]);
  });

  // The floor says every row below it left the database. A row still retained
  // below it means the purge did not remove what the floor claims, so the
  // retained window is not the one the walk starts from (D-90).
  it('fails a scope that still retains a row below its floor', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      { 'tenant:tenant-a': 3n },
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [4n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'floor',
      firstMismatchSeq: 3n,
      floor: 5n,
      sealed: 1,
    });
    expect(store.belowFloorReads).toEqual([
      { scopeKey: 'tenant:tenant-a', floorSeq: 5n },
    ]);
  });

  it('reads no rows below the floor when nothing was purged', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [one] },
      { 'tenant:tenant-a': headOf([one]) },
    );

    await verifyScope(store, 'tenant:tenant-a');

    expect(store.belowFloorReads).toEqual([]);
    expect(store.ledgerReads).toEqual([]);
    expect(store.partitionReads).toEqual([]);
  });

  // The guard checks for the ledger row only when the floor moves. A floor set
  // before 0029, or by a role that bypassed the guard, therefore has no
  // evidence, and the run must not trust the claim just because it is old.
  it('fails a floor above 1 that has no purge ledger record', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'floor_ledger',
      firstMismatchSeq: 5n,
      floor: 5n,
      sealed: 1,
    });
    expect(store.ledgerReads).toEqual([
      { scopeKey: 'tenant:tenant-a', floorSeq: 5n },
    ]);
  });

  // The ledger says the purge dropped these partitions, so a partition it names
  // that the catalog still holds contradicts the record. The floor is then not
  // evidence that the rows left (D-90).
  it('fails a floor whose purge record names a partition that still exists', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01', 'audit_events_2020_01'],
          },
        ],
      },
      ['audit_events_2020_01'],
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'floor_partition',
      firstMismatchSeq: 5n,
      floor: 5n,
      sealed: 1,
    });
    expect(store.partitionReads).toEqual([
      ['audit_events_2019_01', 'audit_events_2020_01'],
    ]);
  });

  it('accepts a floor whose recorded partitions are all gone', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [4n],
          },
        ],
      },
      ['audit_events_2026_11'],
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({ ok: true, problem: null, sealed: 1 });
  });

  it('accepts a floor that its purge ledger record backs', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const six = sealed(6n, five.eventHash, 'row-6');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five, six] },
      { 'tenant:tenant-a': headWithFloor(6n, six.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [4n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: true,
      problem: null,
      sealed: 2,
      floor: 5n,
    });
  });

  // A ledger row for a different floor says nothing about this one.
  it('fails a floor whose ledger record names another floor', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          { floorSeq: 4n, droppedPartitions: ['audit_events_2019_01'] },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({ ok: false, problem: 'floor_ledger' });
  });

  // The record must account for the whole movement: the floor moved from the
  // floor it names, and the sealed rows it counted must add up to that
  // movement. A row that moves the floor by four while naming a partition that
  // held three does not describe the rows above the floor (D-95).
  it('fails a floor whose record counted fewer rows than the movement', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 3n,
            droppedSealedRows: [3n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'floor_count',
      firstMismatchSeq: 5n,
      floor: 5n,
      sealed: 1,
    });
  });

  // A total that disagrees with the partitions it names is not a record either:
  // the purger counted two rows and one row, so it cannot have removed four.
  it('fails a floor whose partition counts do not add up to its total', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2018_01', 'audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [2n, 1n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({
      ok: false,
      problem: 'floor_count',
      firstMismatchSeq: 5n,
    });
  });

  // A ledger row written before 0031 has no count, and a missing count cannot
  // prove a movement. It fails closed rather than reading as zero (D-95).
  it('fails a floor whose record has no sealed row count', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          { floorSeq: 5n, droppedPartitions: ['audit_events_2019_01'] },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a');

    expect(report).toMatchObject({ ok: false, problem: 'floor_count' });
  });

  // The floor is part of the external record: a database that presents a lower
  // floor is claiming rows back that retention already removed.
  // A scope with no head and no sealed row is gone, not shortened. The report
  // must name that case, because the operational answer differs: a returned row
  // set is a rewrite, a vanished scope is a deletion (D-91).
  it('reports a vanished scope as missing, not as a shortened chain', async () => {
    const report = await verifyScope(
      new MemoryStore({}, {}),
      'tenant:gone',
      500,
      {
        lastSeq: 3n,
        lastHash: 'a'.repeat(64),
        floorSeq: 1n,
      },
    );

    expect(report).toMatchObject({
      scopeKey: 'tenant:gone',
      ok: false,
      problem: 'missing',
      sealed: 0,
      floor: 1n,
      head: null,
      firstMismatchSeq: 3n,
    });
  });

  it('fails a scope whose floor sits below the anchor floor', async () => {
    const five = sealed(5n, 'c'.repeat(64), 'row-5');
    const store = new MemoryStore(
      { 'tenant:tenant-a': [five] },
      { 'tenant:tenant-a': headWithFloor(5n, five.eventHash, 5n) },
      {},
      {},
      {
        'tenant:tenant-a': [
          {
            floorSeq: 5n,
            droppedPartitions: ['audit_events_2019_01'],
            priorFloorSeq: 1n,
            sealedRows: 4n,
            droppedSealedRows: [4n],
          },
        ],
      },
    );

    const report = await verifyScope(store, 'tenant:tenant-a', 500, {
      lastSeq: 5n,
      lastHash: five.eventHash,
      floorSeq: 6n,
    });

    expect(report).toMatchObject({ ok: false, problem: 'anchor' });
  });
});

describe('verifyAllScopes', () => {
  it('checks every scope the store reports, in order', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      {
        platform: [one],
        'tenant:tenant-a': [one],
      },
      {
        platform: headOf([one]),
        'tenant:tenant-a': headOf([one]),
      },
      { platform: { legacy: 195, afterSeal: 0 } },
    );

    const reports = await verifyAllScopes(store);

    expect(reports.map((report) => report.scopeKey)).toEqual([
      'platform',
      'tenant:tenant-a',
    ]);
    expect(reports.every((report) => report.ok)).toBe(true);
    expect(reports[0].unsealed).toBe(195);
  });

  it('keeps checking after one scope fails', async () => {
    const one = sealed(1n, null, 'row-1');
    const two = sealed(2n, one.eventHash, 'row-2');
    const store = new MemoryStore(
      {
        'tenant:a': [one, { ...two, prevHash: 'b'.repeat(64) }],
        'tenant:b': [one],
      },
      {
        'tenant:a': headOf([one, two]),
        'tenant:b': headOf([one]),
      },
    );

    const reports = await verifyAllScopes(store);

    expect(reports.map((report) => report.ok)).toEqual([false, true]);
    expect(reports[0].problem).toBe('prev_hash');
  });

  it('reports no scope as a passing, empty run', async () => {
    expect(await verifyAllScopes(new MemoryStore({}, {}))).toEqual([]);
  });

  it('applies each scope its own anchor', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { 'tenant:a': [one], 'tenant:b': [one] },
      { 'tenant:a': headOf([one]), 'tenant:b': headOf([one]) },
    );

    const reports = await verifyAllScopes(store, 500, {
      'tenant:a': { lastSeq: 4n, lastHash: 'a'.repeat(64), floorSeq: 1n },
    });

    expect(reports.map((report) => report.ok)).toEqual([false, true]);
    expect(reports[0].problem).toBe('anchor');
  });

  // The store lists a scope only while it still holds a row or a head, so a
  // deletion of both removes the scope from the loop and its anchor entry was
  // never compared. The anchor is the only record that the scope existed, so the
  // run must check it too (D-91).
  it('checks a scope that only the external anchor still remembers', async () => {
    const reports = await verifyAllScopes(new MemoryStore({}, {}), 500, {
      'tenant:gone': { lastSeq: 5n, lastHash: 'a'.repeat(64), floorSeq: 1n },
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      scopeKey: 'tenant:gone',
      ok: false,
      problem: 'missing',
      sealed: 0,
      head: null,
      firstMismatchSeq: 5n,
    });
  });

  it('walks the stored scopes and the anchored scopes in one order', async () => {
    const one = sealed(1n, null, 'row-1');
    const store = new MemoryStore(
      { 'tenant:b': [one] },
      { 'tenant:b': headOf([one]) },
    );

    const reports = await verifyAllScopes(store, 500, {
      'tenant:a': { lastSeq: 2n, lastHash: 'a'.repeat(64), floorSeq: 1n },
      'tenant:b': { lastSeq: 1n, lastHash: one.eventHash, floorSeq: 1n },
    });

    expect(reports.map((report) => [report.scopeKey, report.problem])).toEqual([
      ['tenant:a', 'missing'],
      ['tenant:b', null],
    ]);
  });
});
