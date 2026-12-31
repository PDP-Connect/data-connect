// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type BackupTableClassification = "backup_required" | "derived_rebuildable" | "ephemeral_crash_reconciled";

export interface BackupTableInventoryEntry {
  classification: BackupTableClassification;
  reason: string;
}

export const BACKUP_TABLE_INVENTORY: Record<string, BackupTableInventoryEntry> = {
  pdpp_lifecycle_grants: {
    classification: "backup_required",
    reason: "First endings, erasure instructions and recorded receipts are durable owner state.",
  },
  pdpp_lifecycle_retained_reports: {
    classification: "backup_required",
    reason: "Client legal-retention reports form an append-only history.",
  },
  pdpp_lifecycle_credentials: {
    classification: "backup_required",
    reason: "Lifecycle credential bindings and disablements cannot be reconstructed safely.",
  },
  pdpp_lifecycle_credential_grants: {
    classification: "backup_required",
    reason: "Lifecycle authorization covers only the grants originally bound to the credential.",
  },
  pdpp_lifecycle_recovery_codes: {
    classification: "backup_required",
    reason: "A used recovery code must stay used after a restore.",
  },
  pdpp_lifecycle_client_assertions: {
    classification: "backup_required",
    reason: "A used client assertion must be refused as a replay after a restore.",
  },
  acquisition_batches: {
    classification: "backup_required",
    reason: "Manual/import acquisition history and artifact linkage are owner state.",
  },
  agent_connect_attempts: {
    classification: "backup_required",
    reason: "Agent-connect handoff attempts and recovery bindings are durable authorization delivery state.",
  },
  as_issuance_cohort: {
    classification: "backup_required",
    reason: "Original issuance expiry provenance and cutover enrollment must survive restore unchanged.",
  },
  as_issuance_cutover: {
    classification: "backup_required",
    reason: "The completed issuance cutover marker prevents a restore from repeating or skipping enrollment.",
  },
  blob_pieces: {
    classification: "backup_required",
    reason: "The ordered bytes of large record attachments must restore with their records.",
  },
  blob_uploads: {
    classification: "backup_required",
    reason: "Links a published attachment to its pieces. Unfinished uploads are discarded at startup.",
  },
  blob_bindings: {
    classification: "backup_required",
    reason: "Binds durable blob bytes to records and JSON paths.",
  },
  blobs: {
    classification: "backup_required",
    reason: "Durable binary object metadata; bytes must restore with the database recovery point.",
  },
  browser_surface_leases: {
    classification: "backup_required",
    reason: "Active browser leases are runtime locks that must converge through crash recovery after boot.",
  },
  browser_surface_replacement_receipts: {
    classification: "backup_required",
    reason: "Replacement receipts describe in-flight browser recovery and must be reconciled after a crash.",
  },
  browser_surface_replacement_selection_override_audit_outbox: {
    classification: "backup_required",
    reason:
      "Audit outbox state is durable audit evidence unless an executable crash-reconciliation oracle proves safe loss.",
  },
  browser_surface_replacement_selection_override_batches: {
    classification: "backup_required",
    reason: "Batch rows coordinate replacement override processing and are reconciled by runtime recovery.",
  },
  browser_surface_replacement_selection_overrides: {
    classification: "backup_required",
    reason: "Override rows affect active browser replacement choices and are reconciled with live surfaces.",
  },
  browser_surfaces: {
    classification: "backup_required",
    reason: "Surface liveness is process-local and must be re-probed after restore.",
  },
  cimd_client_documents: {
    classification: "backup_required",
    reason: "Client documents are persisted client configuration.",
  },
  client_event_attempts: {
    classification: "backup_required",
    reason: "Delivery attempts are durable delivery evidence unless reconciliation proves safe loss.",
  },
  client_event_queue: {
    classification: "backup_required",
    reason: "Queued client delivery is outbox state unless reconciliation proves safe loss.",
  },
  client_event_subscriptions: {
    classification: "backup_required",
    reason: "Subscriptions are durable client delivery configuration.",
  },
  collection_run_sequences: {
    classification: "backup_required",
    reason:
      "The run sequence the server issued to each run at its start, with its storage epoch. It decides whether a terminal coverage proof can be current, and cannot be rebuilt from any other table. A restore that regresses it must be followed by the storage-epoch restore step (scripts/mark-storage-restored.ts).",
  },
  connector_accepted_declarations: {
    classification: "backup_required",
    reason:
      "First accepted content digest per connector version. A restore that drops it lets a registration replace content the server had accepted (Core section 5 equivocation guard).",
  },
  connector_attention_records: {
    classification: "backup_required",
    reason: "Owner-visible connector attention state must survive restore.",
  },
  connector_activations: {
    classification: "backup_required",
    reason: "Installed connector activation state is durable runtime authority for which verified manifest revision may run.",
  },
  connector_activation_source_identity_evidence: {
    classification: "backup_required",
    reason: "Immutable pre-migration activation declarations preserve the source identity evidence used to derive the current activation.",
  },
  connector_checkpoint_withholds: {
    classification: "backup_required",
    reason:
      "Consecutive-run withhold counts behind the checkpoint-stall report. A lost row only restarts a count, so a stall is reported a few runs late.",
  },
  connector_coverage_horizons: {
    classification: "backup_required",
    reason:
      "Provider coverage-horizon confirmations are owner/operator-recorded provenance (basis, reason, confirmed_by); losing them silently reverts a confirmed provider boundary back to unconfirmed.",
  },
  connector_detail_gaps: {
    classification: "backup_required",
    reason: "Gap evidence records source coverage state.",
  },
  connector_install_catalog_state: {
    classification: "backup_required",
    reason: "Verified connector catalog high-water state prevents catalog rollback after restore.",
  },
  connector_auto_update_state: {
    classification: "backup_required",
    reason: "The owner's automatic-update switch, the skipped releases and the rollback history are install state; losing them would install a release again that stopped a sync.",
  },
  connector_lifecycle_locks: {
    classification: "backup_required",
    reason: "Lifecycle fences remain durable until their owning process exits and stale owners are reclaimed.",
  },
  connector_installs: {
    classification: "backup_required",
    reason: "Verified connector artifact records and activation state are required to resolve installed code after restore.",
  },
  connector_instance_config_current: {
    classification: "backup_required",
    reason:
      "Names the revision a connection actually collects under. Losing the pointer silently reverts every connection to unconfigured while the revisions survive — configuration present but inert, with nothing saying so.",
  },
  connector_instance_config_revisions: {
    classification: "backup_required",
    reason:
      "Owner consent decisions and the scopes they authorize. A collection_scope revision is the owner's answer to what may be collected; it cannot be rebuilt from any other table.",
  },
  connector_instance_credentials: {
    classification: "backup_required",
    reason: "Stored connector credentials require the credential encryption key to decrypt after restore.",
  },
  client_domain_verifications: {
    classification: "backup_required",
    reason:
      "Each row records when and how the server last validated an https client's metadata document. A re-fetch may not reproduce it if the client's site has changed, so it is kept rather than rebuilt.",
  },
  connector_instance_groups: {
    classification: "backup_required",
    reason:
      "Connection grouping is owner-decided data, never inferred at read time, so it cannot be rebuilt after restore.",
  },
  connector_instance_tombstones: {
    classification: "backup_required",
    reason: "Deletion tombstones prevent connection resurrection.",
  },
  connector_instances: {
    classification: "backup_required",
    reason: "Connection identity and configuration are core owner state.",
  },
  connector_maintenance_cursor: {
    classification: "backup_required",
    reason: "Maintenance sweep cursors can be retried after crash recovery.",
  },
  connector_observation_runs: {
    classification: "backup_required",
    reason:
      "Collection Profile diagnostic record per completed run (runtime observation snapshot and diagnosis, bounded to 8 runs per connector). It is owner-visible evidence that cannot be rebuilt from connector state or records, so a restore that drops it loses the diagnosis of recent failed runs.",
  },
  connector_deletion_peaks: {
    classification: "backup_required",
    reason: "Restoring a source must preserve the count used to ask before further deletions.",
  },
  connector_requested_deletions: {
    classification: "backup_required",
    reason:
      "Deletions a source asked for that are not carried out yet, and the owner's answers to them. A lost row leaves a record stored that its source no longer has.",
  },
  connector_schedules: {
    classification: "backup_required",
    reason: "Collection schedules are durable owner configuration.",
  },
  connector_state: {
    classification: "backup_required",
    reason: "Connector checkpoint state is needed for incremental recovery.",
  },
  connector_summary_evidence: {
    classification: "backup_required",
    reason: "Summary evidence is a projection rebuilt from records and connector state.",
  },
  connector_summary_evidence_repair_chunk: {
    classification: "backup_required",
    reason:
      "Chunked whale-repair resume state. A restore that drops it is safe — an absent cursor simply restarts that connection's scan from the beginning — but it is captured like every other table so the inventory stays a complete census rather than a judgement call about which rows matter.",
  },
  connector_definition_origins: {
    classification: "backup_required",
    reason: "How a connector definition was added is not recoverable from manifest bytes.",
  },
  connector_definition_app_settings: {
    classification: "backup_required",
    reason: "Explicit app-setting ownership is needed to avoid removing shared settings.",
  },
  connector_definition_removals: {
    classification: "backup_required",
    reason: "Activity records a completed server administration change.",
  },
  connectors: {
    classification: "backup_required",
    reason: "Connector catalog rows are required to interpret connections and records.",
  },
  consent_challenges: {
    classification: "backup_required",
    reason: "Owner-bound consent requests and single-use decision status/digests are durable authorization state.",
  },
  access_token_aliases: {
    classification: "backup_required",
    reason: "Digests of access tokens clients hold; without them those clients lose access.",
  },
  consent_exchange_codes: {
    classification: "backup_required",
    reason: "Consent exchange state is durable owner authorization state until expiry or redemption.",
  },
  controller_active_runs: {
    classification: "backup_required",
    reason: "Active run rows represent in-flight work and must be reconciled by startup/runtime recovery.",
  },
  controller_identity: {
    classification: "backup_required",
    reason:
      "The identity that decides which orphaned runs a boot may adjudicate. It must restore with the runs it adjudicates, because both readings of a missing row are wrong: a restore that reseeds from the host name reproduces the defect this table fixes, and one that adopts an unrelated id adjudicates runs it does not own.",
  },
  dataset_summary_projection: {
    classification: "backup_required",
    reason: "Dataset summary rows are projections rebuilt from retained records.",
  },
  dataset_summary_stream_projection: {
    classification: "backup_required",
    reason: "Stream summary rows are projections rebuilt from retained records.",
  },
  device_enrollment_codes: {
    classification: "backup_required",
    reason: "Outstanding enrollment codes are operator-visible enrollment state.",
  },
  device_exporters: {
    classification: "backup_required",
    reason: "Local device exporter definitions are durable source configuration.",
  },
  device_ingest_batch_outcomes: {
    classification: "backup_required",
    reason: "Batch outcomes record ingest idempotency and diagnostics.",
  },
  device_ingest_credentials: {
    classification: "backup_required",
    reason: "Device ingest credentials are durable local collector secrets.",
  },
  device_source_instances: {
    classification: "backup_required",
    reason: "Device source bindings are durable connection state.",
  },
  explore_cursor_store: {
    classification: "backup_required",
    reason:
      "Explore cursor handles are bounded TTL page tokens; stale or missing handles fail closed as invalid cursors.",
  },
  grant_connector_state: {
    classification: "backup_required",
    reason: "Grant-scoped connector checkpoint state is needed for recovery.",
  },
  grant_package_members: {
    classification: "backup_required",
    reason: "Grant package membership is authorization state.",
  },
  grant_packages: {
    classification: "backup_required",
    reason: "Grant package metadata is authorization state.",
  },
  grants: {
    classification: "backup_required",
    reason: "OAuth grants are core authorization state.",
  },
  pairwise_identity_handles: {
    classification: "backup_required",
    reason: "Pairwise identifiers must remain stable across restarts and recovery.",
  },
  pairwise_as_instance_authority: {
    classification: "backup_required",
    reason: "Retained source declaration authority binds issued instance handles to owner-connected sources.",
  },
  pairwise_as_instance_authority_versions: {
    classification: "backup_required",
    reason: "Versioned source authority lets existing grants retain their accepted declaration revision.",
  },
  pairwise_identity_root_keys: {
    classification: "backup_required",
    reason: "Pairwise identifiers cannot be re-derived after loss of the issuer identity root key.",
  },
  pairwise_trusted_client_sectors: {
    classification: "backup_required",
    reason: "Trusted client sector assignments must remain immutable after identifiers are disclosed.",
  },
  pairwise_identity_legacy_backfills: {
    classification: "backup_required",
    reason: "Legacy identity backfill completion gates the first versioned issuance.",
  },
  pairwise_identity_issuer_migrations: {
    classification: "backup_required",
    reason: "Issuer migrations record one-time identity namespace changes.",
  },
  pairwise_identity_deployment: {
    classification: "backup_required",
    reason: "The exact configured issuer pins this database to one deployment identity namespace.",
  },
  lexical_search_index: {
    classification: "backup_required",
    reason: "Lexical index rows are rebuilt from records.",
  },
  lexical_search_meta: {
    classification: "backup_required",
    reason: "Lexical index metadata is rebuilt with the index.",
  },
  lexical_search_snapshots: {
    classification: "backup_required",
    reason: "Search result snapshots are derived query artifacts.",
  },
  manifest_write_violations: {
    classification: "backup_required",
    reason: "Manifest write violations are durable diagnostics for connector integrity.",
  },
  manual_import_sets: {
    classification: "backup_required",
    reason: "Import set claims and their run receipts prevent resubmitting stored exports.",
  },
  manual_upload_artifacts: {
    classification: "backup_required",
    reason: "Manual upload artifact metadata must match restored artifact files.",
  },
  oauth_authorization_codes: {
    classification: "backup_required",
    reason: "Authorization codes are short-lived OAuth transaction state.",
  },
  oauth_clients: {
    classification: "backup_required",
    reason: "Registered client metadata is durable authorization configuration.",
  },
  oauth_refresh_tokens: {
    classification: "backup_required",
    reason: "Refresh tokens are durable authorization credentials.",
  },
  owner_device_auth: {
    classification: "backup_required",
    reason: "Owner-device authorization state must survive restore.",
  },
  owner_device_code_guesses: {
    classification: "backup_required",
    reason:
      "The per-owner window limiting device-code guesses must not reset on restore; a stale window only makes an owner wait out at most one window.",
  },
  owner_password_verifier: {
    classification: "backup_required",
    reason: "Owner password verifier state is the durable local owner credential authority.",
  },
  owner_sessions: {
    classification: "backup_required",
    reason: "Owner session records are durable bearer inventory and revocation state until expiry.",
  },
  people: {
    classification: "backup_required",
    reason: "People hold each person's sign-in name, password verifier and recovery code hash; losing them locks everyone out.",
  },
  people_install_state: {
    classification: "backup_required",
    reason: "Records that the ownership check passed before inviting was allowed.",
  },
  people_invites: {
    classification: "backup_required",
    reason: "Pending invites survive restart. The storage restore step cancels them because they may have been used after the backup.",
  },
  people_sign_in_help_links: {
    classification: "backup_required",
    reason: "Admin help links are both people's Activity history. The storage restore step cancels unused ones because they may have been used after the backup.",
  },
  people_oidc_config: {
    classification: "backup_required",
    reason: "The household sign-in provider configuration must survive restores for people who rely on it.",
  },
  people_oidc_admission: {
    classification: "backup_required",
    reason: "Who can join through the sign-in service is an admin's choice; a restore must not widen or narrow it.",
  },
  people_oidc_last_groups: {
    classification: "backup_required",
    reason: "The groups each linked person's last sign-in carried feed the join rule's preview and People's \"No longer in\" line until their next sign-in.",
  },
  people_oidc_rule_joins: {
    classification: "backup_required",
    reason: "Which people joined through the rule rather than an invitation is shown in People and cannot be rebuilt.",
  },
  people_oidc_not_let_back: {
    classification: "backup_required",
    reason: "Removed people the rule must never let back in; losing these rows would let the rule re-admit them.",
  },
  people_oidc_turned_away: {
    classification: "backup_required",
    reason: "The recent sign-ins that were not let in, shown to the admin for 7 days; kept with the rest so a restore does not hide them.",
  },
  people_oidc_identities: {
    classification: "backup_required",
    reason: "Provider identities must stay attached to their original people across restores, with the client they were linked under: a link made before that column existed has no client until that person next signs in through the service, and links with no client count as stale.",
  },
  owner_show_on_today_preferences: {
    classification: "backup_required",
    reason: "Per-owner Today visibility choices are user-set preferences that must survive restore.",
  },
  pending_consents: {
    classification: "backup_required",
    reason: "Pending consent transactions must not be silently dropped by a coherent restore.",
  },
  postgres_derived_index_maintenance_receipts: {
    classification: "backup_required",
    reason:
      "A 'running' receipt is the in-flight marker that keeps a second VACUUM/REINDEX window off a database already being maintained, so it must be reconciled after a crash. Kept backup_required rather than derived_rebuildable because no executable rebuild oracle reconstructs it.",
  },
  postgres_relation_key_probe_memory: {
    classification: "backup_required",
    reason: "Carries bounded relationship-key probe deferrals across maintenance restarts; no other table reconstructs a prior timed-out attempt.",
  },
  presentation_screen_states: {
    classification: "backup_required",
    reason: "Presentation screen state is tied to live browser/screen surfaces.",
  },
  provider_app_config: {
    classification: "backup_required",
    reason: "Provider app secrets/config depend on the credential encryption key.",
  },
  provider_invalidation_proofs: {
    classification: "backup_required",
    reason:
      "Runtime-observed sign-in proofs and their repaired markers; losing the markers would replay an already-handled sign-in prompt.",
  },
  record_acquisition_provenance: {
    classification: "backup_required",
    reason: "Acquisition provenance must match restored records and artifacts.",
  },
  record_changes: {
    classification: "backup_required",
    reason: "Record history is durable owner data.",
  },
  record_derived_repair_pending: {
    classification: "backup_required",
    reason:
      "Queued re-derivation of manifest-derived record columns after a manifest publication. Loss leaves those columns derived from the previous manifest until the connector is installed again.",
  },
  record_live_count_offsets: {
    classification: "backup_required",
    reason:
      "Per-stream corrections a PostgreSQL seed adds to the trigger-kept counts (server/record-live-counts.ts). A consistent snapshot restores them exact with the counts and records; a restore without the records triggers drops every seed and offset at boot.",
  },
  record_live_count_seeds: {
    classification: "backup_required",
    reason:
      "Marks which connections' live counts were seeded from a grouped count (server/record-live-counts.ts). A restore of a consistent snapshot keeps it valid; a restore without the records triggers drops every seed at boot.",
  },
  record_live_counts: {
    classification: "backup_required",
    reason:
      "Per-connection, per-stream live record counts kept by triggers on records (server/record-live-counts.ts). A consistent snapshot restores them exact with the records they count.",
  },
  record_rejection_quota: {
    classification: "backup_required",
    reason: "Hosted rejection quota counters bound durable rejection accounting and replay.",
  },
  record_rejections: {
    classification: "backup_required",
    reason: "Hosted rejection receipts are durable ingest evidence.",
  },
  records: {
    classification: "backup_required",
    reason: "Current records are durable owner data.",
  },
  retained_size_connection: {
    classification: "backup_required",
    reason: "Retained-size rows are rebuildable projections.",
  },
  retained_size_epoch: {
    classification: "backup_required",
    reason: "Retained-size rows are rebuildable projections.",
  },
  retained_size_global: {
    classification: "backup_required",
    reason: "Retained-size rows are rebuildable projections.",
  },
  retained_size_record_family: {
    classification: "backup_required",
    reason: "Retained-size rows are rebuildable projections.",
  },
  retained_size_stream: {
    classification: "backup_required",
    reason: "Retained-size rows are rebuildable projections.",
  },
  retained_size_top_rows: {
    classification: "backup_required",
    reason: "Retained-size rows are rebuildable projections.",
  },
  rs_opaque_cursors: {
    classification: "backup_required",
    reason:
      "Opaque read cursors and sync checkpoints held for clients. Loss forces a client to restart pagination or sync from beginning (invalid_cursor / cursor_expired); no rebuild oracle exists.",
  },
  run_history: {
    classification: "backup_required",
    reason: "Terminal run history is durable operational evidence.",
  },
  scheduler_last_run_times: {
    classification: "backup_required",
    reason: "Scheduler checkpoints prevent duplicate or skipped scheduled work.",
  },
  search_index_dirty: {
    classification: "backup_required",
    reason: "Dirty flags are reconciled by bounded search-index repair.",
  },
  semantic_hnsw_index_build: {
    classification: "backup_required",
    reason:
      "Scheduling/diagnostic state for the optional HNSW catalog-acceleration build (server/postgres-storage.ts runPostgresSemanticHnswMaintenance). A restore that drops the row is safe: bootstrap reseeds it to 'pending' via INSERT ... ON CONFLICT DO NOTHING, and maintenance rebuilds the index with CREATE INDEX CONCURRENTLY IF NOT EXISTS, so no reader depends on the row surviving. It is still captured, like connector_summary_evidence_repair_chunk, so the inventory stays a complete census rather than a judgement call about which rows matter.",
  },
  semantic_search_backfill_progress: {
    classification: "backup_required",
    reason: "Semantic backfill progress is recomputed while rebuilding semantic search.",
  },
  semantic_search_blob: {
    classification: "backup_required",
    reason: "Semantic embeddings are rebuilt from records and blobs.",
  },
  semantic_search_meta: {
    classification: "backup_required",
    reason: "Semantic index metadata is rebuilt with the index.",
  },
  semantic_search_rowid: {
    classification: "backup_required",
    reason: "SQLite semantic rowid mapping is rebuilt with semantic search.",
  },
  semantic_search_snapshots: {
    classification: "backup_required",
    reason: "Semantic search snapshots are derived query artifacts.",
  },
  source_webhook_events: {
    classification: "backup_required",
    reason: "Webhook event idempotency and diagnostics must survive restore.",
  },
  source_webhook_run_receipts: {
    classification: "backup_required",
    reason: "Webhook event-to-run receipts prevent replay from admitting duplicate runs.",
  },
  spine_events: {
    classification: "backup_required",
    reason: "Disclosure-spine events are durable audit state.",
  },
  storage_migration_ledger: {
    classification: "backup_required",
    reason:
      "The completion receipt for data migrations that rewrite rows (server/postgres-migration-ledger.ts). It cannot be rebuilt from the data it describes — inferring completion from row shape is precisely the guess the ledger replaced — so a lost row makes the next boot re-run a completed migration against a restored database, reinstating the repeated pre-listen rewrite this table exists to prevent. A lost `blocked` row is worse: it erases an operator-visible fail-closed stop and lets a later boot re-attempt a collision silently.",
  },
  stream_evidence_run_registry: {
    classification: "backup_required",
    reason:
      "The accepted-(run_id, stream) claims enforcing spec-collection-profile.md rule 5 ('at most one accepted STREAM_EVIDENCE per stream per run_id'). Rows are never deleted and cannot be rebuilt from any other table: rule 5 defines 'same run' strictly by caller-chosen run_id and grants no restart or restore exception, so a claim lost at the durability boundary lets a reused run_id re-accept and admit duplicate authority — the same replay-admits-duplicates hazard source_webhook_run_receipts is retained against.",
  },
  tokens: {
    classification: "backup_required",
    reason: "Access-token state is core authorization state.",
  },
  version_counter: {
    classification: "backup_required",
    reason: "Version counters are required to continue monotonic record versions.",
  },
  web_push_subscriptions: {
    classification: "backup_required",
    reason: "Push subscription rows are durable notification configuration.",
  },
};

