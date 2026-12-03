/**
 * The rule the purge probe's checks compare with (D-95, D-97).
 *
 * The probe reads the purge ledger's sealed-row counts and the head's floor,
 * and Prisma returns both as bigints. A bigint must never match a number that
 * prints the same, so a bigint is compared by identity. Every other value is
 * compared by its rendered text.
 */

/** Renders a value for a failure message, marking a bigint. */
export function probeValueText(value: unknown): string {
  return JSON.stringify(value, (_key, member) =>
    typeof member === 'bigint' ? `${member}n` : member,
  );
}

/** Whether one probe expectation holds. */
export function sameValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual === 'bigint' || typeof expected === 'bigint') {
    return actual === expected;
  }
  return probeValueText(actual) === probeValueText(expected);
}
