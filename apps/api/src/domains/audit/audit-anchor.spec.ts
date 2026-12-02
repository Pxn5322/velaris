/**
 * External audit chain anchors (T6.10; D-60, D-89).
 *
 * The hash chain and the head row both live in the same database, so a restore,
 * a dropped partition plus a rewound head, or any write outside the application
 * can present a shorter history that still verifies. The anchor is the copy of
 * each scope's head that lives somewhere else: the job advances it only after a
 * clean walk, and a chain that falls below it or forks at it is reported as
 * `problem=anchor`.
 */

import { describe, expect, it } from 'vitest';
import {
  advanceAnchor,
  parseAuditAnchor,
  serializeAuditAnchor,
  startAnchor,
  type AuditAnchor,
  type AuditAnchorEntry,
} from './audit-anchor.js';
import { anchorProblem, type AuditChainReport } from './audit-chain.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const NOW = new Date('2026-11-29T03:17:00.000Z');

function entry(
  lastSeq: number,
  lastHash: string,
  floorSeq = 1,
): AuditAnchorEntry {
  return {
    lastSeq: BigInt(lastSeq),
    lastHash,
    floorSeq: BigInt(floorSeq),
  };
}

function report(
  scopeKey: string,
  overrides: Partial<AuditChainReport> = {},
): AuditChainReport {
  return {
    scopeKey,
    ok: true,
    sealed: 3,
    firstMismatchSeq: null,
    problem: null,
    unsealed: 0,
    unsealedAfterSeal: 0,
    floor: 1n,
    head: { lastSeq: 3n, lastHash: HASH_B, floorSeq: 1n },
    ...overrides,
  };
}

describe('parseAuditAnchor', () => {
  it('reads the sequences as decimals and keeps the hashes', () => {
    const anchor = parseAuditAnchor(
      JSON.stringify({
        version: 1,
        updatedAt: NOW.toISOString(),
        scopes: {
          platform: { lastSeq: '12', lastHash: HASH_A },
          'tenant:tenant-a': { lastSeq: '3', lastHash: HASH_B },
        },
      }),
    );

    expect(anchor).toEqual({
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: {
        platform: { lastSeq: 12n, lastHash: HASH_A, floorSeq: 1n },
        'tenant:tenant-a': { lastSeq: 3n, lastHash: HASH_B, floorSeq: 1n },
      },
    });
  });

  // The floor is what tells a later run that the missing oldest rows left by
  // retention, so the anchor must read it back with the head (D-90).
  it('reads the retention floor of a scope', () => {
    const anchor = parseAuditAnchor(
      JSON.stringify({
        version: 1,
        updatedAt: NOW.toISOString(),
        scopes: {
          platform: { lastSeq: '120', lastHash: HASH_A, floorSeq: '40' },
        },
      }),
    );

    expect(anchor.scopes.platform).toEqual({
      lastSeq: 120n,
      lastHash: HASH_A,
      floorSeq: 40n,
    });
  });

  // An anchor written before the floor existed keeps verifying from 1, and a
  // floor that is not a decimal is refused like any other malformed entry.
  it('defaults a missing floor to sequence 1 and refuses a malformed one', () => {
    const anchor = parseAuditAnchor(
      JSON.stringify({
        version: 1,
        scopes: { platform: { lastSeq: '7', lastHash: HASH_A } },
      }),
    );

    expect(anchor.scopes.platform.floorSeq).toBe(1n);
    expect(() =>
      parseAuditAnchor(
        JSON.stringify({
          version: 1,
          scopes: {
            platform: { lastSeq: '7', lastHash: HASH_A, floorSeq: 'x' },
          },
        }),
      ),
    ).toThrow(/floor/i);
  });

  it('refuses a file it cannot trust instead of starting over', () => {
    expect(() => parseAuditAnchor('not json')).toThrow(/audit anchor/i);
    expect(() =>
      parseAuditAnchor(JSON.stringify({ version: 2, scopes: {} })),
    ).toThrow(/version/i);
    expect(() =>
      parseAuditAnchor(
        JSON.stringify({
          version: 1,
          scopes: { platform: { lastSeq: '-1', lastHash: HASH_A } },
        }),
      ),
    ).toThrow(/sequence/i);
    expect(() =>
      parseAuditAnchor(
        JSON.stringify({
          version: 1,
          scopes: { platform: { lastSeq: '2', lastHash: 'short' } },
        }),
      ),
    ).toThrow(/hash/i);
    expect(() =>
      parseAuditAnchor(
        JSON.stringify({ version: 1, scopes: { platform: { lastSeq: 2 } } }),
      ),
    ).toThrow(/audit anchor/i);
  });
});

