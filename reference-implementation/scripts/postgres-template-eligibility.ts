// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The explicit registry of which Postgres-backed test files may clone their
 * scratch database(s) from the per-run schema template
 * (scripts/postgres-test-template.ts) instead of paying a real, from-scratch
 * `initPostgresStorage` bootstrap.
 *
 * DEFAULT IS COLD. A file not listed in `POSTGRES_TEMPLATE_ELIGIBLE_FILES`
 * gets a cold, from-scratch bootstrap for every scratch database it creates
 * via `withTemporaryPostgresDatabase` or the per-file database `run-tests.ts`
 * allocates -- templating is opt-in per file, not opt-out. This is the
 * reviewer-required repair for the prior scheme, which defaulted every
 * shared-helper caller to the template and let cold-bootstrap, migration,
 * recovery, receipt, and deadlock authority tests silently skip the exact
 * code path they exist to exercise.
 *
 * A file earns a place on this list only when its own tests do not observe
 * or depend on schema being built from nothing -- they use Postgres as an
 * ordinary fixture for application-level behavior (routing, credential
 * state, EXPLAIN-plan index usage, ingest conformance, etc.), not as the
 * subject under test. See `test/postgres-template-eligibility-inventory.test.ts`
 * for the machine-checked half of this contract: every Postgres-profile test
 * file must appear on exactly one of this list or
 * `POSTGRES_TEMPLATE_COLD_REQUIRED_FILES`, and a cold-required file listed
 * here (or missing from both) fails the inventory test.
 */
