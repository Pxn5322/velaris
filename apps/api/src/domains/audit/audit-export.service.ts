/**
 * Signed audit exports (T6.10; D-60, INV-08; D-107).
 *
 * One export is one tenant's retained chain window, as it stood when the export
 * ran: the stored actor snapshots, the chain positions and hashes, and the head
 * the rows were taken against. The document records the floor it started from,
 * so a verifier can tell a short history from a truncated one, and it says
 * `truncated` when the cap stopped the read.
 *
 * INV-08 fixes the refusals: a missing signing key is 503 and writes nothing, a
 * foreign tenant is 403, an artifact past its seven days is 410, and an unknown
 * id is 404. Tenant ownership is checked before the expiry and before any
 * document is returned, and the read itself always carries the caller's tenant.
 */

import {
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  PRISMA_SERVICE,
  type PrismaService,
} from '../../infrastructure/prisma/prisma.service.js';
import { auditScopeKey } from './audit-chain.js';
import {
  AUDIT_EXPORT_VERSION,
  AUDIT_SIGNING_ALGORITHM,
  exportExpiry,
  signAuditExport,
  verifyAuditExport,
  type AuditExportDocument,
} from './audit-signing.js';
import { AuditSigningService } from './audit-signing.service.js';

/** Rows in one export unless the caller asks for another size. */
export const DEFAULT_AUDIT_EXPORT_EVENTS = 1000;

/** Hard cap: an export is a copy of history, not a database dump. */
export const MAX_AUDIT_EXPORT_EVENTS = 5000;

export interface AuditExportOptions {
  limit: number;
  fromSeq?: bigint | null;
  toSeq?: bigint | null;
}

export interface AuditExportView {
  id: string;
  keyId: string;
  algorithm: typeof AUDIT_SIGNING_ALGORITHM;
  signature: string;
  document: AuditExportDocument;
  expiresAt: Date;
  /** Recomputed from the stored public key, so a broken signature is visible. */
  verified: boolean;
}

export interface AuditExportDownload extends AuditExportView {
  tenantId: string;
  requestedBy: string;
}

/**
 * Parse a requested export size. Null means the caller asked for something the
 * route refuses, so the controller answers 400 instead of exporting less.
 */
export function parseExportLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_AUDIT_EXPORT_EVENTS;
  }
  const text = typeof raw === 'number' ? String(raw) : raw;
  if (typeof text !== 'string' || !/^\d+$/.test(text)) {
    return null;
  }
  const value = Number(text);
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_AUDIT_EXPORT_EVENTS
  ) {
    return null;
  }
  return value;
}

/** Optional chain bounds; null means none, undefined means the input was bad. */
export function parseExportSeq(raw: unknown): bigint | null | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  const text = typeof raw === 'number' ? String(raw) : raw;
  if (typeof text !== 'string' || !/^\d+$/.test(text)) {
    return undefined;
  }
  return BigInt(text);
}

@Injectable()
export class AuditExportService {
  constructor(
    @Inject(PRISMA_SERVICE) private readonly prisma: PrismaService,
    private readonly signing: AuditSigningService,
  ) {}

