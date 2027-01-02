// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Exhaustive mutation-killing pin of the public code -> HTTP-status contract in
 * server/routes/ref-error-status.ts.
 *
 * The existing `ref-error-status.test.js` spot-checks a subset of the
 * `codeToStatus` table (the disambiguation/grant/auth codes external Claude
 * relies on). That leaves many mapped codes unpinned — e.g. `field_not_text`
 * (422), `provider_pressure_cooldown` (425), `unsupported_version` (400),
 * `query_not_found` (404), the `connection_run_active`/`connector_instance_*`
 * 409/400 family. A mutation that flips any unpinned entry's status, or that
 * adds/removes an entry, would ship undetected.
 *
 * This test pins the WHOLE table as an exact snapshot: every code maps to its
 * declared status, no extra codes are present, and none are missing. It is the
 * single assertion that a status mutation anywhere in the public error contract
 * MUST break. It complements (does not replace) the semantic spot-checks in
 * `ref-error-status.test.js`.
 *
 * When the public error contract intentionally changes, this snapshot is the
 * one place that must be updated in lockstep — a deliberate speed bump on the
 * externally-observable status contract.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { codeToStatus, typeFor } from "../server/routes/ref-error-status.ts";

// The authoritative code -> status contract. Kept in exact lockstep with
// `codeToStatus` in server/routes/ref-error-status.ts.
const EXPECTED_CODE_TO_STATUS = {
  access_denied: 403,
  ambiguous_connection: 409,
  ambiguous_connector_instance: 400,
  ambiguous_schema_detail: 409,
  app_read_busy: 503,
  approval_conflict: 409,
  archive_reconnect_resume_failed: 502,
  authentication_error: 401,
  "authorization_state.unsupported_legacy_shape": 401,
  blob_not_found: 404,
  // A blob was reclaimed by `deleteUnreferencedBlobsPostgres` inside the
  // publication window, so there is no row left to bind. 409 (not 500) because
  // re-running the publication re-inserts the bytes -- it is a retryable race,
  // and an `api_error` would tell the caller a retry is pointless. Emitted from
  // both race windows in `server/postgres-records.ts` with `statusCode: 409`.
  blob_publication_conflict: 409,
  browser_enrollment_shell_required: 400,
  // "Nothing to erase" was chosen for a source that has saved records by now: nothing was deleted.
  connection_has_records: 409,
  connection_is_grouping_canonical: 409,
  connection_not_found: 404,
  connection_run_active: 409,
  connection_tombstoned: 409,
  // A connector download the registry sent somewhere it may not go.
  connector_download_address_refused: 502,
  connector_download_proxy_sign_in: 502,
  connector_download_refused: 502,
  connector_in_use: 409,
  connector_source_identity_collision: 409,
  connector_source_identity_refused: 409,
  connector_run_active: 409,
  // Other content under an accepted version, by registration or by install.
  declaration_equivocation: 409,
  connector_version_not_current: 403,
  // A person who is not an admin asked to replace an installed package (only an admin may).
  connector_replace_needs_admin: 403,
  // An Update all row names a data source that was removed after the batch was queued.
  connector_update_not_installed: 409,
  // An Update all row names a data source whose sync is admitted or running: nothing is installed under it.
  connector_update_sync_running: 409,
  connector_instance_busy: 503,
  connector_instance_storage_stalled: 503,
  // The three config-revision codes. `stale_write` is a propose() whose
  // baseRevision/baseEpoch missed the current pointer, and `not_proposed` is a
  // confirm() against a revision that is not awaiting confirmation -- both are
  // well-formed requests the world moved underneath, so they join the other
  // 409s (approval_conflict, static_secret_identity_conflict) rather than
  // becoming 400s. `revision_not_found` is a plain missing resource.
  // A recovered fragment never collects again (server/recovered-fragment.ts).
  connector_instance_archived: 409,
  connector_instance_config_not_proposed: 409,
  connector_instance_config_revision_not_found: 404,
  connector_instance_config_stale_write: 409,
  connector_instance_connector_mismatch: 400,
  connector_instance_inactive: 400,
  connector_instance_not_active: 409,
  connector_instance_not_found: 404,
  connector_instance_not_paused: 409,
  connector_instance_not_revoked: 409,
  connector_instance_not_writable: 409,
  connector_instance_owner_mismatch: 403,
  connector_instance_selector_required: 400,
  connector_instance_store_required: 500,
  connector_invalid: 400,
  // No verified install, local source, or built-in fixture can run the
  // connection; the owner installs the connector and retries.
  connector_not_installed: 409,
  // The submitted value cannot be a secret (mask, placeholder, or whitespace
  // only). 400 because it is the owner's to correct in the form, not a server
  // fault — an unmapped code would fall through to 500 and read as our failure.
  credential_secret_invalid: 400,
  cursor_expired: 410,
  default_account_delete_unsupported: 409,
  field_not_found: 404,
  field_not_granted: 403,
  field_not_text: 422,
  grant_consumed: 403,
  grant_expired: 401,
  grant_instance_not_allowed: 403,
  grant_invalid: 403,
  grant_revoked: 401,
  grant_stream_not_allowed: 403,
  ingest_batch_storage_error: 503,
  ingest_storage_full: 507,
  insufficient_scope: 403,
  interaction_id_mismatch: 409,
  invalid_argument: 400,
  invalid_authorization_details: 400,
  invalid_client: 400,
  invalid_client_metadata: 400,
  invalid_cursor: 400,
  invalid_expand: 400,
  invalid_field_path: 400,
  invalid_record: 400,
  invalid_record_identity: 400,
  invalid_request: 400,
  invalid_sort: 400,
  invalid_status: 400,
  invalid_window: 400,
  local_device_control_unsupported: 409,
  no_pending_interaction: 409,
  not_found: 404,
  owner_subject_required: 400,
  person_cannot_approve: 403,
  provider_auth_accounts_incomplete: 500,
  provider_auth_settings_foreign: 409,
  provider_app_settings_missing: 409,
  provider_app_config_address_conflict: 409,
  provider_app_config_address_changed: 409,
  provider_auth_settings_unnamed: 409,
  provider_auth_release_changed: 409,
  provider_auth_release_required: 409,
  provider_auth_release_unreadable: 503,
  provider_pressure_cooldown: 425,
  query_not_found: 404,
  record_list_timeout: 503,
  resource_limit: 413,
  resource_unconfigured: 503,
  run_already_active: 409,
  run_not_writable: 409,
  run_owner_mismatch: 403,
  run_terminal: 503,
  schedules_unavailable: 503,
  source_webhook_event_conflict: 409,
  "source.authorization_details_invalid": 400,
  stale_review: 409,
  static_secret_binding_invalid: 409,
  static_secret_draft_required: 409,
  static_secret_identity_ambiguous: 409,
  static_secret_identity_conflict: 409,
  static_secret_identity_mismatch: 409,
  static_secret_identity_missing: 502,
  static_secret_identity_revoked: 409,
  static_secret_identity_unavailable: 503,
  static_secret_identity_unverified_replacement: 409,
  static_secret_setup_not_saved: 409,
  storage_lock_timeout: 503,
  stream_not_declared: 404,
  unknown_field: 400,
  unsupported_version: 400,
};

