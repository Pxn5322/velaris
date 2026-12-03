/**
 * Audit scope keys, canonical hashing and chain verification (T6.10; D-60).
 *
 * D-60 keeps one chain per scope: a tenant, or the platform for a row with no
 * tenant. A chain row's hash covers its own content, its position and its
 * predecessor, so a changed row, a dropped row or a reordered row breaks the
 * chain. The hash input is a canonical form: object keys are sorted and
 * numbers keep their JSON form, so two writes of the same event agree.
 *
 * The verifier walks rows in chain order. It counts sealed rows and reports
 * the first row that fails on sequence, predecessor or hash. Rows written
 * before migration 0025 carry no seal; the service counts them separately and
 * never presents them as verified.
 *
 * Retention drops whole month partitions (D-90), so the oldest rows of a scope
 * can leave the database and the retained history starts above sequence 1. The
 * head row records a floor: every sequence below it left through an approved
 * purge, and the purge ledger must hold the record of that drop. The walk
 * starts at the floor, the first retained row's predecessor is the boundary of
 * the retained window, a first row above the floor without a recorded purge is
 * still a break, and a row still retained below the floor contradicts the floor
 * and fails the scope. A floor above 1 with no matching ledger row fails as
 * `floor_ledger`: the guard checks the record only when a floor moves, so an
 * older floor, or one written by a role that bypassed the guard, has no
 * evidence and the run must not trust it. The ledger row must also match the
 * catalog: a partition it records as dropped that still exists fails the scope
 * as `floor_partition`, because the rows it names did not leave. The record must
 * also account for the movement: it carries the floor the scope started from and
 * the sealed rows each dropped partition held, and a record whose counts do not
 * add up to the rise fails as `floor_count` (D-95). A row written before 0031
 * has no count at all, which cannot prove a movement either, so it fails the
 * same way instead of reading as a purge that removed nothing.
 *
 * The walk covers the scopes the store lists and the scopes the external anchor
 * records (D-91). A store lists a scope only while it still holds a row or the
 * head, so deleting both removed the scope from the walk and its anchor entry was
 * never compared. A scope with an anchor but no head and no sealed row fails as
 * `missing`, separately from `anchor`, which is a chain that came back shorter.
 */

import { createHash } from 'node:crypto';

/** Bump only with a documented decision: it changes every later hash. */
export const AUDIT_CHAIN_VERSION = 1;

/** Immutable actor labels stored on the row (D-60). */
export interface AuditActorSnapshot {
  version: number;
  userId: string;
  displayName: string;
  email: string;
  membershipId: string | null;
  tenantId: string | null;
  roles: string[];
}

/** The content of one audit row, without its chain position. */
export interface AuditChainRow {
  id: string;
  /** Live relation to `tenants`; never hashed, because the relation rewrites it. */
  tenantId: string | null;
  /** Immutable chain identity: `tenant:<id>`, or `platform`. Always hashed. */
  scopeKey: string;
  actorId: string | null;
  actorSnapshot: AuditActorSnapshot | null;
  snapshotVersion: number;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata: unknown;
  requestId: string | null;
  createdAt: Date;
}

/** An audit row with its chain position, predecessor and stored hash. */
export interface SealedAuditRow extends AuditChainRow {
  chainSeq: bigint;
  prevHash: string | null;
  eventHash: string;
}

export type ChainProblem =
  | 'sequence'
  | 'prev_hash'
  | 'hash'
  | 'head'
  | 'unsealed'
  | 'anchor'
  /**
   * The external anchor records this scope, but the database has no head and no
   * sealed row left: the whole scope left, not just its oldest rows (D-91).
   */
  | 'missing'
  | 'floor'
  /** A floor above 1 that no purge ledger row backs (D-90). */
  | 'floor_ledger'
  /** A ledger row names a dropped partition that the catalog still holds. */
  | 'floor_partition'
  /**
   * A ledger row whose sealed row count does not account for its floor rise, or
   * a row written before 0031 that records no count (D-95).
   */
  | 'floor_count';

