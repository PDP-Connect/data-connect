// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The fixed dedicated database and the per-file database names allocated by
 * `scripts/run-tests.ts`. Keep this grammar narrow: it is an authorization
 * boundary for real-Postgres test lanes, not a general Postgres URL parser.
 *
 * The grammar is structural, matching
 * `deriveDedicatedPostgresDbNameForFile`'s exact three-part shape
 * (`scripts/dedicated-postgres-db-name.ts`) rather than one loosely bounded
 * middle blob, so it cannot be satisfied by an arbitrary unbounded name that
 * merely happens to end in alphanumerics:
 *
 *   pdpp_test_<base:1-38 chars>_<runnerId:8 hex chars>_<counter:base36>
 *
 *   - `base` (file-derived, `.slice(0, 38)`) is capped at 38 chars.
 *   - `runnerId` is always exactly 8 lowercase hex chars
 *     (`randomBytes(4).toString("hex")`) — fixed-length, not bounded-range,
 *     so it cannot be confused with the adjacent free-form segments.
 *   - `counter` is `fileCounter.toString(36)` — BASE-36, so it contains
 *     lowercase LETTERS (`a`-`z`) once the counter passes 9, not only
 *     digits. A prior `[1-9][0-9]*` (decimal-only) pattern here rejected
 *     every allocation past the ninth in a run, which every real test suite
 *     reaches almost immediately. Requiring the runnerId as its own fixed
 *     8-hex-char anchor immediately before it (rather than folding it into
 *     one loosely bounded blob) is what keeps a base-36 counter from being
 *     confused with an arbitrary trailing word.
 *
 * (See `test/run-tests-dedicated-postgres-db-name-grammar.test.ts` for the
 * mutation proof that a narrower or looser grammar fails deterministically
 * in either direction — rejecting real names, or accepting unbounded ones.)
 */
export function isDedicatedPostgresTestDatabaseName(candidate: string): boolean {
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  return candidate === "pdpp_test" || /^pdpp_test_[a-z0-9_]{1,38}_[0-9a-f]{8}_[a-z0-9]+$/.test(candidate);
}

/**
 * Why `candidate` is not the dedicated test listener's address, naming the rule
 * it breaks, or null when it is that address: scheme `postgresql://`, host
 * 127.0.0.1, port 55447, user `postgres`, no query string or fragment, and the
 * fixed database or a per-file database name. The reason never repeats the URL,
 * which can carry a password.
 */
export function dedicatedPostgresTestUrlRejection(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "postgresql:") {
      return `the scheme must be postgresql:// (got ${parsed.protocol}//)`;
    }
    if (parsed.hostname !== "127.0.0.1") {
      return "the host must be 127.0.0.1";
    }
    if (parsed.port !== "55447") {
      return `the port must be 55447 (got ${parsed.port || "none"})`;
    }
    if (decodeURIComponent(parsed.username) !== "postgres") {
      return "the user must be postgres";
    }
    // `pg` applies query-string connection options after parsing authority
    // and the path. Reject them entirely so they cannot redirect the
    // effective host, port, user, or database for a real-Postgres lane.
    if (parsed.search || parsed.hash) {
      return "it must have no query string or fragment";
    }
    if (!isDedicatedPostgresTestDatabaseName(decodeURIComponent(parsed.pathname.slice(1)))) {
      return "the database must be pdpp_test or a per-file pdpp_test_<name>_<8 hex>_<counter> name";
    }
    return null;
  } catch {
    return "it is not a URL";
  }
}

/**
 * The address a PostgreSQL test may use, from the value of a test-URL
 * environment variable.
 *
 * - Not set (undefined): returns null. The PostgreSQL tests skip, which
 *   is right when no PostgreSQL was asked for.
 * - Set and the dedicated listener's address: returns it unchanged. The tests run.
 * - Set but rejected: throws, naming the rule it broke. A set address is a
 *   request for PostgreSQL tests, so skipping them would report a pass that
 *   proved nothing (a wrong port or `postgres://` once cut a run to 24 pass
 *   and 2 skipped instead of 27 pass). Credentials stay in the process
 *   environment instead of being repeated in source, reports, or receipts.
 */
export function dedicatedPostgresTestUrl(
  candidate: string | undefined,
  variable = "PDPP_TEST_POSTGRES_URL"
): string | null {
  if (candidate === undefined) {
    return null;
  }
  const rejection = candidate.trim() === "" ? "the address is blank" : dedicatedPostgresTestUrlRejection(candidate);
  if (rejection) {
    throw new Error(
      `${variable} is set but is not the dedicated PostgreSQL test address: ${rejection}. ` +
        "Unset it to skip the PostgreSQL tests, or use the URL scripts/ci/setup-ci-env.sh --postgres provides."
    );
  }
  return candidate;
}