test("codeToStatus is an exact snapshot of the public code -> status contract", () => {
  // 1. No entry is missing and none has drifted.
  for (const [code, status] of Object.entries(EXPECTED_CODE_TO_STATUS)) {
    assert.equal(codeToStatus[code], status, `code ${code} SHALL map to HTTP ${status}`);
  }
  // 2. No entry has been added that this snapshot does not know about.
  const actualCodes = Object.keys(codeToStatus).sort();
  const expectedCodes = Object.keys(EXPECTED_CODE_TO_STATUS).sort();
  assert.deepEqual(
    actualCodes,
    expectedCodes,
    "codeToStatus key set SHALL match the pinned contract exactly (no added/removed codes)"
  );
});

test("every mapped status resolves to a defined canonical envelope type", () => {
  // typeFor is total: even the 409/422/425 codes (which fall back to api_error)
  // MUST yield a non-empty type string, since it becomes error.type on the wire.
  for (const [code, status] of Object.entries(EXPECTED_CODE_TO_STATUS)) {
    const type = typeFor(status);
    assert.equal(typeof type, "string", `typeFor(${status}) for ${code} SHALL be a string`);
    assert.ok(type.length > 0, `typeFor(${status}) for ${code} SHALL be non-empty`);
  }
});

test("the three formerly-uncovered codes carry their declared statuses", () => {
  // Regression anchors for owner_subject_required / query_not_found /
  // unsupported_version, whose emission paths this worker pinned separately.
  assert.equal(codeToStatus.owner_subject_required, 400);
  assert.equal(codeToStatus.query_not_found, 404);
  assert.equal(codeToStatus.unsupported_version, 400);
  assert.equal(typeFor(codeToStatus.query_not_found), "not_found_error");
  assert.equal(typeFor(codeToStatus.unsupported_version), "invalid_request_error");
});
