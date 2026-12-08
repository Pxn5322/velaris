/**
 * Signed audit export service (T6.10; D-60, INV-08; D-107).
 *
 * The service builds one document from a tenant's sealed chain rows, signs it,
 * stores the artifact for seven days and refuses every invalid access: another
 * tenant, an expired artifact, an unknown id, and a missing signing key.
 * INV-08 asks for a valid signature, a cross-tenant refusal, an expired
 * artifact and a closed door without the key, so each of those is a case here.
 */

import { generateKeyPairSync } from 'node:crypto';
import {
  ForbiddenException,
  GoneException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AuditExportService } from './audit-export.service.js';
import { AuditSigningService } from './audit-signing.service.js';
import { verifyAuditExport } from './audit-signing.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const CHAIN_ROW = {
  scopeKey: 'tenant:tenant-a',
  lastSeq: 2n,
  lastHash: 'b'.repeat(64),
  floorSeq: 1n,
};

const EVENT_ROWS = [
  {
    id: 'event-1',
    tenantId: 'tenant-a',
    scopeKey: 'tenant:tenant-a',
    actorId: 'user-1',
    actorSnapshot: { displayName: 'Ada Probe', roles: ['R-agent'] },
    snapshotVersion: 1,
    action: 'ticket.updated',
    resourceType: 'ticket',
    resourceId: 'ticket-1',
    metadataJson: { status: 'RESOLVED' },
    requestId: 'req-1',
    chainSeq: 1n,
    prevHash: null,
    eventHash: 'a'.repeat(64),
    createdAt: new Date('2026-12-08T01:00:00.000Z'),
  },
  {
    id: 'event-2',
    tenantId: 'tenant-a',
    scopeKey: 'tenant:tenant-a',
    actorId: 'user-1',
    actorSnapshot: { displayName: 'Ada Probe', roles: ['R-agent'] },
    snapshotVersion: 1,
    action: 'ticket.assigned',
    resourceType: 'ticket',
    resourceId: 'ticket-1',
    metadataJson: null,
    requestId: 'req-2',
    chainSeq: 2n,
    prevHash: 'a'.repeat(64),
    eventHash: 'b'.repeat(64),
    createdAt: new Date('2026-12-08T01:30:00.000Z'),
  },
];

