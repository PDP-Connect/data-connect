// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the two-person world does not hold yet, so the proof cannot mark it.
 *
 * The proof marks every text value in person A's rows. A personal table in
 * which A has no row, or a text column in which none of A's rows has a value,
 * is text nobody marked: a leak through it would go unseen. Each is listed
 * here with the real path that would fill it. The test fails the other way
 * too: an entry the world now fills must be removed, and a table or column
 * missing from both the world and this list fails, so a new table has to get
 * A's data through a real path (or be named here, with a reason, in review).
 *
 * This list is open work, like `cannot_drive` in the access manifest. It is
 * counted in the test's output and in the pull request.
 */

const BROWSER =
	"written when a run opens a browser surface (a lease, a replacement, a screen state); the world starts no browser";
const SCHEDULER =
	"written by the scheduler and the run controller while a run is active; the world starts no scheduler run";
const ENGINE =
	"derived by the summary engine from a run's own evidence; the world's runs carry none";

/** Personal tables in which person A has no row, with the path that would give A one. */
export const UNSEEDED_TABLES: Readonly<Record<string, string>> = {
	acquisition_batches: "written by a manual import (acquisition-batch-store.ts); the world imports nothing by hand",
	access_token_aliases: "written when a token is delivered again after a restart (access-token-store.ts); the world's server is not restarted",
	agent_connect_attempts: "written by POST /agent-connect while a consent is pending (routes/as-agent-connect.ts); the replay sends it only as B",
	browser_surface_leases: BROWSER,
	browser_surface_replacement_receipts: BROWSER,
	browser_surface_replacement_selection_override_audit_outbox: BROWSER,
	browser_surface_replacement_selection_override_batches: BROWSER,
	browser_surface_replacement_selection_overrides: BROWSER,
	browser_surfaces: BROWSER,
	collection_run_sequences: "written when a collector run commits a revision (collection-revision-store.ts); the world's collector registers and stores state but runs nothing",
	connector_attention_records: "written when a run asks a person to act (connector-attention-store.ts); no seeded run does",
	connector_checkpoint_withholds: "written when a run withholds a checkpoint (checkpoint-withhold-store.ts); no seeded run does",
	connector_coverage_horizons: "written by POST .../coverage-horizon (connector-coverage-horizon-store.ts); the replay sends it only as B",
	connector_detail_gaps: "written when a run records a record whose detail it could not fetch (connector-detail-gap-store.ts)",
	connector_instance_credentials: "written when a person gives a connection a credential (connector-instance-credential-store.ts); needs the instance credential key, which the world does not configure",
	connector_instance_groups: "written when a person groups connections (queries/connector-instance-groups/upsert.sql)",
	connector_instance_tombstones: "written when a connection is deleted (connector-instance-store.ts); the world deletes none",
	connector_summary_evidence: ENGINE,
	connector_summary_evidence_repair_chunk: ENGINE,
	connector_deletion_peaks: "written when a sync that asks to delete stored records ends (requested-deletion-store.ts); no seeded run does",
	connector_requested_deletions: "written when a sync asks to delete a stored record (requested-deletion-store.ts); no seeded run does",
	consent_exchange_codes: "written by the authorization-code flow (auth.ts); the world approves grants without a browser round trip",
	controller_active_runs: SCHEDULER,
	device_ingest_batch_outcomes: "written when a collector sends a batch (device-exporter-store.ts); the world's collector registers and stores state but sends none",
	grant_connector_state: "written when an app reads incrementally under a grant (connector-state-store.ts)",
	manifest_write_violations: "written when a connector emits a record its manifest does not declare (records.ts)",
	manual_import_sets: "written by a manual import (manual-import-set-store.ts); the world imports nothing by hand",
	oauth_authorization_codes: "written by the authorization-code flow (auth.ts); the world approves grants without a browser round trip",
	oauth_refresh_tokens: "written when an app exchanges a code for a refresh token (auth.ts)",
	pdpp_lifecycle_recovery_codes: "written when a person approves an app's request to end access it lost track of (stores/lifecycle-recovery.ts); no app in the world asks",
	pdpp_lifecycle_retained_reports: "written when an app reports what it still holds after its access ended (routes/as-grant-lifecycle.ts); no app in the world reports",
	people_oidc_identities: "written when a person signs in through an external identity provider and links it (stores/people-oidc-store.ts); the world signs people in by password",
	people_oidc_last_groups: "written when a person signs in through the sign-in service and it sends groups (stores/people-admission-store.ts recordLastGroups); the world signs people in by password",
	people_oidc_rule_joins: "written when someone joins through the sign-in service by the rule for who can join (stores/people-store.ts joinThroughService); the world signs people in by password",
	owner_device_code_guesses: "written when a code is checked against a device request and is wrong (auth.ts reserveOwnerDeviceCodeGuess); the world checks none, and the replay empties it before each device route so its own guesses do not fill the window",
	presentation_screen_states: BROWSER,
	provider_invalidation_proofs: "written when a provider revokes a connection (provider-invalidation-proof-store.ts)",
	record_acquisition_provenance: "written with an acquisition batch (acquisition-batch-store.ts); the world imports nothing by hand",
	record_derived_repair_pending: "written when a derived index falls behind its records (record-derived-repair-store.ts)",
	record_live_count_offsets: "PostgreSQL only: the correction a live-count seed keeps (record-live-counts.ts), written by the maintenance sweep's seeding round (record-live-count-seeding.ts), a periodic tick the world neither waits for nor runs",
	record_live_count_seeds: "written by the maintenance sweep's live-count seeding round (record-live-count-seeding.ts), a periodic tick the world neither waits for nor runs",
	retained_size_record_family: "written by the retained-size read model for record families the world's streams do not declare",
	retained_size_top_rows: "written by the retained-size read model (retained-size-read-model.ts) when a person opens the size breakdown",
	scheduler_last_run_times: SCHEDULER,
	semantic_search_backfill_progress: "written while a full pass of the semantic index runs and deleted when it ends (search-semantic.ts); in the world no such pass runs",
	source_webhook_run_receipts: "written by an inbound source webhook (scheduler-store.ts); the replay marks these cannot_drive (webhook_signature)",
	stream_evidence_run_registry: "written when a run reports stream evidence (stream-evidence-run-registry-store.ts)",
};

