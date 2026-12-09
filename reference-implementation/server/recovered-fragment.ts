// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A recovered fragment: a connection row that exists only so records whose data source was removed have a data
 * source to be read under. Its records are real and readable; collection for it never resumes. Sources lists it
 * (`deriveSourceVisibility` in ref-control.ts classifies it `"archived"`), and no status write may make it active
 * (`assertNotRecoveredFragment`, called by the connection store's status writers).
 *
 * The shape: a `historical_archive` binding whose `recovery_reason` is exactly `connection_metadata_missing`, with no
 * UAT-transfer marker. A `historical_archive` binding that carries a UAT-transfer marker is a transferred source, not
 * a bare fragment, and is a live connection.
 */

/** The one `recovery_reason` a fragment carries. */
export const PURE_FRAGMENT_RECOVERY_REASON = "connection_metadata_missing";

/** The binding a fragment is written with (server/people-upgrade.ts writes it for a removed data source). */
export const RECOVERED_FRAGMENT_BINDING = Object.freeze({
	kind: "historical_archive",
	recovery_reason: PURE_FRAGMENT_RECOVERY_REASON,
});

// Any of these on `source_binding` marks the row as a UAT-transferred/manual import that happens to also carry a
// `historical_archive` binding. Provider-neutral: this checks for the PRESENCE of a transfer marker, never a
// connector or provider id.
function hasUatTransferMarker(binding: Record<string, unknown>): boolean {
	if (typeof binding.latest_uat_source_instance_id === "string" && binding.latest_uat_source_instance_id) {
		return true;
	}
	return binding.recovery_reason === "uat_record_transfer";
}

/** Whether a connection's `source_binding` (parsed, or its JSON text) is a recovered fragment's. */
export function isRecoveredFragmentBinding(binding: unknown): boolean {
	let value = binding;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return false;
		}
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	return record.kind === "historical_archive" && record.recovery_reason === PURE_FRAGMENT_RECOVERY_REASON && !hasUatTransferMarker(record);
}

/**
 * Whether `instance` is an archived entry an app may be granted for `connectorId`: a recovered fragment of that
 * service, paused as the before-invite check left it (records saved from a data source that was removed). It never
 * collects, so it is never active; the approval chooser offers it by its own id only.
 *
 * Whose it is stays the caller's check: each caller compares the row's owner with the person it already acts for, so
 * this takes no person.
 */
export function isGrantableArchivedEntry(
	instance: { readonly connectorId?: unknown; readonly sourceBinding?: unknown; readonly status?: unknown } | null | undefined,
	connectorId: string,
): boolean {
	return instance != null && instance.connectorId === connectorId && instance.status === "paused" && isRecoveredFragmentBinding(instance.sourceBinding);
}

/**
 * Refuse a write that would make a recovered fragment collect again, or turn it into something else. Thrown as
 * `connector_instance_archived` (409).
 *
 * The connection store calls it from its two writers of an existing row's status and binding: `updateStatus` (every
 * resume, reactivate and run-admission path writes the status through it; pausing or removing a fragment stays
 * allowed) and `upsert` (an upsert that meets an existing fragment is refused outright, whatever it writes). The
 * credential capture route calls it before it writes anything to the connection.
 */
export function assertNotRecoveredFragment(connectorInstanceId: string, status: string | "any", binding: unknown): void {
	if (status === "paused" || status === "revoked" || !isRecoveredFragmentBinding(binding)) {
		return;
	}
	const err = new Error(
		`Connection '${connectorInstanceId}' keeps records from a data source that was removed; it cannot collect again.`,
	) as Error & { code: string };
	err.code = "connector_instance_archived";
	throw err;
}
