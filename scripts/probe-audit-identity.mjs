#!/usr/bin/env node
/**
 * Live actor-snapshot and tenant-scope read-back (T6.10; INV-05, INV-06; D-60).
 *
 * The unit spec proves the read view prefers the stored snapshot. This probe
 * proves the same thing against the development database through the built
 * services: `AuditService.record` writes one row for a tenant, and
 * `AuditQueryService.listEvents` reads it back after the live user is renamed,
 * has its role changed and is deleted. It then seeds a second tenant with its
 * own chain and shows the service pages each tenant separately while the tenant
 * guard refuses the first tenant's user for the second.
 *
 * It also seeds a user row of another identity provider with the same external
 * subject before the supabase row, so the subject names two candidates and only
 * a provider-scoped lookup can pick the supabase one (D-106). The sealed row's
 * stored snapshot is then read back and must name the supabase user.
 *
 * Run `npm run build:api` first: the probe imports the compiled services, so it
 * exercises the code the API runs. Every row it writes is rolled back; nothing
 * is kept and no secret is printed.
 *
 * Usage:
 *   npm run audit:identity-probe
 *
 * Required environment: APP_DATABASE_URL (fallback DATABASE_URL).
 *
 * Exit codes: 0 = every expectation held and the rollback left nothing,
 * 1 = an expectation failed or the database could not be read, 2 = no
 * connection URL is configured.
 */

import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { AuditService } from '../apps/api/dist/domains/audit/audit.service.js';
import { AuditQueryService } from '../apps/api/dist/domains/audit/audit-query.service.js';
import { TenantsService } from '../apps/api/dist/domains/tenants/tenants.service.js';

const PROBE = 'audit-identity-probe';
const SOURCE = process.env.APP_DATABASE_URL
  ? 'APP_DATABASE_URL'
  : process.env.DATABASE_URL
    ? 'DATABASE_URL'
    : null;
const ROLE_NAME = 'Probe Snapshot Role';
const ROLE_NAME_2 = 'Probe Later Role';
const RENAMED = 'Grace Hopper';

/** Carries the evidence out of the rolled-back transaction. */
class Rollback extends Error {
  constructor(evidence) {
    super('rollback probe');
    this.evidence = evidence;
  }
}

function clientFor(connectionString) {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
}

/**
 * `AuditService.record` opens its own `$transaction`; inside the probe's
 * transaction that call must reuse the same client instead of opening a second
 * one, or the write would not roll back with the rest.
 */