export const POSTGRES_TEMPLATE_ELIGIBLE_FILES: readonly string[] = [
  // How a long history goes on over several runs, on an installed source; the schema is only a fixture.
  "test/history-import-end-to-end.test.ts",
  // What a search by date finds on seeded SQLite/Postgres, not schema bootstrap.
  "test/explore-word-search.test.ts",
  // Same process-wire and durable diagnostic journeys on seeded SQLite/Postgres, not schema bootstrap.
  "test/collection-profile-020.test.ts",
  "test/collection-profile-owner-journey.test.ts",
  // What an app's stream list holds, on one seeded source; the schema is only a fixture.
  "test/stream-list-backend-parity.test.ts",
  // Which streams a new source starts with, on a seeded connector; the schema is only a fixture.
  "test/off-at-first-new-source.test.ts",
  // Which saved key lets a person start a sync, on seeded sources; the schema is only a fixture.
  "test/saved-extra-capture.test.ts",
  "test/saved-key-manual-start.test.ts",
  // What an uninstall keeps of a removed source, on a seeded store; the schema is only a fixture.
  "test/uninstall-keeps-removed-source-records.test.ts",
  // When a sync may delete records of a seeded store; the schema is only a fixture.
  "test/requested-deletions.test.ts",
  // What an incomplete sync may change in a seeded store; the schema is only a fixture.
  "test/partial-read-rules.test.ts",
  "test/accepted-provider-native-consent.test.ts",
  "test/acknowledged-loss-store-postgres.test.ts",
  "test/connector-auto-update-state-postgres.test.ts",
  // Evaluates the grant time-range SQL expression on a seeded row; Postgres is a fixture, not the schema-bootstrap subject.
  "test/grant-time-range-values.test.ts",
  // Seeds connections and records as a fixture for the person filter on explore reads, not schema bootstrap.
  "test/person-scope.test.ts",
  // When a new access token ends, on seeded grants; Postgres is a fixture, not the schema-bootstrap subject.
  "test/access-token-end.test.ts",
  // Refusals and the clean-up under reserved client names, on seeded rows; Postgres is a fixture, not the schema-bootstrap subject.
  "test/reserved-client-names.test.ts",
  // Reads the finished schema to check the person-scope table classification; the template is that same schema.
  "test/person-scope-ratchet.test.ts",
  // Uses PostgreSQL as a fixture for commit-before-spawn of the authority record, not for schema bootstrap.
  "test/effective-authority-postgres.test.ts",
  "test/active-run-summary-zero-spine.test.ts",
  "test/agent-cli.test.ts",
  "test/agent-connect-absent-only-expiry.test.ts",
  // Application queries use seeded storage; none of these tests exercise schema bootstrap.
  "test/app-access.test.ts",
  "test/app-ending-disposition-postgres.test.ts",
  "test/consent-account-choice.test.ts",
  "test/package-ending-by-grant-ids.test.ts",
  "test/app-history-answers.test.ts",
  "test/app-history.test.ts",
  "test/app-looked-at.test.ts",
  // The dry-run store is read against a fixture database to show it cannot write; not schema bootstrap.
  "test/client-domain-verification.test.ts",
  "test/history-date-bounds.test.ts",
  // Reads seeded served events before and after the background index build; the build is not part of schema bootstrap.
  "test/home-reads-combination-index.test.ts",
  // Lists seeded records before and after the background index build; the build is not part of schema bootstrap.
  "test/records-list-order-index.test.ts",
  "test/record-event-day-index.test.ts",
  // Saves batches of records on a seeded source; the schema is only a fixture.
  "test/grouped-record-save.test.ts",
  "test/record-save-cost.postgres.test.ts",
  // Sends changed copies of seeded records; Postgres is a fixture, not the schema-bootstrap subject.
  "test/append-only-records.test.ts",
  "test/ref-app-history.test.ts",
  "test/grant-consent-storage.test.ts",
  // Run-list pagination over seeded spine events; Postgres is a fixture, not the schema-bootstrap subject.
  "test/ref-spine-correlations-status-pagination.test.ts",
  // One connection's run list over seeded spine events; Postgres is a fixture, not the schema-bootstrap subject.
  "test/postgres-connection-run-list-cost.test.ts",
  "test/sync-history.test.ts",
  // Run-outcome aggregates over seeded spine events; Postgres is a fixture, not the schema-bootstrap subject.
  "test/run-record-outcomes-scoping.test.ts",
  // Run-summary reads of seeded spine events; Postgres is a fixture, not the schema-bootstrap subject.
  "test/run-ingest-wait-fact.test.ts",
  "test/run-records-not-updated.test.ts",
  "test/orphaned-record-check.test.ts",
  // Checks the limits a write sets on its connection; Postgres is a fixture, not the schema-bootstrap subject.
  "test/postgres-transaction-write-hold.test.ts",
  "test/web-push-key-config-postgres.test.ts",
  // Approval request rows on a seeded database; the code collision and expiry sweeps do not need schema bootstrap.
  "test/approval-user-code-collision.test.ts",
  "test/approval-review-seam.test.ts",
  "test/auth-consent-device-postgres-path.test.ts",
  // Uses Postgres as a fixture for process-kill recovery of auth rows, not as the subject of schema bootstrap.
  "test/auth-kill-boundaries.test.ts",
  // Puts older rows into a finished schema and opens it again; the row upgrades are the subject, not schema bootstrap.
  "test/grant-required-fields-upgrade.test.ts",
  "test/stored-access-tokens.test.ts",
  "test/history-token-upgrade.test.ts",
  // Uses Postgres for the statements a start runs over history, not as the subject of schema bootstrap.
  "test/start-reads-little-history.test.ts",
  // Uses Postgres as a fixture for process-kill recovery of revocation cascades, not as the subject of schema bootstrap.
  "test/auth-revocation-atomicity.test.ts",
  // Uses Postgres as a fixture for grant end-date enforcement over refresh and introspection, not as the subject of schema bootstrap.
  "test/grant-expiry-refresh.test.ts",
  // Uses PostgreSQL as a revocation fixture; it does not test schema bootstrap.
  "test/legacy-grant-revoke.test.ts",
  // Replaces storage between two identical-schema databases; tests generation fencing, not schema bootstrap.
  "test/lifecycle-await-races.test.ts",
  // Opens two separately cloned databases; tests generation fencing, not schema bootstrap.
  "test/lifecycle-race-guards.test.ts",
  // Uses Postgres as a fixture for the boot drift repair query, not schema bootstrap.
  "test/boot-orphan-run-history-projection.test.ts",
  // Starts the server program again and again on one store; what a start does with earlier syncs is the subject, not schema bootstrap.
  "test/source-hold-real-server.test.ts",
  "test/source-hold-end-to-end.test.ts",
  "test/browser-surface-external-loss-receipt-atomicity.test.ts",
  "test/browser-surface-readiness-generation-atomicity.test.ts",
  "test/browser-surface-replacement-correction-artifact.test.ts",
  "test/browser-surface-replacement-ledger-store.test.ts",
  "test/changes-since-token-expiry.test.ts",
  "test/checkpoint-dependency-profile-conformance-postgres.test.ts",
  "test/checkpoint-withhold-store.test.ts",
  "test/client-connector-postgres-path.test.ts",
  // Writes records through the notice hook; Postgres is a fixture, not the schema-bootstrap subject.
  "test/client-event-limited-grants.test.ts",
  "test/client-event-subscription-store-postgres.test.ts",
  "test/compact-record-history.test.ts",
  "test/connector-attention-store.test.ts",
  // Exercises install, lock and post-install repair behavior over seeded data, not schema bootstrap.
  "test/connector-install-postgres.test.ts",
  "test/connector-lifecycle-lock-pool-bound.test.ts",
  // Install-to-registry journey over a fresh database: Postgres is a fixture for registration and reuse, not schema bootstrap.
  "test/connector-install-registry-integration.test.ts",
  "test/connector-install-sql-persistence.test.ts",
  "test/connector-instance-config-store-postgres-race.test.ts",
  "test/connector-instance-credential-revoke-postgres.test.ts",
  "test/connector-instance-delete-upsert-two-process-race.test.ts",
  "test/connector-instance-delete-vs-queued-write-fence.test.ts",
  // Lock order of real writers over a seeded connection; Postgres is a fixture, not the schema-bootstrap subject.
  "test/connection-row-lock-order.test.ts",
  "test/connector-instance-record-ingest-admission.test.ts",
  "test/connector-instance-revoked-write-refusal.test.ts",
  "test/connector-instance-writer-paths.test.ts",
  "test/connector-maintenance-cursor-postgres-race.test.ts",
  "test/connector-manifest-revision-fence.test.ts",
  // Uses Postgres as a fixture for the diagnostic run store's writes, retention and locking, not schema bootstrap.
  "test/connector-observation-store.test.ts",
  // Registration identity boundary: Postgres is a fixture for the connectors row and its persist guard.
  "test/connector-source-identity-boundary.test.ts",
  // Ordinary identity cases clone; the four explicit boot-migration cases keep cold databases.
  "test/connector-source-identity-move.test.ts",
  "test/connector-summary-dirty-hooks.test.ts",
  "test/connector-summary-evidence-admitted-unit-postgres.test.ts",
  "test/connector-summary-evidence-canonical-count-cancel-isolation.test.ts",
  "test/connector-summary-evidence-direct-write-source-revision-detection.test.ts",
  "test/connector-summary-evidence-engine-n-slope-postgres.test.ts",
  "test/connector-summary-evidence-fold-budget-resume.test.ts",
  "test/connector-summary-evidence-midloop-yield-postgres.test.ts",
  "test/connector-summary-evidence-scoped-fold-unrelated-terminal-history.test.ts",
  "test/connector-summary-evidence-scoped-route-n-slope.test.ts",
  "test/connector-summary-evidence-statement-timeout-swallow.test.ts",
  "test/connector-summary-evidence-throughput-integration.test.ts",
  "test/connector-summary-fold-fleet-scope-contamination.test.ts",
  "test/connector-summary-fold-page-scope-zero-history-reproduction.test.ts",
  "test/connector-summary-read-model.test.ts",
  // Recount mark after a connector update: Postgres is a fixture for the evidence row it marks and clears, not schema bootstrap.
  "test/connector-summary-recount-after-update-postgres.test.ts",
  "test/connector-summary-repair-backoff-postgres.test.ts",
  "test/connector-summary-repair-prescan-ordering-postgres.test.ts",
  "test/connector-summary-stream-facts-monotonic-postgres.test.ts",
  "test/connector-summary-stream-facts-reliability-postgres.test.ts",
  // Exercises challenge persistence, expiry, and single-use decisions, not schema bootstrap or migration.
  "test/consent-challenge-store-postgres-path.test.ts",
  // Sweeps abandoned challenge rows on a seeded database, not schema bootstrap.
  "test/consent-challenge-expiry-sweep.test.ts",
  "test/controller-browser-surface-leases-postgres.test.ts",
  "test/controller-phantom-active-run.test.ts",
  "test/credential-state-attribution-postgres.test.ts",
  "test/detail-gap-recovered-race.test.ts",
  "test/device-batch-summary-evidence-convergence.test.ts",
  "test/device-enroll-postgres-admission-decoupling.test.ts",
  "test/device-exporter-postgres-proof.test.ts",
  "test/device-exporter-store-by-connector-scoped-ingest-outcome-summary.test.ts",
  "test/device-exporter-store.test.ts",
  "test/device-silence-postgres.test.ts",
  "test/device-ingest-attempt-context-store.test.ts",
  "test/device-ingest-conformance.test.ts",
  "test/direct-token-audit-atomicity-postgres.test.ts",
  "test/error-code-query-not-found.test.ts",
  "test/first-party-owner-credential-reuse.test.ts",
  "test/grant-lifecycle-expired-reporting.test.ts",
  "test/grant-scoped-state-postgres-routing.test.ts",
  "test/ingest-dirty-terminal-postgres-parity.test.ts",
  "test/introspection-manifest-fail-closed.test.ts",
  "test/legacy-profile-slack-run-postgres.test.ts",
  "test/legacy-upgrade-preservation-postgres.test.ts",
  "test/lexical-index-skip-unchanged-postgres.test.ts",
  "test/live-shadow-comparison.test.ts",
  // Postgres is a fixture for the collection-revision fence read, not the schema bootstrap under test.
  "test/local-device-coverage-state-commit-postgres.test.ts",
  "test/manual-upload-artifact-store-postgres.test.ts",
  "test/oauth-code-delivery-atomicity.test.ts",
  "test/owner-connection-delete-orphans.test.ts",
  "test/owner-connection-revoke-credential-postgres.test.ts",
  "test/owner-device-approval-atomicity.test.ts",
  // Exercises the per-owner code-guess budget on a seeded database, not schema bootstrap.
  "test/owner-device-code-guess-budget.test.ts",
  "test/owner-ending-storage-postgres.test.ts",
  "test/owner-password-verifier.test.ts",
  "test/owner-session.test.ts",
  "test/owner-token-malformed-expiry.test.ts",
  "test/pairwise-as-context.test.ts",
  "test/pairwise-renamed-source-authority.test.ts",
  "test/physical-footprint-helper.test.ts",
  "test/polyfill-manifest-reconcile-bounded-work-postgres.test.ts",
  "test/postgres-bulk-lane-isolation.test.ts",
  "test/postgres-expand-hydration.test.ts",
  "test/postgres-lexical-backend-state.test.ts",
  "test/postgres-query-bounded.test.ts",
  // Live history pruning over seeded records; does not observe schema bootstrap.
  "test/postgres-record-prune-anchor.test.ts",
  "test/postgres-records-ingest-noop.test.ts",
  "test/postgres-records-version-floor.test.ts",
  // Plans the relationship reads over seeded child rows and builds one index with the operator command; compares the bootstrap fingerprint only with itself, observes no bootstrap or migration.
  "test/postgres-relation-key-index.test.ts",
  "test/postgres-runtime-storage.test.ts",
  // Requires the runner's untouched clone to observe the startServer skip and its mismatch fallbacks.
  "test/postgres-template-startup-bootstrap.postgres.test.ts",
  "test/postgres-semantic-existing-keys-bounded.test.ts",
  "test/postgres-stream-summary-grant-visibility.test.ts",
  "test/postgres-test-database-guard.test.ts",
  // Reads source files only; it opens no database.
  "test/postgres-connection-paths-static.test.ts",
  "test/postgres-transaction-connector-instance-lock.test.ts",
  "test/provider-app-config-store-postgres.test.ts",
  "test/provider-invalidation-proof-store-postgres.test.ts",
  "test/reconcile-active-summary-evidence-oracle.test.ts",
  "test/reconcile-schedule-and-lifecycle-checkpoints.test.ts",
  "test/reconcile-summary-evidence-failure-persistence-postgres.test.ts",
  "test/record-expand-instance-authorization.test.ts",
  // HTTP reads with owner auth off over seeded people; does not observe schema bootstrap.
  "test/people-read-open-mode.test.ts",
  "test/people-provider-sign-in.test.ts",
  // Turning the sign-in service off over seeded people; does not observe schema bootstrap.
  "test/people-provider-turn-off.test.ts",
  "test/people-provider-contract.test.ts",
  // Authorization and effects over seeded people; does not test schema bootstrap.
  "test/people-risks.test.ts",
  // Person isolation over fresh seeded worlds; does not observe schema bootstrap.
  "test/people-server-isolation.test.ts",
  "test/people-server-isolation-routes-1.test.ts",
  "test/people-server-isolation-routes-2.test.ts",
  "test/people-server-isolation-routes-3.test.ts",
  "test/people-server-isolation-routes-4.test.ts",
  // Consent visibility and refusals over fresh seeded people; does not observe schema bootstrap.
  "test/people-consent-option-c.test.ts",
  // Live stream attach and delivery over fresh seeded people; does not observe schema bootstrap.
  "test/people-live-open.test.ts",
  // EXPLAIN-plan index use of the removed-source probe, and the store refusing to activate a recovered fragment.
  "test/people-first-invite-removed-source-probe.test.ts",
  "test/recovered-fragment-never-collects.test.ts",
  "test/record-field-window-substrate.test.ts",
  "test/record-first-copied-time.test.ts",
  "test/record-live-counts.test.ts",
  // Counts and lists over seeded records on a scratch database; does not observe schema bootstrap.
  "test/record-reads-in-turns.test.ts",
  "test/record-rejection-store.test.ts",
  "test/record-reset-generation-checkpoint.test.ts",
  "test/record-version-stats.test.ts",
  "test/record-window-count-parity.test.ts",
  // Reads seeded records under different session time zones; Postgres is a fixture, not the schema-bootstrap subject.
  "test/records-time-constraint-session-zone.test.ts",
  // Reads seeded records under different session time zones and DateStyles; Postgres is a fixture, not the schema-bootstrap subject.
  "test/records-time-constraint-type-and-leap.test.ts",
  // Uses PostgreSQL as a fixture for the pushed request_uri claim, not for schema bootstrap.
  "test/par-standard-request.test.ts",
  // Reads approval rows and registered clients from seeded storage, not schema bootstrap.
  "test/ref-approvals-list-client-identity.test.ts",
  "test/records-delete-postgres-routing.test.ts",
  // Fan-in read conformance over seeded records on a scratch database; does not observe schema bootstrap.
  "test/records-fanin-core-conformance.test.ts",
  "test/records-fanin-core-http.test.ts",
  // Child processes ingest into a scratch database and are killed; does not observe schema bootstrap.
  "test/records-ingest-kill-durability.test.ts",
  // List pagination over seeded records on a scratch database; does not observe schema bootstrap.
  "test/records-null-cursor-pagination.test.ts",
  // Child processes ingest into a scratch database; does not observe schema bootstrap.
  "test/records-version-allocation-contention-postgres.test.ts",
  // Child processes tear down a seeded scratch database and are killed; does not observe schema bootstrap.
  "test/records-teardown-failure-matrix.test.ts",
  "test/recovery-bounded-reads.test.ts",
  // Quarantine compare-and-swap race over a seeded gap; does not observe schema bootstrap.
  "test/recovery-quarantine-race-postgres.test.ts",
  "test/ref-connectors-identity-inventory-profile.test.ts",
  "test/ref-connectors-identity-page-filter-explain.test.ts",
  "test/ref-connectors-identity-page-set-scope-explain.test.ts",
  "test/ref-connectors-list-connector-id-filter.test.ts",
  "test/ref-connectors-list-page-route-parity.test.ts",
  "test/ref-connectors-list-unbounded-scale.test.ts",
  "test/ref-connectors-record-corpus-independence.test.ts",
  "test/ref-connectors-retained-count-summary-profile.test.ts",
  "test/ref-connectors-retained-count-summary-route-parity.test.ts",
  "test/ref-source-webhook-route.test.ts",
  "test/retained-size-read-model.test.ts",
  // Counts statements over seeded records; Postgres is a fixture, not the schema-bootstrap subject.
  "test/explore-browse-badge-query-cost.test.ts",
  "test/explore-new-records-cap.test.ts",
  "test/explore-placement-index-fallback.test.ts",
  "test/explore-undated-count-cap.test.ts",
  // Drops one column from a booted schema to model an older database; the boot it checks starts from that.
  "test/records-placement-columns-boot-lock.test.ts",
  // Uses PostgreSQL as a fixture for a forced ingest 503 and its event identity, not schema bootstrap.
  "test/rs-ingest-systemic-failure-server-log.test.ts",
  "test/rs-explore-list-partitions-loose-scan.test.ts",
  "test/rs-explore-record-buckets.test.ts",
  "test/rs-explore-record-buckets-zone.test.ts",
  "test/rs-explore-snapshot-at-capture-time.test.ts",
  "test/rs-explore-timeline-b1-b2-b3-regression.test.ts",
  "test/rs-explore-timeline-conformance.test.ts",
  "test/rs-explore-upcoming-concurrency.test.ts",
  "test/rs-explore-upcoming-reachability.test.ts",
  "test/rs-ingest-systemic-failure-contract.test.ts",
  "test/run-connection-identity-postgres.test.ts",
  "test/runtime-cancel-ingest-commit-boundary-probe.test.ts",
  "test/runtime-cursor-audit-fact.test.ts",
  // Manifest-drift checkpoint withholding over a disposable fixture; does not observe schema bootstrap.
  "test/runtime-ingest-manifest-drift.test.ts",
  "test/runtime-record-rejection-system-journey.test.ts",
  // Verifies child ingest before parent checkpoint commit, not schema bootstrap or migration.
  "test/runtime-stream-collection-failed-commit.test.ts",
  // Which days a failing source is tried again, on seeded run history; the schema is only a fixture.
  "test/scheduler-daily-slot.test.ts",
  // Sets the number counters of tables it fills itself and reads the finished schema; the template is that same schema.
  "test/migrate-storage-id-counters.test.ts",
  "test/scheduler-dispatch-wedge-health-reason.test.ts",
  "test/scheduler-owner-isolation.test.ts",
  "test/scheduler-store-reset-state-admission.test.ts",
  "test/scheduler-store-semantic-surface.test.ts",
  // Records and index entries are seeded fixtures; no test depends on schema bootstrap.
  "test/semantic-older-field-entries.test.ts",
  // Records, connections and index entries are seeded fixtures; no test depends on schema bootstrap.
  "test/search-connection-listing.test.ts",
  // Reads dirty scopes it seeds itself, not schema bootstrap.
  // Reads queue rows after version-only publications over seeded metadata, not schema bootstrap.
  "test/manifest-derived-repair-plan.postgres.test.ts",
  "test/search-index-blocked-connectors.test.ts",
  // Reads progress and dirty rows it seeds itself, not schema bootstrap.
  "test/search-index-health-readout.test.ts",
  "test/search-index-dirty-parked-list.postgres.test.ts",
  "test/search-index-lexical-resume.postgres.test.ts",
  "test/search-large-library-postgres.test.ts",
  "test/search-lexical-catch-up-cost.postgres.test.ts",
  // Records and index rows are seeded fixtures; no test depends on schema bootstrap.
  "test/search-lexical-statement-limit.postgres.test.ts",
  "test/search-words-upgrade.postgres.test.ts",
  "test/search-index-reconcile-scope-isolation.postgres.test.ts",
  "test/search-index-repair-correctness.postgres.test.ts",
  "test/search-index-repeated-rebuild.postgres.test.ts",
  "test/search-index-position.postgres.test.ts",
  // Lexical cleanup debt over seeded rows; does not observe schema bootstrap.
  "test/search-reconcile-g1-postgres.test.ts",
  // Semantic cleanup debt over seeded vectors; does not observe schema bootstrap.
  "test/search-reconcile-g2-postgres.test.ts",
  // Dirty-scope bookkeeping over seeded rows; does not observe schema bootstrap.
  "test/search-reconcile-not-the-scopes-fault.test.ts",
  // The word check over seeded records; the new column is part of the finished schema, not the subject.
  "test/search-word-check-repeat.test.ts",
  "test/setup-binding-promotion.test.ts",
  "test/source-declaration-trust.test.ts",
  "test/source-field-name-records-parity.test.ts",
  "test/source-kind-runtime-neutrality.test.ts",
  "test/source-webhook-event-store.test.ts",
  "test/source-webhook-run-receipt.test.ts",
  "test/sources-visible-identity-page-postgres.test.ts",
  "test/storage-mode-startup-boundary.test.ts",
  "test/stream-evidence-run-registry-store-postgres.test.ts",
  "test/terminal-run-commit-collector-restart.test.ts",
  "test/terminal-run-commit-store-postgres.test.ts",
  "test/web-push-notifications.test.ts",
];

