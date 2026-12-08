/**
 * Guarded audit export routes (T6.10; D-60, INV-08; D-107).
 *
 * INV-08 asks for four answers from the API: 403 without `audit.export`, 403
 * for a foreign tenant, 410 for an expired artifact and a signature that
 * verifies against the published key. D-65 keeps `audit.export` out of both
 * administrator role maps until D-60 is Recorded, so the first block runs the
 * real policy and the route denies an enterprise administrator who does hold
 * `audit.read`: reading history and taking a copy of it stay separate powers.
 *
 * The second block grants the code through a stub policy so the status mapping
 * behind the guard can run. The grant stands in for the D-60 assignment that
 * does not exist yet; the policy itself is not stubbed in the first block.
 */

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AUTH_ACCOUNT_TEST_PROVIDER } from '../../../test/auth-account.stub.js';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionsGuard } from '../../common/security/permissions.guard.js';
import {
  PRISMA_SERVICE,
  type PrismaService,
} from '../../infrastructure/prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { SupabaseTokenVerifier } from '../auth/supabase-token-verifier.service.js';
import { AuthorizationService } from '../permissions/authorization.service.js';
import type { CanonicalRole } from '../permissions/permission.codes.js';
import { PERMISSIONS } from '../permissions/permission.codes.js';
import {
  ROLE_RESOLVER,
  type RoleResolver,
} from '../permissions/role-resolver.js';
import { TenantsService } from '../tenants/tenants.service.js';
import { AuditExportController } from './audit-export.controller.js';
import { AuditExportService } from './audit-export.service.js';
import { AuditSigningService } from './audit-signing.service.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const EXPORT_ID = '1f0a2b3c-4444-4000-8000-000000000001';

const USER_ROW = {
  id: 'user-1',
  provider: 'supabase',
  externalSubject: 'sub-123',
  status: 'ACTIVE',
  memberships: [
    {
      id: 'membership-1',
      tenantId: 'tenant-a',
      userId: 'user-1',
      status: 'ACTIVE',
      tenant: {
        id: 'tenant-a',
        slug: 'acme',
        name: 'Acme',
        status: 'ACTIVE',
      },
    },
  ],
};

const CHAIN_ROW = {
  scopeKey: 'tenant:tenant-a',
  lastSeq: 1n,
  lastHash: 'a'.repeat(64),
  floorSeq: 1n,
};

const EVENT_ROW = {
  id: 'event-1',
  tenantId: 'tenant-a',
  scopeKey: 'tenant:tenant-a',
  actorId: 'user-1',
  actorSnapshot: { displayName: 'Ada Probe', roles: ['R-agent'] },
  snapshotVersion: 1,
  action: 'ticket.updated',
  resourceType: 'ticket',
  resourceId: 'ticket-1',
  metadataJson: {},
  requestId: 'req-1',
  chainSeq: 1n,
  prevHash: null,
  eventHash: 'a'.repeat(64),
  createdAt: new Date('2026-12-08T01:00:00.000Z'),
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function prismaFake() {
  return {
    user: { findUnique: vi.fn().mockResolvedValue(USER_ROW) },
    auditChain: { findUnique: vi.fn().mockResolvedValue(CHAIN_ROW) },
    auditEvent: { findMany: vi.fn().mockResolvedValue([EVENT_ROW]) },
    auditSigningKey: {
      create: vi.fn().mockResolvedValue({}),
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
            id: EXPORT_ID,
          }),
        ),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  };
}

