/**
 * Guarded signed audit exports (T6.10; D-60, INV-08; D-107).
 *
 * The guard chain is the same as the audit reads: SupabaseAuthGuard answers 401,
 * PermissionsGuard answers 403 without `audit.export`, and the tenant scope
 * check refuses a tenant outside the caller's memberships. `audit.export` is
 * separate from `audit.read` (D-60), and D-65 keeps it out of both
 * administrator role maps until the owner records D-60, so this route refuses
 * even an enterprise administrator today: no copy of history leaves the
 * platform before the export policy is approved.
 *
 * The tenant is a query parameter, which is also how the guard resolves the
 * caller's role for the target tenant. The download route carries the artifact
 * id in the path; the service answers 403 for a foreign artifact, 410 after
 * seven days and 404 for an unknown id.
 */

import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { PermissionsGuard } from '../../common/security/permissions.guard.js';
import { RequirePermission } from '../../common/security/require-permission.decorator.js';
import type { AuthenticatedIdentity } from '../auth/auth.interface.js';
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard.js';
import { PERMISSIONS } from '../permissions/permission.codes.js';
import { TenantsService } from '../tenants/tenants.service.js';
import {
  AuditExportService,
  MAX_AUDIT_EXPORT_EVENTS,
  parseExportLimit,
  parseExportSeq,
  type AuditExportOptions,
} from './audit-export.service.js';

type AuthedRequest = Request & { user?: AuthenticatedIdentity };

/**
 * Read the optional bounds from the request body. Null means at least one value
 * is not something the route can honour, so it answers 400.
 */
export function parseExportRequest(body: unknown): AuditExportOptions | null {
  if (body !== undefined && body !== null && typeof body !== 'object') {
    return null;
  }
  const input = (body ?? {}) as Record<string, unknown>;

  const limit = parseExportLimit(input.limit);
  if (limit === null) {
    return null;
  }
  const fromSeq = parseExportSeq(input.fromSeq);
  const toSeq = parseExportSeq(input.toSeq);
  if (fromSeq === undefined || toSeq === undefined) {
    return null;
  }
  if (fromSeq !== null && toSeq !== null && fromSeq > toSeq) {
    return null;
  }
  return { limit, fromSeq, toSeq };
}

/** The correlation id of the request, when one is present. */
function requestIdOf(request: Request): string | null {
  const header = request.headers['x-request-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    ? value
    : null;
}

@Controller('audit')
@UseGuards(SupabaseAuthGuard, PermissionsGuard)
export class AuditExportController {
  constructor(
    private readonly exports: AuditExportService,
    private readonly tenants: TenantsService,
  ) {}

  @Post('exports')
  @RequirePermission(PERMISSIONS.AUDIT_EXPORT)
  async create(
    @Query('tenantId') tenantId: string | undefined,
    @Body() body: unknown,
    @Req() request: AuthedRequest,
  ) {
    await this.requireTenantScope(request, tenantId);
    const options = parseExportRequest(body);
    if (!options) {
      throw new BadRequestException(
        `limit must be a whole number from 1 to ${MAX_AUDIT_EXPORT_EVENTS}, and the sequence bounds must be whole numbers in order`,
      );
    }
    const identity = request.user as AuthenticatedIdentity;
    return this.exports.create(
      tenantId as string,
      options,
      identity.subject,
      requestIdOf(request),
    );
  }

  @Get('exports/:exportId')
  @RequirePermission(PERMISSIONS.AUDIT_EXPORT)
  async download(
    @Query('tenantId') tenantId: string | undefined,
    @Param('exportId') exportId: string,
    @Req() request: AuthedRequest,
  ) {
    await this.requireTenantScope(request, tenantId);
    return this.exports.download(tenantId as string, exportId);
  }

  @Get('signing-keys')
  @RequirePermission(PERMISSIONS.AUDIT_EXPORT)
  async signingKeys(
    @Query('tenantId') tenantId: string | undefined,
    @Req() request: AuthedRequest,
  ) {
    await this.requireTenantScope(request, tenantId);
    return { items: await this.exports.publicKeys() };
  }

  private async requireTenantScope(
    request: AuthedRequest,
    tenantId: string | undefined,
  ): Promise<void> {
    if (!tenantId) {
      throw new BadRequestException('tenantId query parameter is required');
    }
    const identity = request.user as AuthenticatedIdentity;
    const context = await this.tenants.resolveContext(
      identity.provider,
      identity.subject,
    );
    if (!context) {
      throw new ForbiddenException('No tenant context for this identity');
    }
    await this.tenants.requireTenantAccess(context.userId, tenantId);
  }
}