function prismaFake() {
  return {
    auditChain: { findUnique: vi.fn().mockResolvedValue(CHAIN_ROW) },
    auditEvent: {
      // Honour `take`, so a capped read is visible as a short page.
      findMany: vi
        .fn()
        .mockImplementation(async ({ take }: { take?: number }) =>
          typeof take === 'number' ? EVENT_ROWS.slice(0, take) : EVENT_ROWS,
        ),
    },
    auditSigningKey: {
      create: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue({ publicKey: PUBLIC_PEM }),
      findMany: vi.fn().mockResolvedValue([
        {
          keyId: 'audit-2026-12',
          algorithm: 'ed25519',
          publicKey: PUBLIC_PEM,
        },
      ]),
    },
    auditExportArtifact: {
      create: vi
        .fn()
        .mockImplementation(
          async ({ data }: { data: Record<string, unknown> }) => ({
            ...data,
            id: 'export-1',
          }),
        ),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  };
}

function build(prisma: ReturnType<typeof prismaFake>) {
  const signing = new AuditSigningService(prisma as unknown as PrismaService);
  return new AuditExportService(prisma as unknown as PrismaService, signing);
}

describe('AuditExportService (INV-08)', () => {
  let prisma: ReturnType<typeof prismaFake>;

  beforeEach(() => {
    prisma = prismaFake();
    vi.stubEnv('AUDIT_SIGNING_KEY', PRIVATE_PEM);
    vi.stubEnv('AUDIT_SIGNING_KEY_ID', 'audit-2026-12');
  });

  it('signs a tenant export and stores it for seven days', async () => {
    const service = build(prisma);

    const view = await service.create(
      'tenant-a',
      { limit: 100 },
      'sub-123',
      'req-1',
    );

    expect(view.keyId).toBe('audit-2026-12');
    expect(view.verified).toBe(true);
    expect(view.document.scopeKey).toBe('tenant:tenant-a');
    expect(view.document.events.map((event) => event.action)).toEqual([
      'ticket.updated',
      'ticket.assigned',
    ]);
    expect(view.document.chain.lastSeq).toBe('2');
    expect(view.document.window).toEqual({
      floorSeq: '1',
      firstSeq: '1',
      lastSeq: '2',
      truncated: false,
    });
    expect(verifyAuditExport(view.document, view.signature, PUBLIC_PEM)).toBe(
      true,
    );

    const stored = prisma.auditExportArtifact.create.mock.calls[0][0].data;
    expect(stored).toMatchObject({
      tenantId: 'tenant-a',
      scopeKey: 'tenant:tenant-a',
      keyId: 'audit-2026-12',
      signature: view.signature,
      eventCount: 2,
      requestedBy: 'sub-123',
      requestId: 'req-1',
    });
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(
      7 * 24 * 60 * 60 * 1000,
    );
    expect(prisma.auditSigningKey.create).toHaveBeenCalledWith({
      data: {
        keyId: 'audit-2026-12',
        algorithm: 'ed25519',
        publicKey: expect.stringContaining('BEGIN PUBLIC KEY'),
      },
    });
  });

  it('marks a window that hit the cap and never reads another tenant', async () => {
    const service = build(prisma);

    const view = await service.create(
      'tenant-a',
      { limit: 1 },
      'sub-123',
      null,
    );

    expect(view.document.events.map((event) => event.action)).toEqual([
      'ticket.updated',
    ]);
    expect(view.document.window.truncated).toBe(true);
    expect(prisma.auditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2 }),
    );
    expect(prisma.auditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: 'tenant-a' }),
      }),
    );
  });

  it('fails closed without a signing key and writes nothing', async () => {
    vi.stubEnv('AUDIT_SIGNING_KEY', '');
    const service = build(prisma);

    await expect(
      service.create('tenant-a', { limit: 10 }, 'sub-123', null),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.auditExportArtifact.create).not.toHaveBeenCalled();
  });

  it('returns an unexpired artifact to its own tenant', async () => {
    const service = build(prisma);
    const created = await service.create(
      'tenant-a',
      { limit: 10 },
      'sub-123',
      null,
    );
    prisma.auditExportArtifact.findUnique.mockResolvedValue({
      id: 'export-1',
      tenantId: 'tenant-a',
      keyId: created.keyId,
      signature: created.signature,
      document: created.document,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const download = await service.download('tenant-a', 'export-1');

    expect(download.verified).toBe(true);
    expect(download.signature).toBe(created.signature);
  });

  it('refuses a foreign tenant with 403 before reading the artifact body', async () => {
    const service = build(prisma);
    prisma.auditExportArtifact.findUnique.mockResolvedValue({
      id: 'export-1',
      tenantId: 'tenant-a',
      keyId: 'audit-2026-12',
      signature: 'sig',
      document: {},
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      service.download('tenant-b', 'export-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('answers 410 for an artifact past its seven days', async () => {
    const service = build(prisma);
    prisma.auditExportArtifact.findUnique.mockResolvedValue({
      id: 'export-1',
      tenantId: 'tenant-a',
      keyId: 'audit-2026-12',
      signature: 'sig',
      document: {},
      expiresAt: new Date(Date.now() - 1_000),
    });

    await expect(
      service.download('tenant-a', 'export-1'),
    ).rejects.toBeInstanceOf(GoneException);
  });

  it('answers 404 for an id that names no artifact', async () => {
    const service = build(prisma);

    await expect(
      service.download('tenant-a', '1f0a2b3c-0000-4000-8000-000000000000'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('publishes the stored public keys with their algorithm', async () => {
    const service = build(prisma);

    const keys = await service.publicKeys();

    expect(keys).toEqual([
      {
        keyId: 'audit-2026-12',
        algorithm: 'ed25519',
        publicKey: PUBLIC_PEM,
      },
    ]);
  });
});