describe('serializeAuditAnchor', () => {
  it('writes decimal sequences that parse back to the same anchor', () => {
    const anchor: AuditAnchor = {
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: entry(9, HASH_A) },
    };

    const text = serializeAuditAnchor(anchor);

    expect(JSON.parse(text)).toEqual({
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: { lastSeq: '9', lastHash: HASH_A, floorSeq: '1' } },
    });
    expect(parseAuditAnchor(text)).toEqual(anchor);
  });
});

describe('anchorProblem', () => {
  it('accepts a scope the anchor has never seen', () => {
    expect(
      anchorProblem(undefined, {
        lastSeq: 4n,
        lastHash: HASH_A,
        floorSeq: 1n,
      }),
    ).toBe(null);
    expect(anchorProblem(null, null)).toBe(null);
  });

  it('accepts a chain that moved past the anchored head', () => {
    expect(
      anchorProblem(entry(4, HASH_A), {
        lastSeq: 9n,
        lastHash: HASH_B,
        floorSeq: 1n,
      }),
    ).toBe(null);
  });

  it('accepts a chain that still sits at the anchored head', () => {
    expect(
      anchorProblem(entry(4, HASH_A), {
        lastSeq: 4n,
        lastHash: HASH_A,
        floorSeq: 1n,
      }),
    ).toBe(null);
  });

  it('reports a head shorter than the anchored sequence', () => {
    expect(
      anchorProblem(entry(9, HASH_A), {
        lastSeq: 4n,
        lastHash: HASH_A,
        floorSeq: 1n,
      }),
    ).toBe('anchor');
  });

  it('reports a head that vanished after it was anchored', () => {
    expect(anchorProblem(entry(9, HASH_A), null)).toBe('anchor');
  });

  it('reports a different hash at the anchored sequence', () => {
    expect(
      anchorProblem(entry(4, HASH_A), {
        lastSeq: 4n,
        lastHash: HASH_B,
        floorSeq: 1n,
      }),
    ).toBe('anchor');
  });

  // The anchored floor is the record of what retention removed. A database
  // that reports a lower floor has rows back that were already purged, which
  // no purge can explain (D-90).
  it('reports a floor that sits below the anchored floor', () => {
    expect(
      anchorProblem(entry(12, HASH_A, 40), {
        lastSeq: 12n,
        lastHash: HASH_A,
        floorSeq: 39n,
      }),
    ).toBe('anchor');
  });

  it('accepts a floor that moved forward with a recorded purge', () => {
    expect(
      anchorProblem(entry(12, HASH_A, 40), {
        lastSeq: 12n,
        lastHash: HASH_A,
        floorSeq: 41n,
      }),
    ).toBe(null);
  });
});

