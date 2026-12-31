// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How each storage table reaches a person, for SQLite (server/db.ts) and
 * PostgreSQL (server/postgres-storage.ts and the modules that create their
 * own tables).
 *
 * test/person-scope-ratchet.test.ts checks this list against the live schema
 * of both databases: every table must be in exactly one class, and the owner
 * or connection column named here must exist. It also uses the first two
 * classes to find SQL that reads or writes a person's rows without a person
 * filter. A new table fails that test until it is classified here.
 *
 * Classes:
 * - BY_OWNER_COLUMN: the table names its person in a column.
 * - BY_CONNECTION: the table names a connection; `connector_instances.owner_subject_id`
 *   names the person. None of these tables has a foreign key to `connector_instances`,
 *   so a row can name a connection that has no row there (see person-scope.ts).
 * - BY_OTHER_KEY: the table reaches a person through another table's key.
 * - NEEDS_OWNER_PATH: holds or summarises a person's data, but has no way to say whose.
 *   Each must get an owner path before a second person can use the install.
 * - RETIRED: no longer read or written; kept in the schema for one release, then dropped.
 * - INSTALL_WIDE: about the install, not about a person.
 */

export const BY_OWNER_COLUMN: Readonly<Record<string, string>> = {
  acquisition_batches: "owner_subject_id",
  browser_surface_leases: "surface_subject_id",
  browser_surface_replacement_receipts: "surface_subject_id",
  browser_surface_replacement_selection_override_batches: "surface_subject_id",
  browser_surface_replacement_selection_overrides: "surface_subject_id",
  browser_surfaces: "surface_subject_id",
  cimd_client_documents: "owner_subject_id",
  client_event_subscriptions: "subject_id",
  connector_instance_credentials: "owner_subject_id",
  connector_instance_groups: "owner_subject_id",
  connector_instance_tombstones: "owner_subject_id",
  connector_instances: "owner_subject_id",
  consent_challenges: "owner_subject_id",
  device_enrollment_codes: "owner_subject_id",
  device_exporters: "owner_subject_id",
  grant_packages: "subject_id",
  grants: "subject_id",
  pdpp_lifecycle_grants: "subject_id",
  pdpp_lifecycle_retained_reports: "subject_id",
  pdpp_lifecycle_credentials: "subject_id",
  pdpp_lifecycle_credential_grants: "subject_id",
  pdpp_lifecycle_recovery_codes: "subject_id",
  manual_import_sets: "owner_subject_id",
  manual_upload_artifacts: "owner_subject_id",
  oauth_refresh_tokens: "subject_id",
  owner_device_auth: "subject_id",
  owner_device_code_guesses: "owner_subject_id",
  owner_sessions: "subject_id",
  owner_show_on_today_preferences: "owner_subject_id",
  pairwise_as_instance_authority: "subject_id",
  pairwise_as_instance_authority_versions: "subject_id",
  pairwise_identity_handles: "subject_id",
  pending_consents: "subject_id",
  record_rejection_quota: "owner_subject_id",
  record_rejections: "owner_subject_id",
  source_webhook_run_receipts: "owner_subject_id",
  spine_events: "subject_id",
  tokens: "subject_id",
  web_push_subscriptions: "owner_subject_id",
};

