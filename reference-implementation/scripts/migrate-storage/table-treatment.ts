// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RETIRED_STORAGE_TABLES } from "../../server/backup-table-policy.ts";

/**
 * What the move from SQLite to PostgreSQL does with each table of the backup list (`server/backup-table-policy.ts`).
 *
 * - `copied`: every value arrives as it is.
 * - `converted`: every row arrives, and at least one column changes its form on the way (JSON text to JSONB, 0/1 to
 *   BOOLEAN, or a value made for a column that only PostgreSQL has). The upgrade ledger is converted by the rule in
 *   `ledger-rule.ts`.
 * - `built again`: the target makes the rows itself from the moved records.
 * - `not moved`: only PostgreSQL has the table, or a row says nothing on another database (a lock, the place where a
 *   running process stopped, a total that nothing reads). `ROWS_LEFT_ON_PURPOSE` says why for each table of the second kind.
 * - `NOT YET`: nobody has dealt with the table. One row in it stops the move before the first write.
 *
 * A table that is added to the backup list without a line here fails `test/migrate-storage-treatment.test.ts`, and until
 * it has a line the move treats it as `NOT YET`.
 */
export type TableTreatment = "built again" | "converted" | "copied" | "not moved" | "NOT YET";

export const TABLE_TREATMENTS: Readonly<Record<string, TableTreatment>> = {
  access_token_aliases: "NOT YET",
  acquisition_batches: "converted",
  agent_connect_attempts: "NOT YET",
  as_issuance_cohort: "NOT YET",
  as_issuance_cutover: "NOT YET",
  blob_bindings: "converted",
  blobs: "copied",
  blob_uploads: "copied",
  blob_pieces: "copied",
  browser_surface_leases: "copied",
  browser_surface_replacement_receipts: "copied",
  browser_surface_replacement_selection_override_audit_outbox: "copied",
  browser_surface_replacement_selection_override_batches: "copied",
  browser_surface_replacement_selection_overrides: "copied",
  browser_surfaces: "copied",
  cimd_client_documents: "NOT YET",
  client_domain_verifications: "NOT YET",
  client_event_attempts: "NOT YET",
  client_event_queue: "NOT YET",
  client_event_subscriptions: "NOT YET",
  collection_run_sequences: "copied",
  connector_accepted_declarations: "NOT YET",
  connector_activation_source_identity_evidence: "copied",
  connector_activations: "copied",
  connector_attention_records: "converted",
  connector_auto_update_state: "copied",
  connector_checkpoint_withholds: "copied",
  connector_coverage_horizons: "copied",
  connector_definition_app_settings: "NOT YET",
  connector_definition_origins: "copied",
  connector_definition_removals: "copied",
  connector_detail_gaps: "converted",
  connector_install_catalog_state: "copied",
  connector_installs: "copied",
  connector_instance_config_current: "NOT YET",
  connector_instance_config_revisions: "NOT YET",
  connector_instance_credentials: "NOT YET",
  connector_instance_groups: "copied",
  connector_instance_tombstones: "copied",
  connector_instances: "converted",
  connector_lifecycle_locks: "not moved",
  connector_maintenance_cursor: "not moved",
  connector_observation_runs: "copied",
  connector_deletion_peaks: "copied",
  connector_requested_deletions: "copied",
  connector_schedules: "converted",
  connector_state: "converted",
  connector_summary_evidence: "built again",
  connector_summary_evidence_repair_chunk: "not moved",
  connectors: "converted",
  consent_challenges: "NOT YET",
  consent_exchange_codes: "NOT YET",
  controller_active_runs: "copied",
  controller_identity: "NOT YET",
  device_enrollment_codes: "converted",
  device_exporters: "converted",
  device_ingest_batch_outcomes: "converted",
  device_ingest_credentials: "copied",
  device_source_instances: "converted",
  explore_cursor_store: "not moved",
  grant_connector_state: "converted",
  grant_package_members: "NOT YET",
  grant_packages: "NOT YET",
  grants: "converted",
  lexical_search_index: "built again",
  lexical_search_meta: "built again",
  lexical_search_snapshots: "built again",
  manifest_write_violations: "copied",
  manual_import_sets: "copied",
  manual_upload_artifacts: "converted",
  oauth_authorization_codes: "NOT YET",
  oauth_clients: "converted",
  oauth_refresh_tokens: "NOT YET",
  owner_device_auth: "copied",
  owner_device_code_guesses: "NOT YET",
  owner_password_verifier: "copied",
  owner_sessions: "copied",
  owner_show_on_today_preferences: "converted",
  pairwise_as_instance_authority: "NOT YET",
  pairwise_as_instance_authority_versions: "NOT YET",
  pairwise_identity_deployment: "NOT YET",
  pairwise_identity_handles: "NOT YET",
  pairwise_identity_issuer_migrations: "NOT YET",
  pairwise_identity_legacy_backfills: "NOT YET",
  pairwise_identity_root_keys: "NOT YET",
  pairwise_trusted_client_sectors: "NOT YET",
  pdpp_lifecycle_client_assertions: "NOT YET",
  pdpp_lifecycle_credential_grants: "NOT YET",
  pdpp_lifecycle_credentials: "NOT YET",
  pdpp_lifecycle_grants: "NOT YET",
  pdpp_lifecycle_recovery_codes: "NOT YET",
  pdpp_lifecycle_retained_reports: "NOT YET",
  pending_consents: "converted",
  people: "copied",
  people_install_state: "copied",
  people_invites: "NOT YET",
  people_oidc_admission: "NOT YET",
  people_oidc_config: "NOT YET",
  people_oidc_identities: "NOT YET",
  people_oidc_last_groups: "NOT YET",
  people_oidc_not_let_back: "NOT YET",
  people_oidc_rule_joins: "NOT YET",
  people_oidc_turned_away: "NOT YET",
  people_sign_in_help_links: "NOT YET",
  postgres_derived_index_maintenance_receipts: "not moved",
  postgres_relation_key_probe_memory: "not moved",
  presentation_screen_states: "NOT YET",
  provider_app_config: "NOT YET",
  provider_invalidation_proofs: "NOT YET",
  record_acquisition_provenance: "copied",
  record_changes: "converted",
  record_derived_repair_pending: "copied",
  record_live_count_offsets: "not moved",
  record_live_count_seeds: "built again",
  record_live_counts: "built again",
  record_rejection_quota: "copied",
  record_rejections: "copied",
  records: "converted",
  retained_size_connection: "built again",
  retained_size_epoch: "built again",
  retained_size_record_family: "not moved",
  retained_size_stream: "built again",
  retained_size_top_rows: "built again",
  rs_opaque_cursors: "copied",
  run_history: "converted",
  scheduler_last_run_times: "copied",
  search_index_dirty: "built again",
  semantic_hnsw_index_build: "not moved",
  semantic_search_backfill_progress: "built again",
  semantic_search_blob: "built again",
  semantic_search_meta: "built again",
  semantic_search_rowid: "built again",
  semantic_search_snapshots: "built again",
  source_webhook_events: "copied",
  source_webhook_run_receipts: "copied",
  spine_events: "converted",
  storage_migration_ledger: "converted",
  stream_evidence_run_registry: "copied",
  tokens: "converted",
  version_counter: "copied",
  web_push_subscriptions: "NOT YET",
  ...Object.fromEntries(RETIRED_STORAGE_TABLES.map((name) => [name, "not moved" as const])),
};

