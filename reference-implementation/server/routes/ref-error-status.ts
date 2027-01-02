// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Typed-error status/type tables for the reference resource server.
//
// Pure, dependency-free lookup tables extracted from `server/index.js` under
// the `split-reference-server-by-route-family` pattern. These encode the
// HTTP-status ↔ error-`type`/`code` contract that EVERY typed-error envelope
// the public read/MCP surface emits depends on (the envelopes external clients
// such as Claude and ChatGPT consume): e.g. `ambiguous_connection → 409`,
// `connection_not_found → 404`, `insufficient_scope → 403`,
// `cursor_expired → 410`. Kept side-effect-free and closure-free so they are
// unit-testable in isolation and safe to import anywhere; the impure response
// shapers (`pdppError`/`handleError`/`oauthError`) remain in `index.js`.

/**
 * Map an HTTP status code to the canonical top-level error `type` used in the
 * `{ error: { type, code, message } }` envelope. Unknown statuses fall back to
 * the generic `api_error` (paired with HTTP 500 by callers).
 */
export function typeFor(status: number): string {
  if (status === 400) {
    return "invalid_request_error";
  }
  if (status === 401) {
    return "authentication_error";
  }
  if (status === 403) {
    return "permission_error";
  }
  if (status === 404) {
    return "not_found_error";
  }
  if (status === 410) {
    return "gone_error";
  }
  if (status === 413) {
    return "request_entity_too_large_error";
  }
  if (status === 429) {
    return "rate_limit_error";
  }
  return "api_error";
}

/**
 * Project the controller's `connectorId` onto the `connector_id` envelope
 * field for `connector_not_installed`, so a client can name and install the
 * connector without parsing the message. Other codes carry no connector field.
 */
export function connectorNotInstalledExtrasForWire(err: unknown): { readonly connector_id?: string } {
  const source = err as { code?: unknown; connectorId?: unknown } | null | undefined;
  if (source?.code !== "connector_not_installed") {
    return {};
  }
  return typeof source.connectorId === "string" && source.connectorId ? { connector_id: source.connectorId } : {};
}

export interface RecoveryAdmissionWireExtras {
  readonly next_eligible_at?: string;
  readonly pending_pressure_gap_count?: number;
  readonly recovery_admission_reason?: string;
}

/**
 * Project controller recovery-admission facts onto the public typed-error
 * envelope. The controller uses camelCase internal fields; the HTTP envelope
 * uses snake_case so clients can react without parsing prose.
 */
export function recoveryAdmissionExtrasForWire(err: unknown): RecoveryAdmissionWireExtras {
  const source = err as
    | {
        recoveryAdmissionReason?: unknown;
        nextEligibleAt?: unknown;
        pendingPressureGapCount?: unknown;
      }
    | null
    | undefined;
  const extras: {
    next_eligible_at?: string;
    pending_pressure_gap_count?: number;
    recovery_admission_reason?: string;
  } = {};
  if (typeof source?.recoveryAdmissionReason === "string" && source.recoveryAdmissionReason) {
    extras.recovery_admission_reason = source.recoveryAdmissionReason;
  }
  if (typeof source?.nextEligibleAt === "string" && source.nextEligibleAt) {
    extras.next_eligible_at = source.nextEligibleAt;
  }
  if (
    typeof source?.pendingPressureGapCount === "number" &&
    Number.isFinite(source.pendingPressureGapCount) &&
    source.pendingPressureGapCount >= 0
  ) {
    extras.pending_pressure_gap_count = source.pendingPressureGapCount;
  }
  return extras;
}

/**
 * Map a domain error `code` to its HTTP status. Callers default to 500 for any
 * code not listed here (`codeToStatus[code] || 500`). This table is the single
 * source of truth for the status an envelope advertises per error code.
 */