  async create(
    tenantId: string,
    options: AuditExportOptions,
    actorSubject: string,
    requestId: string | null,
  ): Promise<AuditExportView> {
    const key = this.signing.activeKey();
    if (!key) {
      // D-60: an export without a signature is not an export, so the route
      // refuses instead of handing out a body that only looks attested.
      throw new ServiceUnavailableException(
        'Audit signing key is not configured',
      );
    }

    const scopeKey = auditScopeKey(tenantId);
    const head = await this.prisma.auditChain.findUnique({
      where: { scopeKey },
    });
    const floorSeq = head?.floorSeq ?? 1n;
    const fromSeq =
      options.fromSeq && options.fromSeq > floorSeq
        ? options.fromSeq
        : floorSeq;

    const rows = await this.prisma.auditEvent.findMany({
      where: {
        tenantId,
        chainSeq: {
          not: null,
          gte: fromSeq,
          ...(options.toSeq ? { lte: options.toSeq } : {}),
        },
      },
      orderBy: { chainSeq: 'asc' },
      take: options.limit + 1,
    });

    const truncated = rows.length > options.limit;
    const sealed = rows
      .slice(0, options.limit)
      .filter((row) => row.chainSeq !== null);

    const document: AuditExportDocument = {
      version: AUDIT_EXPORT_VERSION,
      algorithm: AUDIT_SIGNING_ALGORITHM,
      keyId: key.keyId,
      exportedAt: new Date().toISOString(),
      tenantId,
      scopeKey,
      events: sealed.map((row) => ({
        id: row.id,
        seq: String(row.chainSeq),
        hash: row.eventHash ?? '',
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        actorId: row.actorId,
        actorSnapshot: row.actorSnapshot,
        requestId: row.requestId,
        createdAt: row.createdAt.toISOString(),
        metadata: row.metadataJson,
      })),
      window: {
        floorSeq: String(floorSeq),
        firstSeq: sealed.length > 0 ? String(sealed[0].chainSeq) : null,
        lastSeq:
          sealed.length > 0 ? String(sealed[sealed.length - 1].chainSeq) : null,
        truncated,
      },
      chain: {
        lastSeq: String(head?.lastSeq ?? 0n),
        lastHash: head?.lastHash ?? null,
        floorSeq: String(head?.floorSeq ?? 1n),
      },
    };

    const signature = signAuditExport(document, key.privateKeyPem);
    // The key is published before the artifact that names it, so the foreign
    // key on the artifact row can never dangle.
    await this.signing.register(key);

    const createdAt = new Date();
    const expiresAt = exportExpiry(createdAt);
    const stored = await this.prisma.auditExportArtifact.create({
      data: {
        tenantId,
        scopeKey,
        keyId: key.keyId,
        signature,
        // The document is a plain object; Prisma types a JSON column as an
        // index-signature value, which a fixed interface does not satisfy.
        document: document as unknown as Prisma.InputJsonValue,
        eventCount: sealed.length,
        firstSeq: sealed.length > 0 ? sealed[0].chainSeq : null,
        lastSeq: sealed.length > 0 ? sealed[sealed.length - 1].chainSeq : null,
        headHash: head?.lastHash ?? null,
        requestedBy: actorSubject,
        requestId,
        createdAt,
        expiresAt,
      },
      select: { id: true },
    });

    return {
      id: stored.id,
      keyId: key.keyId,
      algorithm: AUDIT_SIGNING_ALGORITHM,
      signature,
      document,
      expiresAt,
      verified: verifyAuditExport(document, signature, key.publicKeyPem),
    };
  }

  async download(
    tenantId: string,
    exportId: string,
  ): Promise<AuditExportDownload> {
    const row = await this.prisma.auditExportArtifact.findUnique({
      where: { id: exportId },
    });
    if (!row) {
      throw new NotFoundException('Audit export not found');
    }
    // D-60 scopes an export to its tenant. The order matters: a foreign caller
    // learns nothing about the artifact, not even whether it has expired.
    if (row.tenantId !== tenantId) {
      throw new ForbiddenException('Audit export belongs to another tenant');
    }
    if (row.expiresAt.getTime() <= Date.now()) {
      throw new GoneException('Audit export has expired');
    }

    const document = row.document as unknown as AuditExportDocument;
    const publicKey = await this.signing.publicKeyFor(row.keyId);

    return {
      id: row.id,
      tenantId: row.tenantId,
      requestedBy: row.requestedBy,
      keyId: row.keyId,
      algorithm: AUDIT_SIGNING_ALGORITHM,
      signature: row.signature,
      document,
      expiresAt: row.expiresAt,
      verified:
        publicKey !== null &&
        verifyAuditExport(document, row.signature, publicKey),
    };
  }

  /** The published keys, for a verifier that did not create the artifact. */
  async publicKeys() {
    return this.signing.publicKeys();
  }
}
