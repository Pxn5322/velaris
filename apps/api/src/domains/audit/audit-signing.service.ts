/**
 * Audit signing keys for the export route (T6.10; D-60, INV-08; D-107).
 *
 * `activeKey` reads the deployment environment on every call, so a rotated key
 * takes effect without a restart decision hidden in a module. `register` writes
 * the public half once: the migration refuses a second write to the same row,
 * so a retried export cannot rewrite a published key.
 *
 * The private key is never logged, stored or returned by this service. A caller
 * that needs it gets it from `activeKey` in the same process that signs, and
 * the database only ever sees the public key.
 */

import { Inject, Injectable } from '@nestjs/common';
import {
  PRISMA_SERVICE,
  type PrismaService,
} from '../../infrastructure/prisma/prisma.service.js';
import {
  AUDIT_SIGNING_ALGORITHM,
  loadSigningKey,
  type AuditSigningKey,
} from './audit-signing.js';

export interface PublishedSigningKey {
  keyId: string;
  algorithm: string;
  publicKey: string;
}

@Injectable()
export class AuditSigningService {
  constructor(@Inject(PRISMA_SERVICE) private readonly prisma: PrismaService) {}

  /** The key this process signs with, or null when the export must refuse. */
  activeKey(): AuditSigningKey | null {
    return loadSigningKey();
  }

  /**
   * Publish the public half of `key`. A row that already exists is the same
   * key published again, which is not an error; anything else is.
   */
  async register(key: AuditSigningKey): Promise<void> {
    try {
      await this.prisma.auditSigningKey.create({
        data: {
          keyId: key.keyId,
          algorithm: AUDIT_SIGNING_ALGORITHM,
          publicKey: key.publicKeyPem,
        },
      });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') {
        throw error;
      }
    }
  }

  /** Every published key, newest first, so a verifier can pick by key id. */
  async publicKeys(): Promise<PublishedSigningKey[]> {
    const rows = await this.prisma.auditSigningKey.findMany({
      orderBy: { createdAt: 'desc' },
      select: { keyId: true, algorithm: true, publicKey: true },
    });
    return rows.map((row) => ({
      keyId: row.keyId,
      algorithm: row.algorithm,
      publicKey: row.publicKey,
    }));
  }

  /** The published public key for one id, or null when it was never published. */
  async publicKeyFor(keyId: string): Promise<string | null> {
    const row = await this.prisma.auditSigningKey.findUnique({
      where: { keyId },
      select: { publicKey: true },
    });
    return row?.publicKey ?? null;
  }
}
