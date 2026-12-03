/**
 * Prisma reader for audit chain verification (T6.10; D-60).
 *
 * One adapter serves the API service and the runnable verification job, so a
 * scheduled check and a manual run page the chain, read the head with its
 * retention floor, and count the unsealed rows the same way. The module imports types only, so the job loads
 * it with Node's type stripping and no Nest dependency.
 */

import type { PrismaClient } from '@prisma/client';
import type {
  AuditActorSnapshot,
  AuditChainHead,
  AuditChainStore,
  PurgeRecord,
  SealedAuditRow,
} from './audit-chain.js';

type ChainClient = Pick<
  PrismaClient,
  'auditEvent' | 'auditChain' | 'auditPurgeLedger' | '$queryRawUnsafe'
>;

export function auditChainStore(prisma: ChainClient): AuditChainStore {
  return {
    async sealedRows(
      scopeKey: string,
      afterSeq: bigint | null,
      take: number,
    ): Promise<SealedAuditRow[]> {
      const rows = await prisma.auditEvent.findMany({
        where: {
          scopeKey,
          chainSeq:
            afterSeq === null ? { not: null } : { not: null, gt: afterSeq },
        },
        orderBy: { chainSeq: 'asc' },
        take,
      });
      return rows.map((row) => ({
        id: row.id,
        tenantId: row.tenantId,
        scopeKey: row.scopeKey,
        actorId: row.actorId,
        actorSnapshot: (row.actorSnapshot ?? null) as AuditActorSnapshot | null,
        snapshotVersion: row.snapshotVersion,
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        metadata: row.metadataJson,
        requestId: row.requestId,
        createdAt: row.createdAt,
        chainSeq: row.chainSeq as bigint,
        prevHash: row.prevHash,
        eventHash: row.eventHash as string,
      }));
    },

    async chainHead(scopeKey: string): Promise<AuditChainHead | null> {
      const head = await prisma.auditChain.findUnique({ where: { scopeKey } });
      return head
        ? {
            lastSeq: head.lastSeq,
            lastHash: head.lastHash ?? null,
            floorSeq: head.floorSeq,
          }
        : null;
    },

    async retainedBelowFloor(
      scopeKey: string,
      floorSeq: bigint,
    ): Promise<bigint | null> {
      const row = await prisma.auditEvent.findFirst({
        where: { scopeKey, chainSeq: { not: null, lt: floorSeq } },
        orderBy: { chainSeq: 'asc' },
        select: { chainSeq: true },
      });
      return row?.chainSeq ?? null;
    },

    async purgeRecord(
      scopeKey: string,
      floorSeq: bigint,
    ): Promise<PurgeRecord | null> {
      // A row written before 0031 has no counts, and the walk must see that
      // absence rather than a zero that reads as a movement (D-95).
      return prisma.auditPurgeLedger.findFirst({
        where: { scopeKey, floorSeq },
        select: {
          droppedPartitions: true,
          priorFloorSeq: true,
          sealedRows: true,
          droppedSealedRows: true,
        },
      });
    },

    async existingPartitions(names: string[]): Promise<string[]> {
      if (names.length === 0) return [];
      const rows = await prisma.$queryRawUnsafe<Array<{ relname: string }>>(
        `SELECT c.relname AS relname
         FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_class p ON p.oid = i.inhparent
         WHERE p.relname = 'audit_events'
           AND c.relname = ANY($1::text[])`,
        names,
      );
      return rows.map((row) => row.relname);
    },

    async unsealedCount(scopeKey: string, sealStartedAt: Date | null) {
      const where = { scopeKey, chainSeq: null };
      if (sealStartedAt === null) {
        return {
          legacy: await prisma.auditEvent.count({ where }),
          afterSeal: 0,
        };
      }
      const [legacy, afterSeal] = await Promise.all([
        prisma.auditEvent.count({
          where: { ...where, createdAt: { lt: sealStartedAt } },
        }),
        prisma.auditEvent.count({
          where: { ...where, createdAt: { gte: sealStartedAt } },
        }),
      ]);
      return { legacy, afterSeal };
    },

    async scopes(): Promise<string[]> {
      // A scope with only pre-migration rows has no head, and a scope whose
      // rows were dropped still has one. Both are checked.
      const [rows, heads] = await Promise.all([
        prisma.auditEvent.findMany({
          distinct: ['scopeKey'],
          select: { scopeKey: true },
        }),
        prisma.auditChain.findMany({ select: { scopeKey: true } }),
      ]);
      return [
        ...new Set([...rows, ...heads].map((row) => row.scopeKey)),
      ].sort();
    },
  };
}
