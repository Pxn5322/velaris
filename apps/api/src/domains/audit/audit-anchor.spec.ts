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
  type AuditAnchor,
  type AuditAnchorEntry,
} from './audit-anchor.js';
import { anchorProblem, type AuditChainReport } from './audit-chain.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const NOW = new Date('2026-11-29T03:17:00.000Z');

function entry(lastSeq: number, lastHash: string): AuditAnchorEntry {
  return { lastSeq: BigInt(lastSeq), lastHash };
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
    head: { lastSeq: 3n, lastHash: HASH_B },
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
        platform: { lastSeq: 12n, lastHash: HASH_A },
        'tenant:tenant-a': { lastSeq: 3n, lastHash: HASH_B },
      },
    });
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
      scopes: { platform: { lastSeq: '9', lastHash: HASH_A } },
    });
    expect(parseAuditAnchor(text)).toEqual(anchor);
  });
});

describe('anchorProblem', () => {
  it('accepts a scope the anchor has never seen', () => {
    expect(anchorProblem(undefined, { lastSeq: 4n, lastHash: HASH_A })).toBe(
      null,
    );
    expect(anchorProblem(null, null)).toBe(null);
  });

  it('accepts a chain that moved past the anchored head', () => {
    expect(
      anchorProblem(entry(4, HASH_A), { lastSeq: 9n, lastHash: HASH_B }),
    ).toBe(null);
  });

  it('accepts a chain that still sits at the anchored head', () => {
    expect(
      anchorProblem(entry(4, HASH_A), { lastSeq: 4n, lastHash: HASH_A }),
    ).toBe(null);
  });

  it('reports a head shorter than the anchored sequence', () => {
    expect(
      anchorProblem(entry(9, HASH_A), { lastSeq: 4n, lastHash: HASH_A }),
    ).toBe('anchor');
  });

  it('reports a head that vanished after it was anchored', () => {
    expect(anchorProblem(entry(9, HASH_A), null)).toBe('anchor');
  });

  it('reports a different hash at the anchored sequence', () => {
    expect(
      anchorProblem(entry(4, HASH_A), { lastSeq: 4n, lastHash: HASH_B }),
    ).toBe('anchor');
  });
});

describe('advanceAnchor', () => {
  it('records the head of every verified scope', () => {
    const anchor = advanceAnchor(
      null,
      [
        report('platform'),
        report('tenant:tenant-a', { head: { lastSeq: 7n, lastHash: HASH_A } }),
      ],
      NOW,
    );

    expect(anchor).toEqual({
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: {
        platform: { lastSeq: 3n, lastHash: HASH_B },
        'tenant:tenant-a': { lastSeq: 7n, lastHash: HASH_A },
      },
    });
  });

  it('never moves an anchored scope backward', () => {
    const previous: AuditAnchor = {
      version: 1,
      updatedAt: NOW.toISOString(),
      scopes: { platform: entry(9, HASH_A) },
    };

    const anchor = advanceAnchor(
      previous,
      [report('platform', { head: { lastSeq: 4n, lastHash: HASH_B } })],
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
          head: { lastSeq: 12n, lastHash: HASH_B },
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