function insideTransaction(tx) {
  return new Proxy(tx, {
    get(target, property) {
      if (property === '$transaction') {
        return (work) => work(target);
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function main() {
  if (!SOURCE) {
    console.error(`${PROBE}: APP_DATABASE_URL or DATABASE_URL is required`);
    process.exitCode = 2;
    return;
  }
  const prisma = clientFor(process.env[SOURCE]);
  const failures = [];
  const check = (label, actual, expected) => {
    const left = JSON.stringify(actual);
    const right = JSON.stringify(expected);
    if (left !== right) {
      failures.push(`${label}: expected ${right}, got ${left}`);
    }
  };

  try {
    const [account] = await prisma.$queryRawUnsafe(
      'SELECT current_user AS "role"',
    );
    console.log(`${PROBE}: connected as ${account.role} (${SOURCE})`);

    const evidence = await (async () => {
      try {
        const result = await prisma.$transaction(
          async (tx) => {
            const orgId = randomUUID();
            const tenantA = randomUUID();
            const tenantB = randomUUID();
            const userId = randomUUID();
            const otherUserId = randomUUID();
            const subject = randomUUID();
            const membershipId = randomUUID();
            const roleA = randomUUID();
            const roleB = randomUUID();

            await tx.enterpriseOrganization.create({
              data: { id: orgId, name: `Probe org ${orgId.slice(0, 8)}` },
            });
            await tx.tenant.create({
              data: {
                id: tenantA,
                enterpriseOrganizationId: orgId,
                name: 'Probe tenant A',
                slug: `probe-a-${tenantA.slice(0, 8)}`,
              },
            });
            await tx.tenant.create({
              data: {
                id: tenantB,
                enterpriseOrganizationId: orgId,
                name: 'Probe tenant B',
                slug: `probe-b-${tenantB.slice(0, 8)}`,
              },
            });
            // The other provider is written first on purpose: a lookup by the
            // subject alone has two candidates from here on (D-106).
            await tx.user.create({
              data: {
                id: otherUserId,
                provider: 'github',
                externalSubject: subject,
                emailNormalized: 'other@probe.test',
                displayName: 'Other Provider',
              },
            });
            await tx.user.create({
              data: {
                id: userId,
                provider: 'supabase',
                externalSubject: subject,
                emailNormalized: 'ada@probe.test',
                displayName: 'Ada Probe',
              },
            });
            await tx.role.create({
              data: {
                id: roleA,
                tenantId: tenantA,
                code: 'probe-snapshot',
                name: ROLE_NAME,
                systemManaged: false,
              },
            });
            await tx.role.create({
              data: {
                id: roleB,
                tenantId: tenantA,
                code: 'probe-later',
                name: ROLE_NAME_2,
                systemManaged: false,
              },
            });
            await tx.tenantMembership.create({
              data: { id: membershipId, tenantId: tenantA, userId },
            });
            await tx.membershipRole.create({
              data: { membershipId, roleId: roleA },
            });

            const scoped = insideTransaction(tx);
            const audit = new AuditService(scoped);
            const query = new AuditQueryService(tx);
            const tenants = new TenantsService(scoped);

            await audit.record({
              action: 'audit.snapshot_probe',
              resourceType: 'audit_role',
              resourceId: roleA,
              tenantId: tenantA,
              actorId: subject,
            });
            await audit.record({
              action: 'audit.tenant_probe',
              resourceType: 'audit_tenant',
              resourceId: tenantB,
              tenantId: tenantB,
            });

            const initial = await query.listEvents(tenantA, { limit: 10 });
            const initialRow = initial.items[0];
            // The write's own evidence: the sealed row, and the number of user
            // rows that answer the bare subject.
            const sealed = await tx.auditEvent.findFirst({
              where: { action: 'audit.snapshot_probe', tenantId: tenantA },
              select: { actorSnapshot: true },
            });
            const subjectRows = await tx.user.count({
              where: { externalSubject: subject },
            });

            await tx.user.update({
              where: { id: userId },
              data: {
                displayName: RENAMED,
                emailNormalized: 'grace@probe.test',
              },
            });
            const renamed = await query.listEvents(tenantA, { limit: 10 });

            await tx.membershipRole.deleteMany({ where: { membershipId } });
            await tx.membershipRole.create({
              data: { membershipId, roleId: roleB },
            });
            const roleChanged = await query.listEvents(tenantA, {
              limit: 10,
            });

            // The tenant guard must refuse the second tenant while the user
            // still exists and holds a membership in the first.
            let refused = null;
            try {
              await tenants.requireTenantAccess(userId, tenantB);
            } catch (error) {
              refused = error?.getStatus?.() ?? error?.status ?? null;
            }
            const pageA = await query.listEvents(tenantA, { limit: 10 });
            const pageB = await query.listEvents(tenantB, { limit: 10 });

            await tx.tenantMembership.delete({ where: { id: membershipId } });
            await tx.user.delete({ where: { id: userId } });
            const afterDelete = await query.listEvents(tenantA, { limit: 10 });

            throw new Rollback({
              subjectRows,
              snapshot: sealed?.actorSnapshot ?? null,
              supabaseUserId: userId,
              otherUserId,
              initial: {
                name: initialRow?.actorName,
                email: initialRow?.actorEmail,
                roles: initialRow?.actorRoles,
              },
              renamed: {
                name: renamed.items[0]?.actorName,
                email: renamed.items[0]?.actorEmail,
                roles: renamed.items[0]?.actorRoles,
              },
              roleChanged: {
                name: roleChanged.items[0]?.actorName,
                email: roleChanged.items[0]?.actorEmail,
                roles: roleChanged.items[0]?.actorRoles,
              },
              afterDelete: {
                name: afterDelete.items[0]?.actorName,
                email: afterDelete.items[0]?.actorEmail,
                roles: afterDelete.items[0]?.actorRoles,
              },
              refused,
              tenantAPage: {
                rows: pageA.items.length,
                actions: pageA.items.map((row) => row.action),
              },
              tenantBPage: {
                rows: pageB.items.length,
                actions: pageB.items.map((row) => row.action),
              },
              subject,
            });
          },
          { timeout: 30000, maxWait: 10000 },
        );
        return result;
      } catch (error) {
        if (error instanceof Rollback) return error.evidence;
        throw error;
      }
    })();

    check('user rows sharing the subject', evidence.subjectRows, 2);
    check(
      'snapshot userId is the supabase row',
      evidence.snapshot?.userId,
      evidence.supabaseUserId,
    );
    check(
      'snapshot userId is not the other provider',
      evidence.snapshot?.userId === evidence.otherUserId,
      false,
    );
    check('snapshot name', evidence.snapshot?.displayName, 'Ada Probe');
    check('snapshot email', evidence.snapshot?.email, 'ada@probe.test');
    check('initial name', evidence.initial.name, 'Ada Probe');
    check('initial email', evidence.initial.email, 'ada@probe.test');
    check('initial roles', evidence.initial.roles, [ROLE_NAME]);
    check('after rename name', evidence.renamed.name, 'Ada Probe');
    check('after rename email', evidence.renamed.email, 'ada@probe.test');
    check('after role change roles', evidence.roleChanged.roles, [ROLE_NAME]);
    check('after deletion name', evidence.afterDelete.name, 'Ada Probe');
    check('after deletion email', evidence.afterDelete.email, 'ada@probe.test');
    check('after deletion roles', evidence.afterDelete.roles, [ROLE_NAME]);
    check('foreign tenant refusal', evidence.refused, 403);
    check('tenant A page rows', evidence.tenantAPage.rows, 1);
    check('tenant A page actions', evidence.tenantAPage.actions, [
      'audit.snapshot_probe',
    ]);
    check('tenant B page rows', evidence.tenantBPage.rows, 1);
    check('tenant B page actions', evidence.tenantBPage.actions, [
      'audit.tenant_probe',
    ]);

    console.log(
      `${PROBE}: row written as Ada Probe / ada@probe.test / ["${ROLE_NAME}"]`,
    );
    console.log(
      `${PROBE}: rename and role change kept ${JSON.stringify(evidence.renamed.name)} / ${JSON.stringify(evidence.renamed.email)} / ${JSON.stringify(evidence.roleChanged.roles)}`,
    );
    console.log(
      `${PROBE}: deletion kept ${JSON.stringify(evidence.afterDelete.name)} / ${JSON.stringify(evidence.afterDelete.email)} / ${JSON.stringify(evidence.afterDelete.roles)}`,
    );
    console.log(
      `${PROBE}: ${evidence.subjectRows} user rows shared the subject; the sealed snapshot names ${JSON.stringify(evidence.snapshot?.displayName)} / ${JSON.stringify(evidence.snapshot?.email)} / userId ${evidence.snapshot?.userId === evidence.supabaseUserId ? 'the supabase row' : 'NOT the supabase row'}`,
    );
    console.log(
      `${PROBE}: tenant guard refused the foreign tenant with status ${evidence.refused}`,
    );
    console.log(
      `${PROBE}: tenant A read ${evidence.tenantAPage.actions.join(',')}; tenant B read ${evidence.tenantBPage.actions.join(',')}`,
    );
    console.log(`${PROBE}: transaction rolled back; no tenant, user or row left`);

    if (failures.length > 0) {
      for (const failure of failures) {
        console.error(`${PROBE}: FAIL - ${failure}`);
      }
      console.error(
        `${PROBE}: FAIL - ${failures.length} expectation(s) did not hold; nothing was kept`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `${PROBE}: PASS - actor labels survived a rename, a role change and a deletion, the snapshot named the supabase row while another provider held the same subject, the tenant guard refused the other tenant, and each read stayed in its own scope`,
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
