// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Review each file and its imports before extending either set. Unknown files
// retain an outer database; this is not a filename/backend-name heuristic.
const NO_DATABASE = new Set([
  "test/backup-table-inventory.test.ts",
	"test/postgres-template-event-trigger-guard.test.ts",
  "scripts/run-tests-file-concurrency-cap.test.ts",
  "scripts/run-tests-resource-policy.test.ts",
]);
const HELPER_OWNED = new Set([
  // These files use the base URL only for the helper's sentinel and CREATE/DROP access;
  // application state lives in child databases owned by withTemporaryPostgresDatabase.
  "test/search-lexical-catch-up-cost.postgres.test.ts",
  "test/rename-collision-state-space.test.ts",
  "test/local-device-coverage-revision-atomicity.test.ts",
  "test/records-fanin-core-conformance.test.ts",
  "test/connector-install-postgres.test.ts",
  "test/auth-kill-boundaries.test.ts",
  "test/retired-connector-id-migration-postgres.test.ts",
  "test/postgres-boot-migration-resume.test.ts",
  "test/ref-connectors-record-corpus-independence.test.ts",
  "test/ref-connectors-retained-count-summary-profile.test.ts",
  "test/lifecycle-await-races.test.ts",
  "test/connector-source-identity-move.test.ts",
  "test/device-ingest-conformance.test.ts",
  "test/postgres-record-index-bootstrap.test.ts",
]);

export function needsOuterPostgresDatabase(file: string): boolean {
  return !(NO_DATABASE.has(file) || HELPER_OWNED.has(file));
}

export function needsPostgresRestoreDatabase(file: string): boolean {
  return file === "test/backup-table-inventory-postgres.test.ts";
}