describe('startAnchor', () => {
  const stored: AuditAnchor = {
    version: 1,
    updatedAt: NOW.toISOString(),
    scopes: { platform: entry(3, HASH_A) },
  };

  // An absent anchor has no verified head, so accepting the run would turn a
  // deleted witness into a first run (D-93).
  it('fails a run with no anchor that did not ask to initialize one', () => {
    expect(() => startAnchor(null, false)).toThrow(/AUDIT_ANCHOR_INIT/);
  });

  it('starts an empty anchor when the run explicitly initializes one', () => {
    expect(startAnchor(null, true)).toEqual({
      version: 1,
      updatedAt: '',
      scopes: {},
    });
  });

  it('keeps the stored anchor on an ordinary run', () => {
    expect(startAnchor(stored, false)).toBe(stored);
  });

  // Initializing over an existing anchor would drop every verified head.
  it('refuses to initialize over a stored anchor', () => {
    expect(() => startAnchor(stored, true)).toThrow(/already exists/);
  });
});

describe('advanceAnchor', () => {
  it('records the head of every verified scope', () => {
    const anchor = advanceAnchor(
      null,
      [
        report('platform'),
        report('tenant:tenant-a', {
          head: { lastSeq: 7n, lastHash: HASH_A, floorSeq: 1n },
        }),
      ],
      NOW,
    );

    expect(anchor).toEqual({
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: {
        platform: { lastSeq: 3n, lastHash: HASH_B, floorSeq: 1n },
        'tenant:tenant-a': { lastSeq: 7n, lastHash: HASH_A, floorSeq: 1n },
      },
    });
  });

  // A clean run after a purge records the floor with the head, so the next run
  // knows the missing oldest rows were removed by policy (D-90).
  it('records a retention floor that moved forward', () => {
    const anchor = advanceAnchor(
      null,
      [
        report('platform', {
          floor: 40n,
          head: { lastSeq: 60n, lastHash: HASH_A, floorSeq: 40n },
        }),
      ],
      NOW,
    );

    expect(anchor.scopes.platform).toEqual(entry(60, HASH_A, 40));
  });

  it('never moves an anchored floor backward', () => {
    const previous: AuditAnchor = {
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: entry(60, HASH_A, 40) },
    };

    const anchor = advanceAnchor(
      previous,
      [
        report('platform', {
          floor: 40n,
          head: { lastSeq: 70n, lastHash: HASH_B, floorSeq: 39n },
        }),
      ],
      NOW,
    );

    expect(anchor.scopes.platform).toEqual(entry(70, HASH_B, 40));
  });

  // The whole window can be purged without a new row. The head stays at its
  // anchored sequence and only the floor moves, so the anchor must record that.
  it('records a floor that moved past an unchanged head', () => {
    const previous: AuditAnchor = {
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: entry(3, HASH_A, 1) },
    };

    const anchor = advanceAnchor(
      previous,
      [
        report('platform', {
          floor: 4n,
          head: { lastSeq: 3n, lastHash: HASH_A, floorSeq: 4n },
        }),
      ],
      NOW,
    );

    expect(anchor.scopes.platform).toEqual(entry(3, HASH_A, 4));
  });

  it('never moves an anchored scope backward', () => {
    const previous: AuditAnchor = {
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: entry(9, HASH_A) },
    };

    const anchor = advanceAnchor(
      previous,
      [
        report('platform', {
          head: { lastSeq: 4n, lastHash: HASH_B, floorSeq: 1n },
        }),
      ],
      NOW,
    );

    expect(anchor.scopes.platform).toEqual(entry(9, HASH_A));
  });

  it('keeps a failed scope at its previous anchor', () => {
    const previous: AuditAnchor = {
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: entry(9, HASH_A) },
    };

    const anchor = advanceAnchor(
      previous,
      [
        report('platform', {
          ok: false,
          problem: 'hash',
          head: { lastSeq: 12n, lastHash: HASH_B, floorSeq: 1n },
        }),
      ],
      NOW,
    );

    expect(anchor.scopes.platform).toEqual(entry(9, HASH_A));
  });

  it('does not anchor a scope that has no head', () => {
    const anchor = advanceAnchor(
      null,
      [report('tenant:none', { head: null, sealed: 0 })],
      NOW,
    );

    expect(anchor.scopes).toEqual({});
  });
});
