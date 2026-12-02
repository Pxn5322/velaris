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
 *
 * The anchor also carries each scope's retention floor (D-90), because a purge
 * legitimately removes the oldest rows and the verified history then starts
 * above sequence 1. The floor only moves forward and only after a clean run, so
 * a database that reports a lower floor is claiming rows back and fails.
 *
 * A missing anchor fails closed (D-93). The file is the only record of what was
 * verified, so a run that accepts its absence cannot tell a first run from a
 * deleted witness. The first run is possible only when it says so
 * (`AUDIT_ANCHOR_INIT=1`), and that request is refused while an anchor exists.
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
  /** The newest verified head and retention floor of each scope, by scope key. */
  scopes: Record<string, AuditAnchorEntry>;
}

/**
 * The anchor a run may start from. A missing file fails closed, because an
 * absent witness cannot be told apart from a deleted one: the first run is
 * possible only when it explicitly asks to initialize an anchor, and an
 * initialization never overwrites an existing anchor.
 */
export function startAnchor(
  previous: AuditAnchor | null,
  initialize: boolean,
): AuditAnchor {
  if (previous === null) {
    if (!initialize) {
      throw new Error(
        'audit anchor file is missing; set AUDIT_ANCHOR_INIT=1 only for the first run, because an absent anchor leaves no verified head to compare',
      );
    }
    return { version: 1, updatedAt: '', scopes: {} };
  }
  if (initialize) {
    throw new Error(
      'AUDIT_ANCHOR_INIT is set but an anchor already exists; an existing anchor is never reset',
    );
  }
  return previous;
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
    // An anchor written before the retention floor existed starts at 1, which
    // is what a chain that was never purged expects.
    if (
      typeof entry.floorSeq !== 'undefined' &&
      (typeof entry.floorSeq !== 'string' || !SEQ_PATTERN.test(entry.floorSeq))
    ) {
      throw new Error(
        `audit anchor floor for ${scopeKey} is not a decimal string`,
      );
    }
    const floorSeq =
      typeof entry.floorSeq === 'string' ? BigInt(entry.floorSeq) : 1n;
    if (floorSeq < 1n) {
      throw new Error(`audit anchor floor for ${scopeKey} is below sequence 1`);
    }
    scopes[scopeKey] = {
      lastSeq: BigInt(entry.lastSeq),
      lastHash: entry.lastHash,
      floorSeq,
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
  const scopes: Record<
    string,
    { lastSeq: string; lastHash: string; floorSeq: string }
  > = {};
  for (const scopeKey of Object.keys(anchor.scopes).sort()) {
    const entry = anchor.scopes[scopeKey];
    scopes[scopeKey] = {
      lastSeq: entry.lastSeq.toString(),
      lastHash: entry.lastHash,
      floorSeq: entry.floorSeq.toString(),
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
 *
 * The retention floor advances the same way. A purge can move the floor past a
 * head that stayed where it was, so the two move independently (D-90).
 *
 * An entry is never removed here. A scope the database no longer lists then keeps
 * failing every run as `missing`, which is what an unrecorded deletion must do; the
 * verification job retires an entry only when an operator asks for it and the
 * database no longer holds the scope (D-91).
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
    const floorSeq =
      existing && existing.floorSeq > head.floorSeq
        ? existing.floorSeq
        : head.floorSeq;
    if (existing && head.lastSeq <= existing.lastSeq) {
      // The head did not grow: keep the anchored head and hash, and take a
      // floor that moved forward.
      if (floorSeq === existing.floorSeq) continue;
      scopes[report.scopeKey] = { ...existing, floorSeq };
      continue;
    }
    scopes[report.scopeKey] = {
      lastSeq: head.lastSeq,
      lastHash: head.lastHash,
      floorSeq,
    };
  }
  return { version: 1, updatedAt: now.toISOString(), scopes };
}