async function createApp(options: {
  role: () => CanonicalRole | null;
  prisma: ReturnType<typeof prismaFake>;
  grantExport: boolean;
}): Promise<INestApplication<App>> {
  const resolver: RoleResolver = { resolveRole: async () => options.role() };
  const moduleRef = await Test.createTestingModule({
    controllers: [AuditExportController],
    providers: [
      AuditExportService,
      AuditSigningService,
      AuthorizationService,
      SupabaseAuthGuard,
      AUTH_ACCOUNT_TEST_PROVIDER,
      SupabaseTokenVerifier,
      PermissionsGuard,
      { provide: PRISMA_SERVICE, useValue: options.prisma },
      {
        provide: AuditService,
        useValue: { record: vi.fn().mockResolvedValue(undefined) },
      },
      { provide: ROLE_RESOLVER, useValue: resolver },
      {
        provide: TenantsService,
        useValue: new TenantsService({
          user: { findUnique: options.prisma.user.findUnique },
        } as unknown as PrismaService),
      },
    ],
  })
    .overrideProvider(AuthorizationService)
    .useValue(
      options.grantExport
        ? {
            permissionsFor: () => [PERMISSIONS.AUDIT_EXPORT],
            assertPermission: () => undefined,
            requireActiveTenant: () => undefined,
          }
        : new AuthorizationService(),
    )
    .compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

describe('Audit export routes under the real policy (INV-08)', () => {
  let app: INestApplication<App>;
  let prisma: ReturnType<typeof prismaFake>;
  let role: CanonicalRole | null;

  beforeEach(async () => {
    vi.stubEnv('SUPABASE_URL', 'https://project.supabase.co');
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test');
    vi.stubEnv('AUDIT_SIGNING_KEY', PRIVATE_PEM);
    vi.stubEnv('AUDIT_SIGNING_KEY_ID', 'audit-2026-12');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async () =>
          jsonResponse(200, { sub: 'sub-123', email: 'user@example.test' }),
        ),
    );
    role = null;
    prisma = prismaFake();
    app = await createApp({ role: () => role, prisma, grantExport: false });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('returns 401 without a credential', async () => {
    const res = await request(app.getHttpServer()).post(
      '/audit/exports?tenantId=tenant-a',
    );

    expect(res.status).toBe(401);
  });

  it('returns 403 for a reader who holds audit.read but not audit.export', async () => {
    role = 'R-enterprise-admin';

    const res = await request(app.getHttpServer())
      .post('/audit/exports?tenantId=tenant-a')
      .set('Authorization', 'Bearer valid-token');

    expect(res.status).toBe(403);
    expect(prisma.auditExportArtifact.create).not.toHaveBeenCalled();
    expect(prisma.auditEvent.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 for a customer and an agent', async () => {
    for (const named of ['R-customer', 'R-agent'] as const) {
      role = named;
      const res = await request(app.getHttpServer())
        .get(`/audit/exports/${EXPORT_ID}?tenantId=tenant-a`)
        .set('Authorization', 'Bearer valid-token');

      expect(res.status).toBe(403);
    }
    expect(prisma.auditExportArtifact.findUnique).not.toHaveBeenCalled();
  });
});

describe('Audit export status mapping behind the guard (INV-08)', () => {
  let app: INestApplication<App>;
  let prisma: ReturnType<typeof prismaFake>;

  beforeEach(async () => {
    vi.stubEnv('SUPABASE_URL', 'https://project.supabase.co');
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test');
    vi.stubEnv('AUDIT_SIGNING_KEY', PRIVATE_PEM);
    vi.stubEnv('AUDIT_SIGNING_KEY_ID', 'audit-2026-12');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async () =>
          jsonResponse(200, { sub: 'sub-123', email: 'user@example.test' }),
        ),
    );
    prisma = prismaFake();
    app = await createApp({
      role: () => 'R-tenant-admin',
      prisma,
      grantExport: true,
    });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('creates a signed artifact for the caller tenant', async () => {
    const res = await request(app.getHttpServer())
      .post('/audit/exports?tenantId=tenant-a')
      .set('Authorization', 'Bearer valid-token')
      .send({ limit: 50 });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: EXPORT_ID,
      keyId: 'audit-2026-12',
      algorithm: 'ed25519',
      verified: true,
    });
    expect(res.body.signature).toEqual(expect.any(String));
    expect(res.body.document.events).toHaveLength(1);
    expect(res.body.expiresAt).toEqual(expect.any(String));
  });

  it('answers 503 when the signing key is unavailable', async () => {
    vi.stubEnv('AUDIT_SIGNING_KEY', '');

    const res = await request(app.getHttpServer())
      .post('/audit/exports?tenantId=tenant-a')
      .set('Authorization', 'Bearer valid-token')
      .send({});

    expect(res.status).toBe(503);
    expect(prisma.auditExportArtifact.create).not.toHaveBeenCalled();
  });

  it('answers 410 for an expired artifact', async () => {
    prisma.auditExportArtifact.findUnique.mockResolvedValue({
      id: EXPORT_ID,
      tenantId: 'tenant-a',
      keyId: 'audit-2026-12',
      signature: 'sig',
      document: {},
      expiresAt: new Date(Date.now() - 1_000),
    });

    const res = await request(app.getHttpServer())
      .get(`/audit/exports/${EXPORT_ID}?tenantId=tenant-a`)
      .set('Authorization', 'Bearer valid-token');

    expect(res.status).toBe(410);
  });

  it('answers 403 for a foreign tenant artifact', async () => {
    prisma.auditExportArtifact.findUnique.mockResolvedValue({
      id: EXPORT_ID,
      tenantId: 'tenant-b',
      keyId: 'audit-2026-12',
      signature: 'sig',
      document: {},
      expiresAt: new Date(Date.now() + 60_000),
    });

    const res = await request(app.getHttpServer())
      .get(`/audit/exports/${EXPORT_ID}?tenantId=tenant-a`)
      .set('Authorization', 'Bearer valid-token');

    expect(res.status).toBe(403);
  });

  it('answers 403 for a tenant outside the memberships', async () => {
    const res = await request(app.getHttpServer())
      .post('/audit/exports?tenantId=tenant-b')
      .set('Authorization', 'Bearer valid-token')
      .send({});

    expect(res.status).toBe(403);
    expect(prisma.auditExportArtifact.create).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad export size and no tenant scope', async () => {
    const tooLarge = await request(app.getHttpServer())
      .post('/audit/exports?tenantId=tenant-a')
      .set('Authorization', 'Bearer valid-token')
      .send({ limit: 5001 });
    const missing = await request(app.getHttpServer())
      .post('/audit/exports')
      .set('Authorization', 'Bearer valid-token')
      .send({});

    expect(tooLarge.status).toBe(400);
    expect(missing.status).toBe(400);
    expect(prisma.auditExportArtifact.create).not.toHaveBeenCalled();
  });

  it('publishes the signing keys for verification', async () => {
    const res = await request(app.getHttpServer())
      .get('/audit/signing-keys?tenantId=tenant-a')
      .set('Authorization', 'Bearer valid-token');

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { keyId: 'audit-2026-12', algorithm: 'ed25519', publicKey: PUBLIC_PEM },
    ]);
  });
});