const SQLITE_INTERNAL_TABLES = new Set(["sqlite_sequence", "sqlite_stat1", "sqlite_stat4"]);
const SQLITE_LAZY_APPLICATION_TABLES = ["as_issuance_cohort", "as_issuance_cutover", "explore_cursor_store"] as const;
const POSTGRES_LAZY_APPLICATION_TABLES = [
  "as_issuance_cohort",
  "as_issuance_cutover",
  "dataset_summary_projection",
  "dataset_summary_stream_projection",
  "explore_cursor_store",
] as const;
const POSTGRES_SQLITE_ONLY_TABLES = ["semantic_search_rowid"] as const;
/** Still created so that an older build can run against the same database. No code reads or writes them. */
export const RETIRED_STORAGE_TABLES = Object.freeze([
  "dataset_summary_projection",
  "dataset_summary_stream_projection",
  "retained_size_global",
] as const);
// pgvector/HNSW has no SQLite counterpart; the build-progress row only ever exists
// under the Postgres backend, so it is the Postgres-side mirror of the
// SQLite-only exception above rather than part of the shared storage seam.
// The derived-index maintenance receipt is Postgres-only for the same reason:
// it records VACUUM/REINDEX windows, which SQLite's backend never runs.
// Live-count seed offsets exist only on Postgres: SQLite seeds rewrite the
// counts inside one serialized write transaction instead.
const SQLITE_POSTGRES_ONLY_TABLES = [
  "postgres_derived_index_maintenance_receipts",
  "postgres_relation_key_probe_memory",
  "record_live_count_offsets",
  "semantic_hnsw_index_build",
] as const;

