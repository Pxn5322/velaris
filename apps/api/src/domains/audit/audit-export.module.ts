import { Module } from '@nestjs/common';
import { AuditModule } from './audit.module.js';
import { AuditExportController } from './audit-export.controller.js';
import { AuditExportService } from './audit-export.service.js';
import { AuditSigningService } from './audit-signing.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { PermissionsModule } from '../permissions/permissions.module.js';
import { TenantsModule } from '../tenants/tenants.module.js';

/**
 * Signed audit export module (T6.10; D-60, INV-08; D-107). It mirrors
 * AuditQueryModule: PermissionsModule imports AuditModule for the guard's own
 * audit writes, so this module imports both instead of creating a cycle.
 *
 * The signing key is read from the deployment environment when an export runs,
 * so this module has no startup requirement and a deployment without a key simply
 * answers 503 on the export route.
 */
@Module({
  imports: [AuditModule, PermissionsModule, AuthModule, TenantsModule],
  controllers: [AuditExportController],
  providers: [AuditExportService, AuditSigningService],
})
export class AuditExportModule {}