export const BY_CONNECTION: Readonly<Record<string, string>> = {
  blob_bindings: "connector_instance_id",
  blobs: "connector_instance_id",
  collection_run_sequences: "connector_instance_id",
  connector_attention_records: "connector_instance_id",
  connector_checkpoint_withholds: "connector_instance_id",
  connector_coverage_horizons: "connector_instance_id",
  connector_detail_gaps: "connector_instance_id",
  connector_instance_config_current: "connector_instance_id",
  connector_instance_config_revisions: "connector_instance_id",
  connector_observation_runs: "connector_instance_id",
  connector_deletion_peaks: "connector_instance_id",
  connector_requested_deletions: "connector_instance_id",
  connector_schedules: "connector_instance_id",
  connector_state: "connector_instance_id",
  connector_summary_evidence: "connector_instance_id",
  connector_summary_evidence_repair_chunk: "connector_instance_id",
  controller_active_runs: "connector_instance_id",
  device_ingest_batch_outcomes: "connector_instance_id",
  device_source_instances: "connector_instance_id",
  grant_connector_state: "connector_instance_id",
  lexical_search_index: "connector_instance_id",
  // The rows of the SQLite word index as FTS5 keeps them: c1 is its second column, connector_instance_id.
  lexical_search_index_content: "c1",
  lexical_search_meta: "connector_instance_id",
  manifest_write_violations: "connector_instance_id",
  provider_invalidation_proofs: "connection_id",
  record_acquisition_provenance: "connector_instance_id",
  record_changes: "connector_instance_id",
  record_derived_repair_pending: "connector_instance_id",
  record_live_count_offsets: "connector_instance_id",
  record_live_count_seeds: "connector_instance_id",
  record_live_counts: "connector_instance_id",
  records: "connector_instance_id",
  retained_size_connection: "connector_instance_id",
  retained_size_record_family: "connector_instance_id",
  retained_size_stream: "connector_instance_id",
  retained_size_top_rows: "connector_instance_id",
  run_history: "connector_instance_id",
  scheduler_last_run_times: "connector_instance_id",
  scheduler_run_history: "connector_instance_id",
  search_index_dirty: "connector_instance_id",
  semantic_search_backfill_progress: "connector_instance_id",
  semantic_search_blob: "connector_instance_id",
  semantic_search_meta: "connector_instance_id",
  semantic_search_rowid: "connector_instance_id",
  stream_evidence_run_registry: "connector_instance_id",
  version_counter: "connector_instance_id",
};

export const BY_OTHER_KEY: Readonly<Record<string, string>> = {
  blob_uploads: "blob_id -> blobs.connector_instance_id once published. A pending upload is never readable.",
  blob_pieces: "upload_id -> blob_uploads.blob_id -> blobs.connector_instance_id, after record visibility checks",
  access_token_aliases: "token_id -> tokens.subject_id",
  agent_connect_attempts:
    "grant_id -> grants.subject_id, once the person approves; before that the row is reached only by its polling code",
  browser_surface_replacement_selection_override_audit_outbox:
    "replacement_batch_id -> browser_surface_replacement_selection_override_batches.surface_subject_id",
  client_event_attempts: "queue_id -> client_event_queue.subscription_id -> client_event_subscriptions.subject_id",
  client_event_queue: "subscription_id -> client_event_subscriptions.subject_id",
  consent_exchange_codes: "token_id -> tokens.subject_id",
  device_ingest_credentials: "device_id -> device_exporters.owner_subject_id",
  explore_cursor_store:
    "a random handle; the blob holds connection ids and positions, and every read through it applies the person filter again (explore-timeline-substrate.ts)",
  grant_package_members: "package_id -> grant_packages.subject_id",
  lexical_search_index_config: "SQLite FTS5 shadow table of lexical_search_index",
  lexical_search_index_data: "SQLite FTS5 shadow table of lexical_search_index",
  lexical_search_index_docsize: "SQLite FTS5 shadow table of lexical_search_index",
  lexical_search_index_idx: "SQLite FTS5 shadow table of lexical_search_index",
  lexical_search_snapshots:
    "query_digest digests the authority key (the actor and the connections searched) with the query; a snapshot loads only for the same key (search.ts loadSnapshot)",
  oauth_authorization_codes: "grant_id -> grants.subject_id",
  people_oidc_identities: "person_id -> people.person_id; the provider identity linked to that person",
  people_oidc_last_groups: "person_id -> people.person_id; the groups the sign-in service sent at that person's last sign-in",
  people_oidc_rule_joins: "person_id -> people.person_id; that person joined through the rule for who can join",
  presentation_screen_states: "lease_id -> browser_surface_leases.surface_subject_id",
  rs_opaque_cursors:
    "token_digest and scope_digest bind a cursor to the reader's token and query scope (rs-opaque-cursors.ts)",
  semantic_search_snapshots:
    "query_digest digests the authority key (the actor and the connections searched) with the query (operations/rs-search-semantic)",
};

