/**
 * External audit chain anchors (T6.10; D-60, D-89).
 *
 * The hash chain and its head row live in the same database, so they can only
 * prove internal consistency: an attacker who drops the newest partition and
 * rewinds `audit_chains` in the same edit leaves a shorter history whose hashes
 * and head agree. Migration 0027 stops a rewind through SQL, and this module is
 * the second, independent witness: `npm run audit:verify` keeps each scope's
 * head in a file outside the database and only advances it after a clean walk.
 *
 * A chain that falls below the anchored sequence, loses its head, or presents a
 * different hash at the anchored sequence has been rewritten, and the run
 * reports `problem=anchor` instead of passing. An anchored sequence is a floor,
 * never a ceiling: a chain that grew is normal.
 */

import type { AuditAnchorEntry, AuditChainReport } from './audit-chain.js';

// `anchorProblem` lives in the chain module, which the job loads directly:
// Node's type stripping resolves only the file it is given, so a value
// re-export of a `.js` specifier here would fail at runtime.
export type { AuditAnchorEntry } from './audit-chain.js';

export interface AuditAnchor {
  version: 1;
  /** When the file was last rewritten; informational only. */
  updatedAt: string;
  /** The newest verified head of each scope, by scope key. */
  scopes: Record<string, AuditAnchorEntry>;
}

const HASH_PATTERN = /^[0-9a-f]{64}$/;
const SEQ_PATTERN = /^\d+$/;

/**
 * Reads the stored anchor. A malformed or unknown file throws instead of
 * reading as an empty anchor: starting over would silently give up the one copy
 * of the head that the database cannot rewrite.
 */
export function parseAuditAnchor(text: string): AuditAnchor {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('audit anchor file is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('audit anchor file is not an object');
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error('audit anchor file has an unknown version');
  }
  const scopesRaw = record.scopes;
  if (
    typeof scopesRaw !== 'object' ||
    scopesRaw === null ||
    Array.isArray(scopesRaw)
  ) {
    throw new Error('audit anchor file has no scopes');
  }

  const scopes: Record<string, AuditAnchorEntry> = {};
  for (const [scopeKey, value] of Object.entries(
    scopesRaw as Record<string, unknown>,
  )) {
    if (typeof value !== 'object' || value === null) {
      throw new Error(`audit anchor entry for ${scopeKey} is not an object`);
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.lastSeq !== 'string' || !SEQ_PATTERN.test(entry.lastSeq)) {
      throw new Error(
        `audit anchor sequence for ${scopeKey} is not a decimal string`,
      );
    }
    if (
      typeof entry.lastHash !== 'string' ||
      !HASH_PATTERN.test(entry.lastHash)
    ) {
      throw new Error(
        `audit anchor hash for ${scopeKey} is not 64 hex characters`,
      );
    }
    scopes[scopeKey] = {
      lastSeq: BigInt(entry.lastSeq),
      lastHash: entry.lastHash,
    };
  }

  return {
    version: 1,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    scopes,
  };
}

/** Writes the anchor as JSON. Sequences are decimal strings: JSON has no bigint. */
export function serializeAuditAnchor(anchor: AuditAnchor): string {
  const scopes: Record<string, { lastSeq: string; lastHash: string }> = {};
  for (const scopeKey of Object.keys(anchor.scopes).sort()) {
    const entry = anchor.scopes[scopeKey];
    scopes[scopeKey] = {
      lastSeq: entry.lastSeq.toString(),
      lastHash: entry.lastHash,
    };
  }
  return `${JSON.stringify(
    { version: anchor.version, updatedAt: anchor.updatedAt, scopes },
    null,
    2,
  )}\n`;
}

/**
 * The anchor after a run. Only a verified scope with a head advances, and only
 * forward: a failed scope keeps its previous anchor, so the next run still
 * compares against the strongest head ever seen.
 */
export function advanceAnchor(
  previous: AuditAnchor | null,
  reports: AuditChainReport[],
  now: Date,
): AuditAnchor {
  const scopes: Record<string, AuditAnchorEntry> = {
    ...(previous?.scopes ?? {}),
  };
  for (const report of reports) {
    if (!report.ok || report.head === null) continue;
    const head = report.head;
    if (head.lastHash === null) continue;
    const existing = scopes[report.scopeKey];
    if (existing && head.lastSeq <= existing.lastSeq) continue;
    scopes[report.scopeKey] = {
      lastSeq: head.lastSeq,
      lastHash: head.lastHash,
    };
  }
  return { version: 1, updatedAt: now.toISOString(), scopes };
}
