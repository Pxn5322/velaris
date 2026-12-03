/**
 * The database target a verification run prints (T6.10; D-96).
 *
 * A passing run said which scopes it checked but never which database it read.
 * The nightly job reaches the project through the Supavisor pooler while local
 * runs use the direct host (D-94), so a green log could not tell an operator
 * which of the two it covered. This label names the host, the port and the
 * database, and never the user, the password or a query parameter: a job log is
 * the last place a credential may appear. It lives beside the audit modules so
 * the runnable job and its spec share one implementation.
 */

/** Host, port and database of `databaseUrl`, with no credential in it. */
export function databaseTargetLabel(databaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    return '(unparsed DATABASE_URL)';
  }
  if (!parsed.hostname) return '(unparsed DATABASE_URL)';
  const port = parsed.port ? `:${parsed.port}` : '';
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  return database
    ? `${parsed.hostname}${port}/${database}`
    : `${parsed.hostname}${port}`;
}