/**
 * Why rows of these tables may stay in the source: what makes them again on the target, or how the target does without.
 * The search index's own tables are not here; `DERIVED_TABLES` in `schema.ts` names them.
 */
export const ROWS_LEFT_ON_PURPOSE: Readonly<Record<string, string>> = {
  connector_lifecycle_locks: "a lock of a process that has ended; PostgreSQL locks without this table",
  connector_maintenance_cursor: "where a background pass stopped; the pass makes the row again and starts at the beginning",
  connector_summary_evidence: "a summary of the records and runs; the server makes a missing one after its start",
  connector_summary_evidence_repair_chunk: "a half-finished count; the count starts at the beginning without it",
  explore_cursor_store: "page positions that last a day; a list that is open in Explore starts again",
  record_live_count_seeds: "says that a count was checked; the server checks each count again after its start",
  record_live_counts: "a count that the target's own trigger makes while the records arrive",
  retained_size_connection: "a measured size; the target stores JSON in another form, so it measures again",
  retained_size_epoch: "counts full measurements on one database; a missing row reads as none",
  retained_size_record_family: "sizes that no code writes any more",
  retained_size_stream: "a measured size; the target stores JSON in another form, so it measures again",
  retained_size_top_rows: "a ranking of the measured sizes; it is made with them",
  search_index_dirty: "work left on the source's search index; the target builds its index from the records",
  ...Object.fromEntries(RETIRED_STORAGE_TABLES.map((name) => [name, "a retired total that nothing reads or writes"])),
};

/** Whether rows of the named source table would be left behind. A table without a line is left behind. */
export function leavesRowsBehind(table: string): boolean {
  const treatment = Object.hasOwn(TABLE_TREATMENTS, table) ? TABLE_TREATMENTS[table] : undefined;
  if (treatment === "not moved") {
    return !Object.hasOwn(ROWS_LEFT_ON_PURPOSE, table);
  }
  return treatment === undefined || treatment === "NOT YET";
}

/** The same plain reason for each: these wait for a decision of their own, and one row stops the move. */
export const NO_RULE_REASON =
  "no rule yet: sign-in, keys, permissions, settings with secrets, or deletion need a decision of their own";

/** The tables whose rows stop the move, in alphabetical order. `docs/migrate-storage.md` has the same list. */
export function tablesWithoutRule(): { reason: string; table: string }[] {
  return Object.keys(TABLE_TREATMENTS)
    .filter((table) => TABLE_TREATMENTS[table] === "NOT YET")
    .sort()
    .map((table) => ({ reason: NO_RULE_REASON, table }));
}

/** Tables of which only some rows are moved; `rowIsMoved` says which. */
export const MOVED_IN_PART: ReadonlySet<string> = new Set(["rs_opaque_cursors"]);

/**
 * Whether this row goes with its table. Of the positions that readers hold, only the sync positions
 * (`changes_since`) mean the same in both databases. A page position names its place in another form in each, and
 * PostgreSQL would answer a SQLite one with an empty page. Without the row, the reader is told to start the list again
 * (`server/rs-opaque-cursors.ts`); a page position lives for a day at most.
 */
export function rowIsMoved(table: string, row: Readonly<Record<string, unknown>>): boolean {
  return !MOVED_IN_PART.has(table) || row.kind === "changes_since";
}
