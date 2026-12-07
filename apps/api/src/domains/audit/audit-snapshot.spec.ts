/**
 * INV-05: actor labels survive a rename, a role change and a user deletion
 * (T6.10; D-60).
 *
 * The write path resolves the labels once and stores them on the row. The read
 * view must then prefer that stored copy for every field, even after the live
 * user row changed or disappeared. These cases run the real `AuditService`
 * write into an in-memory store and the real `AuditQueryService` read from it,
 * so a fallback to the live row is visible as a changed label.
 *
 * The zero-role case is the one a naive fallback gets wrong: an empty stored
 * role list is a fact ("this actor held no role"), not a missing value, so a
 * role granted later must not appear in the old row.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../infrastructure/prisma/prisma.service.js';
import { AuditQueryService } from './audit-query.service.js';
import { AuditService } from './audit.service.js';

const TENANT = 'tenant-a';
const ACTOR_SUBJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface ActorRow {
  id: string;
  externalSubject: string;
  displayName: string;
  emailNormalized: string;
  memberships: Array<{
    id: string;
    tenantId: string;
    roles: Array<{ role: { name: string } }>;
  }>;
}

function membership(roleNames: string[]) {
  return {
    id: 'membership-a',
    tenantId: TENANT,
    roles: roleNames.map((name) => ({ role: { name } })),
  };
}

function buildStore(actor: ActorRow | null) {
  const events: Array<Record<string, unknown>> = [];
  const heads = new Map<string, { lastSeq: bigint; lastHash: string | null }>();
  let live = actor;

  const auditEvent = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      events.push(data);
      return data;
    }),
    findMany: vi.fn(async ({ where }: { where: { tenantId?: string } }) =>
      events.filter(
        (row) =>
          where.tenantId === undefined || row.tenantId === where.tenantId,
      ),
    ),
  };

  const user = {
    findUnique: vi.fn(
      async ({
        where,
      }: {
        where: {
          provider_externalSubject: {
            provider: string;
            externalSubject: string;
          };
        };
      }) => {
        const key = where.provider_externalSubject;
        return live &&
          key.provider === 'supabase' &&
          live.externalSubject === key.externalSubject
          ? live
          : null;
      },
    ),
    findMany: vi.fn(
      async ({ where }: { where: { externalSubject: { in: string[] } } }) =>
        live && where.externalSubject.in.includes(live.externalSubject)
          ? [live]
          : [],
    ),
  };

  const empty = () => vi.fn().mockResolvedValue([]);
  const prisma = {
    auditEvent,
    user,
    tenantMembership: { findMany: empty() },
    tenant: { findMany: empty() },
    role: { findMany: empty() },
    ticket: { findMany: empty() },
    conversation: { findMany: empty() },
    message: { findMany: empty() },
    aiAgent: { findMany: empty() },
    aiModelProvider: { findMany: empty() },
    integrationEndpoint: { findMany: empty() },
    knowledgeSource: { findMany: empty() },
    aiTrace: { findMany: empty() },
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        if (/audit_reserve_chain_seq/.test(sql)) {
          const scope = String(values[0]);
          const current = heads.get(scope);
          const head = current
            ? { lastSeq: current.lastSeq + 1n, lastHash: current.lastHash }
            : { lastSeq: 1n, lastHash: null };
          heads.set(scope, head);
          return [{ reserved_seq: head.lastSeq, reserved_hash: head.lastHash }];
        }
        if (/audit_seal_chain_seq/.test(sql)) {
          const [scope, seq, hash] = values as [string, bigint, string];
          const head = heads.get(scope);
          if (head && head.lastSeq === BigInt(seq)) {
            heads.set(scope, { lastSeq: head.lastSeq, lastHash: hash });
            return [{ updated: 1 }];
          }
          return [{ updated: 0 }];
        }
        return [];
      },
    ),
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(
    (work: (tx: unknown) => Promise<unknown>) => work(prisma),
  );

  return {
    prisma: prisma as unknown as PrismaService,
    events,
    setActor(next: ActorRow | null) {
      live = next;
    },
  };
}

describe('INV-05 actor snapshots', () => {
  let store: ReturnType<typeof buildStore>;
  let audit: AuditService;
  let query: AuditQueryService;

  beforeEach(() => {
    store = buildStore({
      id: 'user-1',
      externalSubject: ACTOR_SUBJECT,
      displayName: 'Ada Lovelace',
      emailNormalized: 'ada@acme.test',
      memberships: [membership(['Support Agent'])],
    });
    audit = new AuditService(store.prisma);
    query = new AuditQueryService(store.prisma);
  });

  async function record() {
    await audit.record({
      action: 'ticket.updated',
      resourceType: 'ticket',
      tenantId: TENANT,
      actorId: ACTOR_SUBJECT,
    });
  }

  it('keeps the name and email after a rename', async () => {
    await record();
    store.setActor({
      id: 'user-1',
      externalSubject: ACTOR_SUBJECT,
      displayName: 'Ada Byron',
      emailNormalized: 'ada.byron@acme.test',
      memberships: [membership(['Support Agent'])],
    });

    const page = await query.listEvents(TENANT, { limit: 10 });

    expect(page.items[0]).toMatchObject({
      actorName: 'Ada Lovelace',
      actorEmail: 'ada@acme.test',
      actorRoles: ['Support Agent'],
    });
  });

  it('keeps the roles after a role change, including an empty role list', async () => {
    store.setActor({
      id: 'user-1',
      externalSubject: ACTOR_SUBJECT,
      displayName: 'Ada Lovelace',
      emailNormalized: 'ada@acme.test',
      memberships: [membership([])],
    });
    await record();
    store.setActor({
      id: 'user-1',
      externalSubject: ACTOR_SUBJECT,
      displayName: 'Ada Lovelace',
      emailNormalized: 'ada@acme.test',
      memberships: [membership(['Tenant Administrator'])],
    });

    const page = await query.listEvents(TENANT, { limit: 10 });

    // The row was written when the actor held no role. A role granted later
    // must not rewrite that fact.
    expect(page.items[0]?.actorRoles).toEqual([]);
  });

  it('keeps the labels after the user row is deleted', async () => {
    await record();
    store.setActor(null);

    const page = await query.listEvents(TENANT, { limit: 10 });

    expect(page.items[0]).toMatchObject({
      actorName: 'Ada Lovelace',
      actorEmail: 'ada@acme.test',
      actorRoles: ['Support Agent'],
    });
  });

  it('wires the live read-back through the built services', () => {
    const probe = fileURLToPath(
      new URL(
        '../../../../../scripts/probe-audit-identity.mjs',
        import.meta.url,
      ),
    );
    const pkg = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../../../../package.json', import.meta.url)),
        'utf8',
      ),
    ) as { scripts: Record<string, string> };

    expect(existsSync(probe)).toBe(true);
    expect(pkg.scripts['audit:identity-probe']).toContain(
      'scripts/probe-audit-identity.mjs',
    );
    const source = readFileSync(probe, 'utf8');
    expect(source).toMatch(/dist\/domains\/audit\/audit\.service\.js/);
    expect(source).toMatch(/dist\/domains\/audit\/audit-query\.service\.js/);
    expect(source).toMatch(/requireTenantAccess/);
    expect(source).toMatch(/Rollback/);
  });

  it('covers the rename, the role change, the deletion and the foreign tenant', () => {
    const source = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../scripts/probe-audit-identity.mjs',
          import.meta.url,
        ),
      ),
      'utf8',
    );

    expect(source).toMatch(/displayName: RENAMED/);
    expect(source).toMatch(/membershipRole\.deleteMany/);
    expect(source).toMatch(/user\.delete/);
    expect(source).toMatch(/audit\.snapshot_probe/);
    expect(source).toMatch(/audit\.tenant_probe/);
    expect(source).toMatch(
      /check\('foreign tenant refusal', evidence\.refused, 403\)/,
    );
  });

  it('falls back to the live row only when the row stores no snapshot', async () => {
    store.events.push({
      id: 'legacy-1',
      tenantId: TENANT,
      actorId: ACTOR_SUBJECT,
      actorSnapshot: null,
      action: 'ticket.created',
      resourceType: 'ticket',
      resourceId: null,
      metadataJson: null,
      requestId: null,
      createdAt: new Date('2026-11-01T09:00:00.000Z'),
    });
    store.setActor({
      id: 'user-1',
      externalSubject: ACTOR_SUBJECT,
      displayName: 'Ada Byron',
      emailNormalized: 'ada.byron@acme.test',
      memberships: [membership(['Support Agent'])],
    });

    const page = await query.listEvents(TENANT, { limit: 10 });

    expect(page.items[0]).toMatchObject({
      actorName: 'Ada Byron',
      actorEmail: 'ada.byron@acme.test',
    });
  });
});
