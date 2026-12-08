/**
 * Ed25519 signing for audit exports (T6.10; D-60, INV-08; D-107).
 *
 * An export is a canonical JSON document plus a detached Ed25519 signature.
 * The private key never enters the database: the deployment supplies it, and
 * only the key id and the public key are stored, so an artifact can still be
 * verified after the key rotates. A missing, unparsable or unnamed key is not a
 * degraded mode: the export refuses to run, because an unsigned artifact that
 * looks signed is worse than no artifact.
 */

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_EXPORT_TTL_DAYS,
  AUDIT_SIGNING_ALGORITHM,
  exportExpiry,
  loadSigningKey,
  publicKeyPemFrom,
  signAuditExport,
  signingPayload,
  verifyAuditExport,
  type AuditExportDocument,
} from './audit-signing.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey
  .export({ type: 'pkcs8', format: 'pem' })
  .toString();
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function document(overrides: Partial<AuditExportDocument> = {}) {
  const value: AuditExportDocument = {
    version: 1,
    algorithm: 'ed25519',
    keyId: 'audit-2026-12',
    exportedAt: '2026-12-08T02:00:00.000Z',
    tenantId: 'tenant-a',
    scopeKey: 'tenant:tenant-a',
    events: [
      {
        id: 'event-1',
        seq: '1',
        hash: 'a'.repeat(64),
        action: 'ticket.updated',
        resourceType: 'ticket',
        resourceId: 'ticket-1',
        actorId: 'user-1',
        actorSnapshot: { displayName: 'Ada Probe', roles: ['R-agent'] },
        requestId: 'req-1',
        createdAt: '2026-12-08T01:00:00.000Z',
        metadata: { status: 'RESOLVED' },
      },
    ],
    window: { floorSeq: '1', firstSeq: '1', lastSeq: '1', truncated: false },
    chain: { lastSeq: '1', lastHash: 'a'.repeat(64), floorSeq: '1' },
  };
  return { ...value, ...overrides };
}

describe('audit export signing (INV-08)', () => {
  it('keeps the D-60 constants in one place', () => {
    expect(AUDIT_SIGNING_ALGORITHM).toBe('ed25519');
    expect(AUDIT_EXPORT_TTL_DAYS).toBe(7);
  });

  it('signs a document and verifies it with the published public key', () => {
    const body = document();
    const signature = signAuditExport(body, PRIVATE_PEM);

    expect(signature).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(verifyAuditExport(body, signature, PUBLIC_PEM)).toBe(true);
  });

  it('refuses a document whose content changed after signing', () => {
    const body = document();
    const signature = signAuditExport(body, PRIVATE_PEM);
    const tampered = document({
      events: [{ ...body.events[0], action: 'ticket.deleted' }],
    });

    expect(verifyAuditExport(tampered, signature, PUBLIC_PEM)).toBe(false);
  });

  it('refuses a signature made by another key and a mangled signature', () => {
    const body = document();
    const other = generateKeyPairSync('ed25519');
    const otherSignature = signAuditExport(
      body,
      other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );

    expect(verifyAuditExport(body, otherSignature, PUBLIC_PEM)).toBe(false);
    expect(verifyAuditExport(body, 'not-a-signature', PUBLIC_PEM)).toBe(false);
  });

  it('signs the canonical form, so key order cannot fork the bytes', () => {
    const left = document();
    const right = document();
    // Same content, different insertion order on the copied event object.
    right.events = [
      {
        metadata: { status: 'RESOLVED' },
        createdAt: '2026-12-08T01:00:00.000Z',
        requestId: 'req-1',
        actorSnapshot: { roles: ['R-agent'], displayName: 'Ada Probe' },
        actorId: 'user-1',
        resourceId: 'ticket-1',
        resourceType: 'ticket',
        action: 'ticket.updated',
        hash: 'a'.repeat(64),
        seq: '1',
        id: 'event-1',
      },
    ];

    expect(signingPayload(left)).toBe(signingPayload(right));
    expect(
      verifyAuditExport(right, signAuditExport(left, PRIVATE_PEM), PUBLIC_PEM),
    ).toBe(true);
  });

  it('derives the SPKI public key from the private key', () => {
    const derived = publicKeyPemFrom(PRIVATE_PEM);

    expect(derived).toContain('BEGIN PUBLIC KEY');
    expect(
      verifyAuditExport(
        document(),
        signAuditExport(document(), PRIVATE_PEM),
        derived as string,
      ),
    ).toBe(true);
  });

  it('reads a key and its id from the environment, accepting escaped newlines', () => {
    const key = loadSigningKey({
      AUDIT_SIGNING_KEY: PRIVATE_PEM.replace(/\n/g, '\\n'),
      AUDIT_SIGNING_KEY_ID: 'audit-2026-12',
    });

    expect(key?.keyId).toBe('audit-2026-12');
    expect(key?.publicKeyPem).toContain('BEGIN PUBLIC KEY');
  });

  it('fails closed without a key, without an id, or with an unparsable key', () => {
    expect(loadSigningKey({})).toBeNull();
    expect(loadSigningKey({ AUDIT_SIGNING_KEY: PRIVATE_PEM })).toBeNull();
    expect(
      loadSigningKey({ AUDIT_SIGNING_KEY_ID: 'audit-2026-12' }),
    ).toBeNull();
    expect(
      loadSigningKey({
        AUDIT_SIGNING_KEY: 'not a pem',
        AUDIT_SIGNING_KEY_ID: 'audit-2026-12',
      }),
    ).toBeNull();
  });

  it('refuses a key id that is blank, too long or carries separators', () => {
    for (const keyId of [
      '',
      ' ',
      'a'.repeat(65),
      'audit/2026',
      'audit key',
      'audit:1',
    ]) {
      expect(
        loadSigningKey({
          AUDIT_SIGNING_KEY: PRIVATE_PEM,
          AUDIT_SIGNING_KEY_ID: keyId,
        }),
      ).toBeNull();
    }
  });

  it('expires an artifact exactly seven days after it was written', () => {
    const createdAt = new Date('2026-12-08T02:00:00.000Z');

    expect(exportExpiry(createdAt).toISOString()).toBe(
      '2026-12-15T02:00:00.000Z',
    );
  });
});