export interface ChainCheck {
  scopeKey: string;
  ok: boolean;
  sealed: number;
  firstMismatchSeq: bigint | null;
  problem: ChainProblem | null;
}

/** `tenant:<id>`, or `platform` for a row with no tenant. */
export function auditScopeKey(tenantId?: string | null): string {
  return tenantId ? `tenant:${tenantId}` : 'platform';
}

/**
 * Deterministic JSON: sorted keys, array order kept, `undefined` members
 * dropped. Two objects with the same content always produce the same text,
 * so the hash does not depend on the order of the caller's keys.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? 'null' : canonicalJson(item)))
      .join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, member]) => member !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`)
    .join(',')}}`;
}

/**
 * The SHA-256 of one sealed row. `seq` and `prevHash` are part of the input,
 * so a moved row or a changed predecessor can never reproduce the hash.
 *
 * The input covers `scopeKey` and never `tenantId` (D-88). `tenantId` is a
 * foreign key to `tenants`, so a tenant delete or an id change rewrites it,
 * and a hashed column that the database can rewrite would turn an ordinary
 * tenant deletion into a reported tamper. `scopeKey` names the same tenant and
 * nothing updates it.
 */
export function auditEventHash(
  row: AuditChainRow,
  seq: bigint,
  prevHash: string | null,
): string {
  const payload = [
    `v${AUDIT_CHAIN_VERSION}`,
    row.id,
    row.scopeKey,
    String(seq),
    prevHash ?? '',
    row.actorId ?? '',
    String(row.snapshotVersion),
    row.actorSnapshot ? canonicalJson(row.actorSnapshot) : '',
    row.action,
    row.resourceType,
    row.resourceId ?? '',
    row.metadata === undefined ? '' : canonicalJson(row.metadata),
    row.requestId ?? '',
    row.createdAt.toISOString(),
  ].join('\n');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Checks one scope in chain order. Push sealed rows in ascending sequence;
 * `result()` reports the first mismatch and stops changing afterwards.
 *
 * `floorSeq` is the retention floor of the scope: the first sequence the
 * database still holds. It is 1 until a purge drops old partitions.
 */
export class ChainVerifier {
  private readonly scopeKey: string;
  private readonly floorSeq: bigint;
  private expectedSeq: bigint;
  private lastSealed: SealedAuditRow | null = null;
  private sealedCount = 0;
  private failure: { seq: bigint; problem: ChainProblem } | null = null;
  private firstSealed: Date | null = null;

  constructor(scopeKey: string, floorSeq: bigint = 1n) {
    this.scopeKey = scopeKey;
    this.floorSeq = floorSeq;
    this.expectedSeq = floorSeq;
  }

  push(row: SealedAuditRow): void {
    this.sealedCount += 1;
    if (this.failure) return;
    const first = this.lastSealed === null;
    if (row.chainSeq !== this.expectedSeq) {
      // A gap at the start of the retained history is not a moved row: only a
      // recorded purge can explain rows below the first one (D-90).
      this.failure = {
        seq: row.chainSeq,
        problem: first ? 'floor' : 'sequence',
      };
      return;
    }
    // The floor is the declaration that every row below it is gone, so the
    // first retained row's predecessor is outside the window and has nothing to
    // compare with. Every later predecessor is still checked.
    if (
      !(first && this.floorSeq > 1n) &&
      row.prevHash !== (this.lastSealed?.eventHash ?? null)
    ) {
      this.failure = { seq: row.chainSeq, problem: 'prev_hash' };
      return;
    }
    if (auditEventHash(row, row.chainSeq, row.prevHash) !== row.eventHash) {
      this.failure = { seq: row.chainSeq, problem: 'hash' };
      return;
    }
    // The seal began at the oldest retained row, so after a purge the rows that
    // follow it are still judged against it, not counted as legacy.
    if (this.firstSealed === null) {
      this.firstSealed = row.createdAt;
    }
    this.expectedSeq = row.chainSeq + 1n;
    this.lastSealed = row;
  }

  /**
   * When the seal began for this scope: the time of its first sealed row. An
   * unsealed row at or after this instant did not come through the write path.
   */
  get sealStartedAt(): Date | null {
    return this.firstSealed;
  }

  /** Sequence of the last row accepted by the chain, null for an empty chain. */
  get lastConsistentSeq(): bigint | null {
    return this.lastSealed?.chainSeq ?? null;
  }

  get lastConsistentHash(): string | null {
    return this.lastSealed?.eventHash ?? null;
  }

  result(): ChainCheck {
    return {
      scopeKey: this.scopeKey,
      ok: this.failure === null,
      sealed: this.sealedCount,
      firstMismatchSeq: this.failure?.seq ?? null,
      problem: this.failure?.problem ?? null,
    };
  }
}

/** The stored head of one scope's chain. */
export interface AuditChainHead {
  lastSeq: bigint;
  lastHash: string | null;
  /** Lowest retained sequence; 1 until retention drops old partitions (D-90). */
  floorSeq: bigint;
}

/**
 * One entry of the external anchor: a verified head, with the hash required,
 * and the retention floor it was verified from. It lives here so the walk and
 * the anchor module share one shape.
 */
export interface AuditAnchorEntry {
  lastSeq: bigint;
  lastHash: string;
  floorSeq: bigint;
}

/**
 * Compares one scope's head with its external anchor. A missing anchor accepts
 * any chain; an anchor ahead of the head, or a different hash at the anchored
 * sequence, is a rewrite. This lives here rather than in `audit-anchor.ts`
 * because the runnable job loads this module with Node's type stripping, which
 * does not resolve a `.js` specifier to the `.ts` file beside it.
 */
export function anchorProblem(
  anchor: AuditAnchorEntry | null | undefined,
  head: AuditChainHead | null,
): ChainProblem | null {
  if (!anchor) return null;
  if (head === null) {
    return anchor.lastSeq === 0n && anchor.floorSeq <= 1n ? null : 'anchor';
  }
  // A floor below the anchored one claims rows back that retention already
  // removed, and no later run can explain that (D-90). A floor above it is a
  // purge that this run saw and the anchor records after it passes.
  if (anchor.floorSeq > head.floorSeq) return 'anchor';
  if (anchor.lastSeq > head.lastSeq) return 'anchor';
  if (anchor.lastSeq === head.lastSeq && anchor.lastHash !== head.lastHash) {
    return 'anchor';
  }
  return null;
}

/**
 * The read side a verification run needs. `auditChainStore` implements it for
 * the database, and a test can supply it in memory, so the walk is one
 * implementation for the API service and the scheduled or manual job.
 */
export interface AuditChainStore {
  /** Every scope to check: each tenant chain and the platform chain. */
  scopes(): Promise<string[]>;
  /** Sealed rows in chain order, starting after `afterSeq` when it is given. */
  sealedRows(
    scopeKey: string,
    afterSeq: bigint | null,
    take: number,
  ): Promise<SealedAuditRow[]>;
  chainHead(scopeKey: string): Promise<AuditChainHead | null>;
  /**
   * Lowest retained sequence below the floor, or null when none is left. The
   * floor claims every row below it was purged, so a row found here contradicts
   * it (D-90).
   */
  retainedBelowFloor(
    scopeKey: string,
    floorSeq: bigint,
  ): Promise<bigint | null>;
  /** The purge ledger row that moved this exact floor, or null when none. */
  purgeRecord(scopeKey: string, floorSeq: bigint): Promise<PurgeRecord | null>;
  /** Which of these names the catalog still holds as `audit_events` partitions. */
  existingPartitions(names: string[]): Promise<string[]>;
  /**
   * Unsealed rows, split at the scope's first sealed row. `legacy` rows predate
   * the seal and can never be sealed; `afterSeal` rows are a broken chain.
   * `sealStartedAt` is null while the scope has no sealed row.
   */
  unsealedCount(
    scopeKey: string,
    sealStartedAt: Date | null,
  ): Promise<UnsealedRows>;
}

/** One recorded purge: the floor it moved to and the rows it removed. */
export interface PurgeRecord {
  droppedPartitions: string[];
  /** The floor the scope started from; null on a row written before 0031. */
  priorFloorSeq: bigint | null;
  /** Sealed rows the dropped partitions held; null before 0031. */
  sealedRows: bigint | null;
  /** Sealed rows per dropped partition, in the order of the names. */
  droppedSealedRows: bigint[] | null;
}

/**
 * Whether a purge record accounts for the floor it claims. The record names the
 * floor the scope started from and the sealed rows each dropped partition held,
 * so the movement is `floorSeq - priorFloorSeq` and the per-partition counts
 * must add up to it (D-95). A row written before 0031 has no count: it cannot
 * prove the movement, and reading the absence as zero would accept a floor that
 * removed rows nobody counted.
 */
export function purgeMovementBacked(
  record: PurgeRecord,
  floorSeq: bigint,
): boolean {
  const { priorFloorSeq, sealedRows, droppedSealedRows } = record;
  if (
    priorFloorSeq === null ||
    sealedRows === null ||
    droppedSealedRows === null
  ) {
    return false;
  }
  if (droppedSealedRows.length !== record.droppedPartitions.length) {
    return false;
  }
  const counted = droppedSealedRows.reduce((total, rows) => total + rows, 0n);
  return (
    priorFloorSeq >= 1n &&
    priorFloorSeq < floorSeq &&
    sealedRows === counted &&
    sealedRows === floorSeq - priorFloorSeq
  );
}

export interface UnsealedRows {
  legacy: number;
  afterSeal: number;
}

/** One scope's verification result, with both unsealed counts and its head. */
export interface AuditChainReport extends ChainCheck {
  unsealed: number;
  unsealedAfterSeal: number;
  /** The retention floor this walk started from (D-90). */
  floor: bigint;
  /** The head row this walk was compared with, for the external anchor. */
  head: AuditChainHead | null;
}

/** Rows read per page while a scope is walked. */
export const DEFAULT_CHAIN_BATCH = 500;

/**
 * Walks one scope in pages, then compares the last accepted row with the chain
 * head. Rows written before the seal are counted, never claimed as verified.
 * When `anchor` is given, the head must not sit behind it or fork at it (D-89).
 */
export async function verifyScope(
  store: AuditChainStore,
  scopeKey: string,
  batchSize: number = DEFAULT_CHAIN_BATCH,
  anchor: AuditAnchorEntry | null = null,
): Promise<AuditChainReport> {
  // The head carries the retention floor, so it is read before the walk: after
  // a purge the retained history starts above sequence 1 (D-90).
  const head = await store.chainHead(scopeKey);
  const floor = head?.floorSeq ?? 1n;
  const verifier = new ChainVerifier(scopeKey, floor);
  let cursor: bigint | null = floor > 1n ? floor - 1n : null;

  for (;;) {
    const rows = await store.sealedRows(scopeKey, cursor, batchSize);
    for (const row of rows) verifier.push(row);
    if (rows.length < batchSize) break;
    cursor = rows[rows.length - 1].chainSeq;
  }

  const unsealed = await store.unsealedCount(scopeKey, verifier.sealStartedAt);

  const check = verifier.result();
  const report: AuditChainReport = {
    ...check,
    unsealed: unsealed.legacy,
    unsealedAfterSeal: unsealed.afterSeal,
    floor,
    head,
  };
  if (!check.ok) return report;

  // A floor above 1 is a retention claim, and 0029 makes the purge ledger its
  // evidence. The guard checks the ledger only when the floor moves, so a floor
  // written before 0029, or by a role that bypassed the guard, carries no
  // record. The run must report that instead of trusting an old floor (D-90).
  if (floor > 1n) {
    const record = await store.purgeRecord(scopeKey, floor);
    if (record === null) {
      return {
        ...report,
        ok: false,
        problem: 'floor_ledger',
        firstMismatchSeq: floor,
      };
    }
    // The record says these partitions were dropped. A partition it names that
    // the catalog still holds contradicts the record, so the rows it claims to
    // have removed are still there (D-90).
    const stillPresent = await store.existingPartitions(
      record.droppedPartitions,
    );
    if (stillPresent.length > 0) {
      return {
        ...report,
        ok: false,
        problem: 'floor_partition',
        firstMismatchSeq: floor,
      };
    }
    // The record must account for the whole movement: the floor moved from the
    // floor the row names, and the sealed rows it counted per partition must add
    // up to that movement. A record that does not add up describes some other
    // purge, and a row written before 0031 has no count to check (D-95).
    if (!purgeMovementBacked(record, floor)) {
      return {
        ...report,
        ok: false,
        problem: 'floor_count',
        firstMismatchSeq: floor,
      };
    }
  }

  // The floor is a statement that every row below it left the database. A row
  // still retained below it means the purge did not remove what the floor
  // claims, so the retained window is not the one this walk started from and no
  // gap above it can be trusted (D-90).
  if (floor > 1n) {
    const below = await store.retainedBelowFloor(scopeKey, floor);
    if (below !== null) {
      return {
        ...report,
        ok: false,
        problem: 'floor',
        firstMismatchSeq: below,
      };
    }
  }

  const headSeq = verifier.lastConsistentSeq;
  // A purge can remove every row of a scope: the head keeps its sequence and
  // the floor steps past it, so no retained row is left to compare.
  const emptyWindow = headSeq === null && head !== null && head.lastSeq < floor;
  const headMatches = emptyWindow
    ? true
    : head === null
      ? headSeq === null
      : head.lastSeq === headSeq &&
        head.lastHash === verifier.lastConsistentHash;
  if (!headMatches) {
    return {
      ...report,
      ok: false,
      problem: 'head',
      firstMismatchSeq: (headSeq ?? 0n) + 1n,
    };
  }

  // A row with no seal that was written after the seal began skipped the only
  // write path, so the scope's history has a gap. Counting it as legacy would
  // let the gap grow while every run still passed (D-88).
  if (unsealed.afterSeal > 0) {
    return { ...report, ok: false, problem: 'unsealed' };
  }

  // The head and the rows can agree and still describe a shorter history than
  // the one that was verified before. The external anchor is the only record
  // of that, so a chain below it, or a different hash at its sequence, fails.
  if (anchorProblem(anchor, head) !== null) {
    // A scope with no head and no retained row is gone, not shortened. Removing
    // its rows and its head together also removes it from the store's scope
    // list, so the anchor is the only record left and the report must name the
    // deletion, not a rewind (D-91).
    const vanished =
      head === null && check.sealed === 0 && (anchor?.lastSeq ?? 0n) > 0n;
    return {
      ...report,
      ok: false,
      problem: vanished ? 'missing' : 'anchor',
      firstMismatchSeq: anchor?.lastSeq ?? null,
    };
  }
  return report;
}

/**
 * Verifies every scope the store reports, in order. One failed scope does not
 * stop the run: the job reports all of them and fails afterwards.
 */
export async function verifyAllScopes(
  store: AuditChainStore,
  batchSize: number = DEFAULT_CHAIN_BATCH,
  anchors: Record<string, AuditAnchorEntry> = {},
): Promise<AuditChainReport[]> {
  // The store lists a scope only while it still holds a row or a head, so a
  // scope whose rows and head were deleted together would leave the loop and
  // its anchor entry would never be compared. The anchor is the record of what
  // was verified before, so the walk covers both sets (D-91).
  const scopes = [
    ...new Set([...(await store.scopes()), ...Object.keys(anchors)]),
  ].sort();
  const reports: AuditChainReport[] = [];
  for (const scopeKey of scopes) {
    const anchor = Object.hasOwn(anchors, scopeKey) ? anchors[scopeKey] : null;
    reports.push(await verifyScope(store, scopeKey, batchSize, anchor));
  }
  return reports;
}