/** Text columns, in tables A does have rows in, that no row of A's holds a value in. `table.column` -> why. */
export const UNEXERCISED_COLUMNS: Readonly<Record<string, string>> = {
	"connector_instance_config_revisions.confirmed_by": "set when a person confirms or rejects a proposed setting; the world's only setting is the one the server writes when a source is added",
	"client_event_queue.delivery_claim_id": "set while the delivery worker holds a claim on a queued event; the world's worker is not ticked",
	"client_event_queue.delivery_claim_until": "set while the delivery worker holds a claim on a queued event; the world's worker is not ticked",
	"connector_instances.collection_revision_run_id": "set when a collector run commits a collection revision; the world's collector runs nothing",
	"connector_instances.run_order_run_id": "set when a run-order event is recorded for a run; the world starts no run through the scheduler",
	"grant_packages.parent_package_id": "set when a package is derived from another package; the world's packages are not",
	"manual_upload_artifacts.acquisition_batch_id": "set when a validated upload becomes an acquisition batch; the world's artifact is only staged",
	"owner_device_auth.token_id": "set when a device authorization is approved and issues a token; the world's request is pending",
	"pdpp_lifecycle_grants.ending": "set when a grant ends (grant-lifecycle-storage.ts); the world's grants stay in force",
	"pdpp_lifecycle_grants.ended_by": "set when a grant ends (grant-lifecycle-storage.ts); the world's grants stay in force",
	"pdpp_lifecycle_grants.ended_reason": "set when this server ends a grant (grant-lifecycle-storage.ts); the world's grants stay in force",
	"record_changes.erased_kept_fields":
		"set only when the owner deletes a record, to the date fields kept from it; the world's records are not deleted",
	"records.erased_kept_fields": "set only when the owner deletes a record, to the date fields kept from it; the world's records are not deleted",
	"record_rejections.accepted_record_key": "set when a rejected record is later accepted; the world's rejection stays rejected",
	"record_rejections.accepted_run_id": "set when a rejected record is later accepted; the world's rejection stays rejected",
	"spine_events.interaction_id": "set on a run's interaction events; A's spine events are grant and consent events",
	"spine_events.run_id": "set on a run's events; A's spine events are grant and consent events",
	"tokens.refresh_family_id": "set when a refresh token is issued (oauth_refresh_tokens is unseeded); the world's tokens have none",
	"client_event_attempts.response_snippet": "set when a delivery's receiver answers with a body; step 4 adds a receiver",
	"device_enrollment_codes.collection_scope_json": "set when the enrollment names a collection scope; the world's does not",
	"device_enrollment_codes.display_name": "set when the enrollment names a display name; the world's does not",
	"device_exporters.last_error_json": "set when a collector reports an error in a heartbeat; the world's collector sends none",
	"device_source_instances.display_name": "set when the enrollment names a display name; the world's does not",
	"device_source_instances.last_error_json": "set when a collector reports an error for a source; the world's collector sends none",
	"device_source_instances.outbox_diagnostics_json": "set by a collector heartbeat with outbox diagnostics; the world's collector sends none",
	"grants.trust_signal_json": "set when the app presents a trust signal at consent; the world's does not",
	"manual_upload_artifacts.error_json": "set when an upload fails validation; the world's artifact is only staged",
	"manual_upload_artifacts.validation_json": "set when an upload is validated; the world's artifact is only staged",
	"run_history.checkpoint_summary_json": "set when a run commits a checkpoint; the world's runs commit none",
	"run_history.connector_error_json": "set when a run fails with a connector error; the world's runs do not fail",
	"run_history.error": "set when a run fails; the world's runs do not fail",
	"run_history.failure_reason": "set when a run fails; the world's runs do not fail",
	"run_history.terminal_reason": "set when a run ends for a stated reason; the world's runs end plainly",
	"search_index_dirty.last_error": "set when an index build fails; the world's builds succeed",
	"web_push_subscriptions.device_label": "set when a device names itself on subscribing; the world's does not",
	"web_push_subscriptions.last_failure_reason": "set when a push to the endpoint fails and is recorded; the world's endpoint is not reached",
};

