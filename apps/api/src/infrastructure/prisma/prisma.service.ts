/**
 * Database access for apps/api (D-02: Supabase PostgreSQL with Prisma).
 *
 * Prisma 7 requires a driver adapter at construction. The connection string
 * comes from APP_DATABASE_URL, the least-privilege application role migration
 * 0032 adds (D-103); DATABASE_URL is the fallback for a worker or environment
 * that has not set the role yet (docs/SETUP_GUIDE.md section 4). Connection is
 * lazy: the client connects on the first query, so the application boots
 * without a database configured and fails clearly at query time instead.
 */

import { OnApplicationShutdown, Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

/**
 * Injection token for PrismaService. Consumers inject this token instead of
 * relying on emitDecoratorMetadata: the metadata form makes the test
 * transformer emit an untestable `typeof X === 'undefined'` interop guard,
 * and an explicit token never depends on decorator metadata at all.
 */
export const PRISMA_SERVICE = 'PRISMA_SERVICE';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnApplicationShutdown
{
  constructor() {
    super({
      adapter: new PrismaPg({
        connectionString:
          process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL,
      }),
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