export const NEEDS_OWNER_PATH: Readonly<Record<string, string>> = {};

/**
 * Tables that held install-wide totals with no way to say whose they were. Nothing reads or writes
 * them (test/people-retired-summary-tables.test.ts); they stay in the schema for one release so an
 * older build can still run against the same database, and a migration then drops them.
 */
export const RETIRED: Readonly<Record<string, string>> = {
  dataset_summary_projection: "SQLite only: one summary of every record on the install; a person's summary now comes from their own records",
  dataset_summary_stream_projection:
    "SQLite only: record counts and byte totals per connector_id and stream, summed over every connection of that connector, whoever owns it",
  retained_size_global:
    "storage totals for the whole install; a person's total now comes from the sum of retained_size_connection over their connections",
};

export const INSTALL_WIDE: Readonly<Record<string, string>> = {
  retained_size_epoch: "one counter for the install: how many full recounts have replaced the retained-size rows",
  accepted_source_declaration_revisions: "accepted source declarations per source, not per person",
  as_issuance_cohort: "token issuance cutover state",
  as_issuance_cutover: "token issuance cutover state",
  client_domain_verifications: "verified web domains of registered apps",
  connector_accepted_declarations: "connector catalog",
  connector_activation_source_identity_evidence: "connector manifest activation history, per connector type",
  connector_activations: "connector manifest activations, per connector type",
  connector_install_catalog_state: "connector install catalog",
  connector_auto_update_state: "automatic connector update state",
  connector_installs: "installed connector packages",
  connector_lifecycle_locks: "process locks",
  connector_maintenance_cursor: "maintenance sweep position",
  connector_definition_origins: "how each connector definition was added on this install",
  connector_definition_app_settings: "ownership proof for installation-wide shared settings",
  connector_definition_removals: "installation-wide connector administration history, available to admins",
  connectors: "connector catalog",
  controller_identity: "the install's own identity",
  oauth_clients: "registered apps",
  owner_password_verifier: "the single owner's password; a multi-person install keeps one per person",
  people: "the install's list of who can sign in; read by the sign-in and People pages, admin-only to change",
  people_install_state: "whether the install has been claimed and by whom",
  people_oidc_config:
    "the install's one sign-in provider setting, draft and active; read by the sign-in page for its button label, admin-only to change",
  people_oidc_admission: "who can join through the sign-in service without an invitation; admin-only to read and change",
  people_oidc_not_let_back: "sign-in service identities of removed people that the rule for who can join keeps out; admin-only",
  people_oidc_turned_away: "recent sign-ins through the service that were not let in (name sent, when, why); admin-only",
  people_invites: "invitations an admin issued to join the install",
  people_sign_in_help_links:
    "one-use links an admin made for a person who turned on admin help; read only by the two people named on the row (people-sign-in-help.ts), admin-only to make",
  pdpp_lifecycle_client_assertions: "one-use ids of the signed statements apps have signed in with, kept until each expires",
  pairwise_identity_deployment: "pairwise identifier keys",
  pairwise_identity_issuer_migrations: "pairwise identifier key migrations",
  pairwise_identity_legacy_backfills: "pairwise identifier backfill state",
  pairwise_identity_root_keys: "pairwise identifier root keys",
  pairwise_trusted_client_sectors: "trusted app sectors",
  postgres_derived_index_maintenance_receipts: "PostgreSQL index maintenance log",
  postgres_relation_key_probe_memory: "relationship index check that timed out, kept across restarts; install-wide, no person data",
  provider_app_config: "provider app credentials the install uses",
  semantic_hnsw_index_build: "PostgreSQL vector index build state",
  source_webhook_events:
    "duplicate check for inbound webhooks: source id, event id and body hash only; the run receipt carries the owner",
  storage_migration_ledger: "schema migration log",
};