/**
 * Text columns in which A has a value but nothing in it could take a marker: a
 * JSON value that is an empty object or holds only numbers, flags and ids. The
 * value is real and the server stores it, so a leak of it would hold no text of
 * A's to find. These are untested, not clean. `table.column` -> why.
 */
export const STRUCTURAL_ONLY: Readonly<Record<string, string>> = {
	"blobs.record_key": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"device_enrollment_codes.local_binding_id": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"device_exporters.display_name": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"grant_package_members.source_json": "the world's package member names its source by registry address and ids only; the address is kept by rule and the ids are watched for by value",
	"grants.storage_binding_json": "the world's grant binds storage by ids and flags only, so the value holds no text; its ids are watched for by value",
	"pairwise_as_instance_authority.accepted_legacy_source_aliases_json": "the world's app declares no legacy source aliases, so the value is an empty list",
	"pairwise_as_instance_authority_versions.accepted_legacy_source_aliases_json": "the world's app declares no legacy source aliases, so the value is an empty list",
	"record_changes.record_key": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"record_rejections.first_run_id": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"record_rejections.latest_run_id": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"record_rejections.run_id": "every value the world gives A is an id the replay watches for by value (kept as it is), so no text of A's went in",
	"client_event_subscriptions.scope_json": "the world's subscriptions declare no scope, so the value is an empty object",
	"connector_instance_config_revisions.config_json": "written when a source is added whose connector has kinds that are off at first; it holds only the names of those kinds and flags, no text",
	"connector_observation_runs.payload_json": "the world's observation run carries descriptors that are empty lists and flags, no text",
	"consent_challenges.authorization_request_json": "the world's challenges are created with an empty request, so the value is an empty object",
	"consent_challenges.client_json": "the world's challenges are created with an empty request, so the value is an empty object",
	"consent_challenges.render_model_inputs_json": "the world's challenges are created with an empty request, so the value is an empty object",
	"run_history.facts_json": "the world's runs record only counts (records emitted), no text",
	"run_history.known_gaps_json": "the world's runs have no known gaps, so the value is an empty list",
	"run_history.source_json": "the world's runs record only nulls and flags for their source, no text",
};

/** Structural-only on one database only: the other database stores the column differently, and a marker goes in. */
export const STRUCTURAL_ONLY_ON_SQLITE_ONLY: Readonly<Record<string, string>> = {
	"lexical_search_index.record_key": "on SQLite every value is an id the replay watches for by value (kept as it is), so no text of A's went in; on PostgreSQL the column takes a marker",
};
export const STRUCTURAL_ONLY_ON_POSTGRES_ONLY: Readonly<Record<string, string>> = {
	"records.primary_key_text": "on PostgreSQL every value is an id the replay watches for by value (kept as it is), so no text of A's went in; SQLite keeps the key in another column",
};

/**
 * Tables that are in UNSEEDED_TABLES on one database only: the PostgreSQL
 * semantic index holds A's embedded text (the stub embedder runs on every
 * indexed record), while SQLite stores no embedding blob in the world.
 */
export const UNSEEDED_ON_SQLITE_ONLY: Readonly<Record<string, string>> = {
	semantic_search_blob:
		"written by the semantic index when it embeds a record; the PostgreSQL world embeds the seeded records, the SQLite world stores no embedding blob",
};