export const codeToStatus: Readonly<Record<string, number>> = {
  access_denied: 403,
  ambiguous_connection: 409,
  ambiguous_connector_instance: 400,
  ambiguous_schema_detail: 409,
  approval_conflict: 409,
  archive_reconnect_resume_failed: 502,
  authentication_error: 401,
  blob_not_found: 404,
  blob_publication_conflict: 409,
  browser_enrollment_shell_required: 400,
  connection_is_grouping_canonical: 409,
  connection_not_found: 404,
  connection_has_records: 409,
  connection_run_active: 409,
  // A connector download stopped by one of its checks (see connector-install/registry-fetch.ts).
  connector_download_address_refused: 502,
  connector_download_proxy_sign_in: 502,
  connector_download_refused: 502,
  connector_in_use: 409,
  // A registration or install update that the connector's held source identity refuses: the
  // connector still retains its older synthetic source identity (`refused`), or the identity
  // conflicts with a current one or a verified move cannot be made safely (`collision`). The change rolls back;
  // retrying returns the same refusal. Previously reported as 400 invalid_request.
  connector_source_identity_collision: 409,
  connector_source_identity_refused: 409,
  connector_run_active: 409,
  // A registration or install offers other content under a version this server already accepted. Nothing changes.
  declaration_equivocation: 409,
  // A person who is not an admin asked to install a catalog version other than the current one.
  connector_version_not_current: 403,
  // A person who is not an admin asked to install over an active version of that connector.
  connector_replace_needs_admin: 403,
  // An update named a data source that was removed after the offer or the batch was made.
  connector_update_not_installed: 409,
  connector_update_sync_running: 409,
  connection_tombstoned: 409,
  connector_instance_busy: 503,
  // A write held the gate past its hold limit and has not finished; waiting does not end on its own.
  connector_instance_storage_stalled: 503,
  // A storage lock that is not the writer gate stayed taken past its wait.
  storage_lock_timeout: 503,
  // A list that PostgreSQL cannot read from an index took too long (postgres-records.ts, `listTookTooLong`).
  record_list_timeout: 503,
  app_read_busy: 503,
  // A revision exists but is not in a state the requested transition allows
  // (e.g. confirming an already-active or superseded revision).
  connector_instance_config_not_proposed: 409,
  connector_instance_config_revision_not_found: 404,
  // The caller's `base_revision`/`base_epoch` did not match the connection's
  // current pointer. 409 matches how every other optimistic-concurrency and
  // wrong-state conflict in this table is reported (`approval_conflict`,
  // `interaction_id_mismatch`, `static_secret_identity_conflict`). The caller
  // must rebase against the returned current revision and retry — the store
  // never merges and never last-write-wins.
  // A recovered fragment (server/recovered-fragment.ts) never collects again: resume, reactivate and run refuse it.
  connector_instance_archived: 409,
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
  // The connection exists but no implementation is available to run it: no
  // verified install, no developer-local source, and no built-in fixture. 409
  // because the request is valid and the server state blocks it; the owner
  // resolves it by installing the connector (`POST
  // /v1/owner/connector-install/update`), then retries. The envelope carries
  // `connector_id` so a client can offer that action without parsing prose.
  connector_not_installed: 409,
  // The submitted value cannot be a secret (mask, placeholder, or whitespace
  // only). Unmapped codes fall through to 500 (`codeToStatus[code] || 500` in
  // index.ts / request-helpers.ts), which would show the owner an opaque
  // server error for something he can fix in the form — so it is mapped here
  // deliberately, alongside its sibling `owner_subject_required: 400`.
  credential_secret_invalid: 400,
  cursor_expired: 410,
  default_account_delete_unsupported: 409,
  field_not_found: 404,
  field_not_granted: 403,
  field_not_text: 422,
  "authorization_state.unsupported_legacy_shape": 401,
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
  // A provider sign-in connected some of its accounts and could not save the others (ref-provider-auth.ts).
  provider_auth_accounts_incomplete: 500,
  // A provider sign-in whose release or app settings changed before the provider returned (ref-provider-auth.ts).
  provider_auth_release_changed: 409,
  // A sync's connector renews its own token and the app settings for that are not saved (index.ts `renewalAppSettings`).
  provider_app_settings_missing: 409,
  // A connector asks for app settings that belong to a different sign-in (connector-environment-access.ts).
  provider_auth_settings_foreign: 409,
  // Connectors that share app settings sign in at different addresses, so a save could reach the wrong one.
  provider_app_config_address_conflict: 409,
  // The address that gets app settings changed after the owner's form showed it (index.ts, app settings save).
  provider_app_config_address_changed: 409,
  // A connector does not name its client ID and client secret (provider-auth/generic-dispatch.ts).
  provider_auth_settings_unnamed: 409,
  // A provider sign-in needs the connector's release (index.ts `resolveProviderSignInRelease`).
  provider_auth_release_required: 409,
  // A provider sign-in could not read its release or app settings when the provider returned (ref-provider-auth.ts).
  provider_auth_release_unreadable: 503,
  // Provider-pressure cooldown is active; the run was not started. The client
  // may retry after `next_eligible_at`. 425 Too Early is the closest standard
  // status for "this request is valid but the server is not ready to act yet."
  provider_pressure_cooldown: 425,
  query_not_found: 404,
  resource_limit: 413,
  resource_unconfigured: 503,
  run_already_active: 409,
  run_not_writable: 409,
  run_owner_mismatch: 403,
  run_terminal: 503,
  // This server runs no syncs, so a schedule cannot be changed (index.ts `scheduleControl`).
  schedules_unavailable: 503,
  source_webhook_event_conflict: 409,
  "source.authorization_details_invalid": 400,
  // The owner approved a review that is no longer the current one.
  stale_review: 409,
  static_secret_binding_invalid: 409,
  static_secret_draft_required: 409,
  static_secret_setup_not_saved: 409,
  static_secret_identity_ambiguous: 409,
  static_secret_identity_conflict: 409,
  static_secret_identity_mismatch: 409,
  static_secret_identity_missing: 502,
  static_secret_identity_revoked: 409,
  static_secret_identity_unavailable: 503,
  static_secret_identity_unverified_replacement: 409,
  stream_not_declared: 404,
  unknown_field: 400,
  unsupported_version: 400,
};
