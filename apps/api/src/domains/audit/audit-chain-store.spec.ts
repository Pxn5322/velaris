/**
 * Prisma reader for audit chain verification (T6.10; D-60).
 *
 * The runnable verification job and `AuditIntegrityService` read the chain
 * through one adapter, so the page query, the head lookup and the unsealed
 * count cannot drift between a scheduled check and a manual run. The adapter
 * has no Nest imports: the script loads it with Node's type stripping.
 */

import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { auditChainStore } from './audit-chain-store.js';

type Client = Pick<
  PrismaClient,
  'auditEvent' | 'auditChain' | 'auditPurgeLedger' | '$queryRawUnsafe'
>;

function buildStore() {
  const findSealed = vi.fn().mockResolvedValue([]);
  const findScopes = vi.fn().mockResolvedValue([]);
  const count = vi.fn().mockResolvedValue(0);
  const findHead = vi.fn().mockResolvedValue(null);
  const findHeads = vi.fn().mockResolvedValue([]);
  const findFirst = vi.fn().mockResolvedValue(null);
  const findLedger = vi.fn().mockResolvedValue(null);
  const queryRawUnsafe = vi.fn().mockResolvedValue([]);
  const prisma = {
    auditEvent: { findMany: findSealed, count, findFirst },
    auditChain: { findMany: findHeads, findUnique: findHead },
    auditPurgeLedger: { findFirst: findLedger },
    $queryRawUnsafe: queryRawUnsafe,
  } as unknown as Client;
  const store = auditChainStore(prisma);
  return {
    store,
    findSealed,
    findScopes,
    count,
    findHead,
    findHeads,
    findFirst,
    findLedger,
    queryRawUnsafe,
    prisma,
  };
}

