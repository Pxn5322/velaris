/**
 * Ed25519 signing for audit exports (T6.10; D-60, INV-08; D-107).
 *
 * D-60 fixes the shape: the private key lives in the deployment secret store
 * and never enters the database, only the key id and the public key are stored,
 * and rotation adds a key instead of rewriting one. An export is the canonical
 * JSON body plus a detached Ed25519 signature over those exact bytes, so a
 * verifier needs the body, the signature and the published key and nothing
 * else.
 *
 * The canonical form is `canonicalJson` from `audit-chain.ts`, the same
 * function the chain hash uses: sorted object keys and kept array order, so two
 * exports of the same content sign the same bytes.
 *
 * A missing, unparsable or unnamed key is not a degraded mode. An artifact that
 * claims a signature it does not carry is worse than no artifact, so
 * `loadSigningKey` answers null and the caller refuses the export.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as signBytes,
  verify as verifyBytes,
} from 'node:crypto';
import { canonicalJson } from './audit-chain.js';

/** D-60 keeps an export for seven days. Migration 0034 enforces the ceiling. */
export const AUDIT_EXPORT_TTL_DAYS = 7;

/** Bump only with a documented decision: it changes the signed payload. */
export const AUDIT_EXPORT_VERSION = 1;

export const AUDIT_SIGNING_ALGORITHM = 'ed25519';

/** Key ids are short, opaque and safe in a header, a log line and a file name. */
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** One audit row as an export carries it: the stored content, never a join. */
export interface AuditExportEvent {
  id: string;
  /** Chain position as a decimal string, so JSON keeps every digit. */
  seq: string;
  hash: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  actorId: string | null;
  /** Immutable labels stored at the event (D-60), not the live user row. */
  actorSnapshot: unknown;
  requestId: string | null;
  createdAt: string;
  metadata: unknown;
}

/** The signed body of one export. */
export interface AuditExportDocument {
  version: number;
  algorithm: typeof AUDIT_SIGNING_ALGORITHM;
  keyId: string;
  exportedAt: string;
  tenantId: string;
  scopeKey: string;
  events: AuditExportEvent[];
  window: {
    /** Lowest retained sequence of the scope when the export ran. */
    floorSeq: string;
    firstSeq: string | null;
    lastSeq: string | null;
    /** True when the cap stopped the read, so older rows are not included. */
    truncated: boolean;
  };
  /** The stored chain head the export was taken against (D-60). */
  chain: {
    lastSeq: string;
    lastHash: string | null;
    floorSeq: string;
  };
}

/** A usable signing key: the caller's key id and both PEM forms. */
export interface AuditSigningKey {
  keyId: string;
  privateKeyPem: string;
  publicKeyPem: string;
}

/** Accept a literal PEM and the single-line form with `\n` escapes. */
function normalizePem(value: string): string {
  return value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
}

/** The SPKI public key for a PKCS#8 private key, or null when it is not one. */
export function publicKeyPemFrom(privateKeyPem: string): string | null {
  try {
    return createPublicKey(privateKeyPem)
      .export({ type: 'spki', format: 'pem' })
      .toString();
  } catch {
    return null;
  }
}

/**
 * Read `AUDIT_SIGNING_KEY` and `AUDIT_SIGNING_KEY_ID`. Null means the export
 * must refuse: no key, no id, a key that is not PKCS#8 Ed25519, or an id that
 * could not be published safely.
 */
export function loadSigningKey(
  env: NodeJS.ProcessEnv = process.env,
): AuditSigningKey | null {
  const rawKey = env.AUDIT_SIGNING_KEY?.trim();
  const keyId = env.AUDIT_SIGNING_KEY_ID?.trim();
  if (!rawKey || !keyId || !KEY_ID_PATTERN.test(keyId)) {
    return null;
  }
  const privateKeyPem = normalizePem(rawKey);
  try {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') {
      return null;
    }
  } catch {
    return null;
  }
  const publicKeyPem = publicKeyPemFrom(privateKeyPem);
  if (!publicKeyPem) {
    return null;
  }
  return { keyId, privateKeyPem, publicKeyPem };
}

/** The exact bytes that are signed: the canonical JSON of the document. */
export function signingPayload(document: AuditExportDocument): string {
  return canonicalJson(document);
}

/** Detached Ed25519 signature over the canonical body, base64 encoded. */
export function signAuditExport(
  document: AuditExportDocument,
  privateKeyPem: string,
): string {
  return signBytes(
    null,
    Buffer.from(signingPayload(document), 'utf8'),
    privateKeyPem,
  ).toString('base64');
}

/**
 * Whether the signature belongs to this document and this key. Any failure
 * answers false: a malformed signature, a wrong key and a changed body are all
 * the same verdict to a verifier.
 */
export function verifyAuditExport(
  document: AuditExportDocument,
  signature: string,
  publicKeyPem: string,
): boolean {
  try {
    return verifyBytes(
      null,
      Buffer.from(signingPayload(document), 'utf8'),
      publicKeyPem,
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

/** Seven days after the artifact was written (D-60). */
export function exportExpiry(createdAt: Date): Date {
  return new Date(createdAt.getTime() + AUDIT_EXPORT_TTL_DAYS * 86_400_000);
}
