/**
 * The rules the purge probe's checks compare with (D-95, D-97, D-99, D-100).
 *
 * The probe reads the purge ledger's sealed-row counts and the head's floor,
 * and Prisma returns both as bigints. A bigint must never match a number that
 * prints the same, so a bigint is compared by identity. Every other value is
 * compared by its rendered text.
 */

/** Renders a value for a failure message, marking a bigint. */
export function probeValueText(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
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

/** Sealed rows one or more partitions held, keyed by partition name. */
export interface PartitionRows {
  [partition: string]: bigint;
}

/**
 * The partitions whose recorded count differs from the rows the partition
 * held (D-99). An empty list means the record names the measured rows. A
 * partition on only one side is a disagreement too, so a record that names a
 * partition the drop did not hold cannot pass. The totals can agree while a
 * partition does not, which is why the movement alone is not enough.
 */
export function partitionCountProblems(
  recorded: PartitionRows,
  measured: PartitionRows,
): string[] {
  const names = [
    ...new Set([...Object.keys(recorded), ...Object.keys(measured)]),
  ].sort();
  const problems: string[] = [];
  for (const name of names) {
    const recordedRows = recorded[name] ?? null;
    const measuredRows = measured[name] ?? null;
    if (!sameValue(recordedRows, measuredRows)) {
      problems.push(
        `${name}: recorded ${probeValueText(recordedRows)}, measured ${probeValueText(measuredRows)}`,
      );
    }
  }
  return problems;
}
