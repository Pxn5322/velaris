/**
 * The database target a verification run prints (T6.10; D-96).
 *
 * A passing run said which scopes it checked but never which database it read.
 * The nightly job reaches the project through the Supavisor pooler while local
 * runs use the direct host (D-94), so the log could not tell an operator which
 * of the two a green run covered. The label names the host, the port and the
 * database, and never the user, the password or a query parameter, because a
 * job log is the last place a credential may appear.
 */

import { describe, expect, it } from 'vitest';
import { databaseTargetLabel } from './audit-database-target.js';

describe('databaseTargetLabel', () => {
  it('names the pooler host, port and database of the nightly secret', () => {
    expect(
      databaseTargetLabel(
        'postgresql://postgres.abcdefghij:pw-not-real@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=certs/supabase-root-2021.crt',
      ),
    ).toBe('aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres');
  });

  it('never prints the user, the password or a query parameter', () => {
    const label = databaseTargetLabel(
      'postgresql://operator:sup3r-s3cret@db.instance.supabase.co:5432/velaris?sslmode=verify-full&sslrootcert=certs/supabase-root-2021.crt',
    );

    expect(label).toBe('db.instance.supabase.co:5432/velaris');
    expect(label).not.toContain('operator');
    expect(label).not.toContain('sup3r-s3cret');
    expect(label).not.toContain('sslmode');
  });

  it('leaves out a port that the URL does not name', () => {
    expect(databaseTargetLabel('postgres://user:pw@db.internal/velaris')).toBe(
      'db.internal/velaris',
    );
  });

  it('prints the host alone when the URL names no database', () => {
    expect(databaseTargetLabel('postgres://user:pw@db.internal:5432')).toBe(
      'db.internal:5432',
    );
  });

  it('prints a placeholder instead of throwing on an unparsable URL', () => {
    // The job must fail on the connection, not while describing it.
    expect(databaseTargetLabel('not a database url')).toBe(
      '(unparsed DATABASE_URL)',
    );
    expect(databaseTargetLabel('postgresql:///velaris')).toBe(
      '(unparsed DATABASE_URL)',
    );
  });
});
