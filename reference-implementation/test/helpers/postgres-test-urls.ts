// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { assertTestDatabaseMarker } from "../../server/postgres-test-database-guard.ts";
import { dedicatedPostgresTestUrl } from "./dedicated-postgres-test-url.ts";

async function admit(candidate: string | undefined, variable: string): Promise<string | undefined> {
  const url = dedicatedPostgresTestUrl(candidate, variable);
  if (!url) return undefined;
  await assertTestDatabaseMarker(url);
  return url;
}

// Resolve both targets before a test module can execute setup, including when
// run directly with node --test. Test files never receive the unchecked values.
export const [configuredPostgresTestUrl, configuredPostgresRestoreUrl] = await Promise.all([
  admit(process.env.PDPP_TEST_POSTGRES_URL, "PDPP_TEST_POSTGRES_URL"),
  admit(process.env.PDPP_TEST_POSTGRES_RESTORE_URL, "PDPP_TEST_POSTGRES_RESTORE_URL"),
]);