/**
 * Test files whose own tests directly exercise cold-bootstrap, migration
 * execution/ordering, crash recovery, receipt/evidence-tied-to-migration, or
 * deadlock-retry behavior on a from-scratch (or explicitly re-bootstrapped)
 * database. These files must NEVER resolve to the template path -- see the
 * inventory test for the fail-closed check.
 */
export const POSTGRES_TEMPLATE_COLD_REQUIRED_FILES: readonly string[] = [
  // Checks a statistics object that the bootstrap itself creates.
  "test/postgres-lexical-scope-statistics.test.ts",
  // Exercises the real bootstrap trigger and online-index DDL on a fresh schema: the bootstrap is the subject.
  "test/postgres-bootstrap-online-ddl-live-postgres.test.ts",
  // Bootstraps a fresh database, then asserts a second migration run issues no schema change: the bootstrap is the subject.
  "test/postgres-bootstrap-steady-state-ddl-live-postgres.test.ts",
  // Lock-order and family-lock authority: the deadlock cannot be shown on a schema cloned from a template.
  "test/access-family-lock.test.ts",
  "test/access-lock-order.test.ts",
  // Builds a records index against the fence's lock and needs the deadlock on a database no earlier run has touched.
  "test/people-fence-index-build.test.ts",
  // Puts an older version's triggers back and installs this version's again: the bootstrap is the subject.
  "test/save-triggers-version-change.postgres.test.ts",
  // Starts a server on a table of an older version: the change that the bootstrap makes to it is the subject.
  "test/word-search.postgres.test.ts",
  // Verifies dirty-mark behavior on a cold scratch database for both backend call paths.
  "test/search-index-dirty-mark-behavior.postgres.test.ts",
  "test/absent-only-grant-expiry-postgres.test.ts",
  "test/backup-table-inventory-postgres.test.ts",
  "test/browser-surface-lease-store.test.ts",
  "test/connector-detail-gap-permanent-store.test.ts",
  "test/connector-detail-gap-store.test.ts",
  "test/connector-instance-store.test.ts",
  "test/connector-instances-status-draft-migration.test.ts",
  "test/connector-summary-evidence-canonical-count-repair-index.test.ts",
  "test/connector-summary-evidence-lifecycle-seq-index.test.ts",
  "test/connector-summary-source-revision.test.ts",
  "test/device-ingest-reservation-migration.test.ts",
  // Start with an empty inventory and enroll both accounts through the server on a fresh database.
  "test/owner-connection-intent.test.ts",
  // Exercises the owner-choice table and app read path on a fresh schema.
  "test/owner-show-on-today-app-read.test.ts",
  // Fences issuance writers while the cutover migration snapshots source tables.
  "test/issuance-cutover.test.ts",
  // Closes and bootstraps the database again to prove that lifecycle history and credentials survive a restart.
  "test/grant-lifecycle-storage-postgres.test.ts",
  // Two migration cases need cold schemas: legacy-column rebootstrap and the collection-revision upgrade.
  "test/local-device-coverage-revision-atomicity.test.ts",
  // Drops the wrong_attempts column and re-bootstraps to prove a database from before the column gains it.
  "test/owner-device-wrong-code-budget.test.ts",
  // Reopens a scratch database to exercise rename receipts and installs a delete-failure trigger.
  "test/manual-import-set-lifecycle.test.ts",
  // Runs source removal and receipt reuse through a complete server on a fresh database.
  "test/manual-upload-draft-connection-route.test.ts",
  // Moves a SQLite database into an empty PostgreSQL one; the move builds the schema.
  "test/migrate-storage-records-renamed.test.ts",
  "test/migrate-storage-move.test.ts",
  "test/migrate-storage-rebuilt.test.ts",
  // Reopens a managed desktop's database after People enrollment; startup and restart are under test.
  "test/desktop-startup-identity.test.ts",
  // Reopens old identity schemas and exercises migration rollback and recovery.
  "test/pairwise-grant-generation.test.ts",
  // Builds a prototype-shaped identity ledger before the real schema bootstrap.
  "test/pairwise-identity-foundation.test.ts",
  // Deletes the connectors it registers from a dedicated database.
  "test/polyfill-manifest-reconcile-device-profiles.test.ts",
  "test/polyfill-manifest-reconcile-invalidation-postgres.test.ts",
  "test/postgres-blob-publication-conflict.test.ts",
  "test/postgres-boot-migration-resume.test.ts",
  "test/postgres-bootstrap-deadlock-retry.test.ts",
  "test/postgres-derived-index-maintenance.test.ts",
  "test/postgres-hnsw-postlisten.test.ts",
  "test/postgres-run-history-index-maintenance.test.ts",
  "test/postgres-retired-indexes.test.ts",
  "test/postgres-semantic-startup-proof.test.ts",
  // Boots the real server entry point and the storage bootstrap on an unmarked, empty database.
  "test/postgres-process-role-guard.test.ts",
  "test/postgres-orphan-blob-reclaim.test.ts",
  "test/postgres-record-index-bootstrap.test.ts",
  "test/postgres-record-index-idempotency-oracle.test.ts",
  "test/postgres-record-index-repair-oracle.test.ts",
  // Rebuilds the semantic table into its legacy key layout, then reruns the cutover and bootstrap.
  "test/postgres-semantic-c-key-cutover.test.ts",
  "test/postgres-semantic-pgvector.test.ts",
  // Verifies scope-index bootstrap identity and replacement of a bad definition.
  "test/postgres-semantic-scope-index-idempotence.test.ts",
  "test/postgres-template-eligibility-migration-mutation-control.test.ts",
  "test/records-instance-stream-id-keyset-index.test.ts",
  // One case reruns bootstrap for migration receipts; direct migration cases opt into clones.
  "test/rename-collision-state-space.test.ts",
  // Re-runs the bootstrap backfill over ownerless legacy rows on one- and two-person installs.
  "test/people-legacy-backfill-postgres.test.ts",
  // Boots a server on a from-scratch database and checks the identity pin it records there.
  "test/instance-identity-pin.test.ts",
  "test/people-retained-size-total.test.ts",
  // Drops the name_source column and re-runs the bootstrap migration over legacy names.
  "test/people-oidc-profile.test.ts",
  // Runs the retired-id rename and its ledger receipt on a from-scratch database.
  "test/retired-connector-id-migration-postgres.test.ts",
  "test/rs-opaque-cursors.test.ts",
  // Drops the actor_type column and re-runs the bootstrap migration.
  "test/run-history-actor-provenance.test.ts",
  "test/run-history-completed-at-fleet-migration.test.ts",
  "test/run-history-device-run-provenance-migration.test.ts",
  // Exercises bounded boot retries and cursor recovery after run_history lock timeouts.
  "test/run-history-device-run-provenance-migration-deadlines.test.ts",
  "test/run-history-duplicate-run-id-identity.test.ts",
  "test/run-history-interrupted-migration-reconciliation.test.ts",
  "test/run-history-terminal-count-keeps-running-count.test.ts",
  "test/run-history-writer-authority.test.ts",
  // Re-runs the schema bootstrap over a seeded legacy table.
  "test/search-index-null-parked.test.ts",
  // Drops the two schedule-generation columns, then re-runs the bootstrap upgrade and its one-time stamp.
  "test/scheduler-generation-postgres-upgrade.test.ts",
  "test/semantic-index-skip-unchanged-postgres.test.ts",
  // Exercises additive semantic input-identity migration and real publication.
  "test/semantic-startup-backfill-catches-crash-abandoned-record.test.ts",
  // Starts the actual server over retained state.
  "test/startup-backfill-durable-retry.test.ts",
  "test/spine-events-connector-instance-id-backfill.test.ts",
  "test/spine-source-boot-backfill.test.ts",
];

const ELIGIBLE_SET = new Set(POSTGRES_TEMPLATE_ELIGIBLE_FILES);

/** Normalize an absolute or relative filesystem path to its `test/...`-rooted repository-relative form. */
function toTestRelativePath(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/");
  if (normalized.includes("/test/")) {
    return `test/${normalized.split("/test/").at(-1)}`;
  }
  return normalized;
}

/**
 * Whether the given test file path is allowed to clone its scratch
 * database(s) from the per-run template. Cold (`false`) is the default for
 * any file not on the eligible list, including a file this registry has
 * never heard of.
 */
export function isPostgresTemplateEligibleFilePath(filePath: string): boolean {
  return ELIGIBLE_SET.has(toTestRelativePath(filePath));
}

/**
 * Whether the CURRENTLY RUNNING test file (identified by its own
 * `process.argv[1]`, which `scripts/run-tests.ts` spawns as exactly one file
 * per child process) is allowed to clone its scratch database(s) from the
 * per-run template.
 */
export function currentTestFileIsPostgresTemplateEligible(argv1: string | undefined = process.argv[1]): boolean {
  return argv1 !== undefined && isPostgresTemplateEligibleFilePath(argv1);
}
