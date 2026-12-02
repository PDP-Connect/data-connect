// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { dedicatedPostgresTestUrlRejection } from "../../server/postgres-test-database-guard.ts";

export { isDedicatedPostgresTestDatabaseName } from "../../server/postgres-test-database-guard.ts";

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