describe('auditChainStore', () => {
  it('reads the first page of a scope with no cursor', async () => {
    const { store, findSealed } = buildStore();

    await store.sealedRows('tenant:tenant-a', null, 500);

    expect(findSealed).toHaveBeenCalledWith({
      where: { scopeKey: 'tenant:tenant-a', chainSeq: { not: null } },
      orderBy: { chainSeq: 'asc' },
      take: 500,
    });
  });

  it('reads the next page past the last accepted sequence', async () => {
    const { store, findSealed } = buildStore();

    await store.sealedRows('tenant:tenant-a', 42n, 100);

    expect(findSealed).toHaveBeenCalledWith({
      where: {
        scopeKey: 'tenant:tenant-a',
        chainSeq: { not: null, gt: 42n },
      },
      orderBy: { chainSeq: 'asc' },
      take: 100,
    });
  });

  it('maps a stored row to the sealed shape the verifier hashes', async () => {
    const { store, findSealed } = buildStore();
    findSealed.mockResolvedValue([
      {
        id: 'row-1',
        tenantId: 'tenant-a',
        scopeKey: 'tenant:tenant-a',
        actorId: 'sub-1',
        actorSnapshot: { userId: 'user-1', roles: ['R-agent'] },
        snapshotVersion: 1,
        action: 'ticket.updated',
        resourceType: 'ticket',
        resourceId: 'ticket-1',
        metadataJson: { status: 'OPEN' },
        requestId: 'req-1',
        createdAt: new Date('2026-11-28T10:00:00.000Z'),
        chainSeq: 2n,
        prevHash: 'a'.repeat(64),
        eventHash: 'b'.repeat(64),
      },
    ]);

    const [row] = await store.sealedRows('tenant:tenant-a', null, 10);

    expect(row).toEqual({
      id: 'row-1',
      tenantId: 'tenant-a',
      scopeKey: 'tenant:tenant-a',
      actorId: 'sub-1',
      actorSnapshot: { userId: 'user-1', roles: ['R-agent'] },
      snapshotVersion: 1,
      action: 'ticket.updated',
      resourceType: 'ticket',
      resourceId: 'ticket-1',
      metadata: { status: 'OPEN' },
      requestId: 'req-1',
      createdAt: new Date('2026-11-28T10:00:00.000Z'),
      chainSeq: 2n,
      prevHash: 'a'.repeat(64),
      eventHash: 'b'.repeat(64),
    });
  });

  it('reads the chain head, or null when a scope has none', async () => {
    const { store, findHead } = buildStore();
    findHead.mockResolvedValue({
      scopeKey: 'platform',
      lastSeq: 7n,
      lastHash: 'c'.repeat(64),
      floorSeq: 3n,
    });

    await expect(store.chainHead('platform')).resolves.toEqual({
      lastSeq: 7n,
      lastHash: 'c'.repeat(64),
      floorSeq: 3n,
    });
    findHead.mockResolvedValueOnce(null);
    await expect(store.chainHead('tenant:none')).resolves.toBeNull();
    expect(findHead).toHaveBeenCalledWith({ where: { scopeKey: 'platform' } });
  });

  // The floor claims every row below it was purged, so a retained row below it
  // is the contradiction the walk must report (D-90).
  it('reads the lowest retained row below the floor', async () => {
    const { store, findFirst } = buildStore();
    findFirst.mockResolvedValue({ chainSeq: 3n });

    await expect(store.retainedBelowFloor('tenant:tenant-a', 5n)).resolves.toBe(
      3n,
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { scopeKey: 'tenant:tenant-a', chainSeq: { not: null, lt: 5n } },
      orderBy: { chainSeq: 'asc' },
      select: { chainSeq: true },
    });

    findFirst.mockResolvedValueOnce(null);
    await expect(
      store.retainedBelowFloor('tenant:tenant-a', 5n),
    ).resolves.toBeNull();
  });

  // The guard only sees the ledger when a floor moves, so the job looks the
  // record up again for every floor it walks (D-90).
  it('reads the purge ledger record of an exact floor', async () => {
    const { store, findLedger } = buildStore();
    findLedger.mockResolvedValue({
      droppedPartitions: ['audit_events_2019_01'],
      priorFloorSeq: 1n,
      sealedRows: 4n,
      droppedSealedRows: [4n],
    });

    await expect(store.purgeRecord('tenant:tenant-a', 5n)).resolves.toEqual({
      droppedPartitions: ['audit_events_2019_01'],
      priorFloorSeq: 1n,
      sealedRows: 4n,
      droppedSealedRows: [4n],
    });
    expect(findLedger).toHaveBeenCalledWith({
      where: { scopeKey: 'tenant:tenant-a', floorSeq: 5n },
      select: {
        droppedPartitions: true,
        priorFloorSeq: true,
        sealedRows: true,
        droppedSealedRows: true,
      },
    });

    findLedger.mockResolvedValueOnce(null);
    await expect(store.purgeRecord('tenant:tenant-a', 5n)).resolves.toBeNull();
  });

  // A row written before 0031 has no counts, and the reader must report that
  // absence rather than a zero the walk would read as a movement (D-95).
  it('reads a purge ledger row that records no sealed row count', async () => {
    const { store, findLedger } = buildStore();
    findLedger.mockResolvedValue({
      droppedPartitions: ['audit_events_2019_01'],
      priorFloorSeq: null,
      sealedRows: null,
      droppedSealedRows: [],
    });

    await expect(store.purgeRecord('tenant:tenant-a', 5n)).resolves.toEqual({
      droppedPartitions: ['audit_events_2019_01'],
      priorFloorSeq: null,
      sealedRows: null,
      droppedSealedRows: [],
    });
  });

  // The record must match the catalog: a partition it calls dropped cannot
  // still be a partition of `audit_events` (D-90).
  it('lists the recorded partitions that still exist', async () => {
    const { store, queryRawUnsafe } = buildStore();
    queryRawUnsafe.mockResolvedValue([{ relname: 'audit_events_2020_01' }]);

    await expect(
      store.existingPartitions([
        'audit_events_2019_01',
        'audit_events_2020_01',
      ]),
    ).resolves.toEqual(['audit_events_2020_01']);

    const [sql, names] = queryRawUnsafe.mock.calls[0];
    expect(sql).toContain('FROM pg_inherits');
    expect(sql).toContain("p.relname = 'audit_events'");
    expect(sql).toContain('c.relname = ANY($1::text[])');
    expect(names).toEqual(['audit_events_2019_01', 'audit_events_2020_01']);
  });

  it('counts the rows written before the seal', async () => {
    const { store, count } = buildStore();

    await store.unsealedCount('platform', null);

    expect(count).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledWith({
      where: { scopeKey: 'platform', chainSeq: null },
    });
  });

  it('splits the unsealed rows at the first sealed row of the scope', async () => {
    const { store, count } = buildStore();
    const sealStartedAt = new Date('2026-11-28T10:00:00.000Z');
    count.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    await expect(
      store.unsealedCount('tenant:tenant-a', sealStartedAt),
    ).resolves.toEqual({ legacy: 2, afterSeal: 1 });
    expect(count).toHaveBeenNthCalledWith(1, {
      where: {
        scopeKey: 'tenant:tenant-a',
        chainSeq: null,
        createdAt: { lt: sealStartedAt },
      },
    });
    expect(count).toHaveBeenNthCalledWith(2, {
      where: {
        scopeKey: 'tenant:tenant-a',
        chainSeq: null,
        createdAt: { gte: sealStartedAt },
      },
    });
  });

  it('lists a scope once when it has both a head and legacy rows', async () => {
    const { store, findSealed, findHeads } = buildStore();
    findSealed.mockResolvedValue([
      { scopeKey: 'tenant:tenant-b' },
      { scopeKey: 'platform' },
    ]);
    findHeads.mockResolvedValue([
      { scopeKey: 'tenant:tenant-a' },
      { scopeKey: 'platform' },
    ]);

    await expect(store.scopes()).resolves.toEqual([
      'platform',
      'tenant:tenant-a',
      'tenant:tenant-b',
    ]);
    expect(findSealed).toHaveBeenCalledWith({
      distinct: ['scopeKey'],
      select: { scopeKey: true },
    });
    expect(findHeads).toHaveBeenCalledWith({ select: { scopeKey: true } });
  });
});