export function isInternalBackupCatalogTable(name: string): boolean {
  return SQLITE_INTERNAL_TABLES.has(name) || isShadowTable(name);
}

export const SQLITE_LAZY_STORAGE_TABLES = Object.freeze([...SQLITE_LAZY_APPLICATION_TABLES]);
export const POSTGRES_LAZY_STORAGE_TABLES = Object.freeze([...POSTGRES_LAZY_APPLICATION_TABLES]);
export const POSTGRES_SQLITE_ONLY_STORAGE_TABLES = Object.freeze([...POSTGRES_SQLITE_ONLY_TABLES]);
export const SQLITE_POSTGRES_ONLY_STORAGE_TABLES = Object.freeze([...SQLITE_POSTGRES_ONLY_TABLES]);

export const POSTGRES_STORAGE_TABLES = Object.freeze(
  Object.keys(BACKUP_TABLE_INVENTORY).filter((name) => name !== "semantic_search_rowid")
);

export const SHADOW_TABLE_PATTERNS = [
  /^lexical_search_index_(config|data|docsize|idx|content)$/,
  /^ref_record_search$/,
  /^ref_record_search_(config|data|docsize|idx|content)$/,
  /^semantic_search_vec$/,
  /^semantic_search_vec_.+$/,
];

export function isShadowTable(name: string): boolean {
  for (const pattern of SHADOW_TABLE_PATTERNS) {
    if (pattern.test(name)) {
      return true;
    }
  }
  return false;
}
