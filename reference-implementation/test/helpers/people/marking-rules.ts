// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the proof leaves alone when it puts a marker into a person's text.
 *
 * Marking rewrites every text value in the rows that belong to a person, so a
 * leak of any of it shows up as the marker. A value the server reads back and
 * acts on cannot take a marker: replacing `"active"` with `MARK-A-...` makes
 * the server treat the row as something else. Those columns, and those keys
 * inside JSON columns, are listed here, each with the reason it cannot take one.
 *
 * Columns that hold an id (a key, a reference to a key, or a name ending in
 * `_id`, `_ids` or `_key`) are not listed: the proof watches for their values
 * as ids (see personal-data.ts `isIdColumn`) and leaves them as they are.
 *
 * A rule names a column glob (`*` matches any run of characters) and, when it
 * is about one table, a table glob. It applies to the column of that name and
 * to a key of that name inside any JSON value. `columnOnly` makes it apply to
 * the column and not to JSON keys. Every rule must match something in the
 * live schema (the test fails for a stale rule), unless it names a backend
 * and the run is on the other one.
 */

export interface SkipRule {
	/** Only the column, not keys of that name inside JSON values. */
	readonly columnOnly?: boolean;
	/** Only keys of that name inside JSON values, not a column of that name. */
	readonly jsonOnly?: boolean;
	/** Column name or JSON key, `*` as a wildcard. */
	readonly match: string;
	readonly reason: string;
	/** Table name, `*` as a wildcard. Default: every table. */
	readonly table?: string;
}

export const SKIP_RULES: readonly SkipRule[] = [
	// Time. The server parses these and compares them.
	{ match: "*_at", reason: "a timestamp stored as text; the server parses and compares it" },
	{ match: "*_time", reason: "a time stored as text; the server parses and compares it" },
	{ match: "earliest_*", reason: "a time stored as text; the server parses and compares it" },
	{ match: "latest_*", reason: "a time stored as text; the server parses and compares it" },
	{ match: "next_attempt_after", reason: "a time stored as text; the server parses and compares it" },
	{ match: "*_start", reason: "a time stored as text; the server parses and compares it" },
	{ match: "*_end", reason: "a time stored as text; the server parses and compares it" },
	// Values the server computes from other values and compares on read.
	{ match: "*_hash", reason: "a hash the server computes from other values and compares on read" },
	{ match: "*_digest", reason: "a digest the server computes from other values and compares on read" },
	{ match: "*_sha256", reason: "a hash the server computes from other values and compares on read" },
	{ match: "sha256", reason: "a hash of a stored blob; the blob is read back and checked against it" },
	{ match: "*_fingerprint", reason: "a fingerprint the server computes and compares to detect change" },
	{ match: "*_revision", reason: "a revision the server computes and compares to detect change" },
	{ match: "*_generation", reason: "a generation counter the server compares" },
	{ match: "generation", reason: "a generation counter the server compares" },
	{ match: "version", reason: "a schema or contract version the server branches on" },
	{ match: "*_version", reason: "a schema or contract version the server branches on" },
	{ match: "input_identity", reason: "an identity the server computes from the indexed input and compares" },
	// Fixed values the code branches on.
	{ match: "status", reason: "a fixed value (active, pending, ...) the server branches on" },
	{ match: "*_status", reason: "a fixed value the server branches on" },
	{ match: "*_state", reason: "a fixed value the server branches on" },
	{ match: "kind", reason: "a fixed value the server branches on" },
	{ match: "*_kind", reason: "a fixed value the server branches on" },
	{ match: "type", reason: "a fixed value the server branches on" },
	{ match: "*_type", reason: "a fixed value the server branches on" },
	{ match: "*_mode", reason: "a fixed value the server branches on" },
	{ match: "lifecycle", reason: "a fixed value the server branches on" },
	{ match: "phase", reason: "a fixed value the server branches on" },
	{ match: "health", reason: "a fixed value the server branches on" },
	{ match: "backend", reason: "a fixed value the server branches on" },
	{ match: "provider", reason: "a fixed value (the provider's name) the server branches on" },
	{ match: "operation", reason: "a fixed value the server branches on" },
	{ match: "cause", reason: "a fixed value the server branches on" },
	{ match: "origin", reason: "a fixed value the server branches on" },
	{ match: "priority_class", reason: "a fixed value the server branches on" },
	{ match: "sensitivity", reason: "a fixed value the server branches on" },
	{ match: "resolution", reason: "a fixed value the server branches on" },
	{ match: "scheme", reason: "a fixed value the server branches on" },
	{ match: "issuer", reason: "a fixed value the server compares" },
	{ match: "stream", reason: "a stream's name; the server joins on it and it is the same for every person" },
	{ match: "stream_*", reason: "a stream's name; the server joins on it" },
	{ match: "*_stream", reason: "a stream's name; the server joins on it" },
	{ match: "purpose_code", reason: "a fixed value the server branches on" },
	{ match: "*_reason_code", reason: "a fixed value the server branches on" },
	{ match: "reason_code", reason: "a fixed value the server branches on" },
	{ match: "reason", reason: "a fixed value (a reason code) the server branches on" },
	{ match: "disabled_reason", reason: "a fixed value the server branches on" },
	{ match: "acquisition_method", reason: "a fixed value the server branches on" },
	{ match: "distance_metric", reason: "a fixed value the server branches on" },
	{ match: "model_id", reason: "a fixed model identifier the server compares to its own" },
	{ match: "platform", reason: "a fixed value the server branches on" },
	{ match: "collection_revision_event", reason: "a fixed value the server branches on" },
	{ match: "run_order_event", reason: "a fixed value the server branches on" },
	// Addresses and secrets the server uses to reach or open something.
	{ match: "*_url", reason: "an address the server calls or redirects to; a marker is not an address" },
	{ match: "*_uri", reason: "an address the server calls or redirects to; a marker is not an address" },
	{ match: "*_uris", reason: "addresses the server redirects to; a marker is not an address" },
	{ match: "*_secret", reason: "a secret the server uses to sign or open something" },
	{ match: "secret_text", reason: "a secret the server uses to sign a delivery" },
	{ match: "token", reason: "a credential the server compares" },
	{ match: "code", reason: "a one-time code the server looks the row up by" },
	{ match: "p256dh", reason: "a push key; a marker is not a valid key, so the push service would refuse it" },
	{ match: "auth", reason: "a push key; a marker is not a valid key, so the push service would refuse it" },
	{ match: "code_challenge", reason: "a PKCE challenge the server compares" },
	{ match: "code_challenge_method", reason: "a PKCE method the server branches on" },
	{ match: "*_path", reason: "a path on disk or in a document the server opens" },
	{ match: "ip_address", reason: "an address the server compares to the request's" },
	{ columnOnly: true, match: "field", reason: "the name of the indexed field (subject, body); the server reads it back to say which field matched", table: "lexical_search_index" },
	// Names inside JSON values that the server joins on.
	{ jsonOnly: true, match: "name", reason: "inside a grant or a request, the name of a stream or a field; the server matches it against the manifest" },
	{ jsonOnly: true, match: "fields", reason: "the names of the fields a grant covers; the server matches them against the manifest" },
	// Counters kept as text and flags.
	{ match: "*_count", reason: "a number kept as text" },
	{ match: "*_bytes", reason: "a number kept as text" },
	{ match: "owner_epoch", reason: "an epoch number the server compares" },
	{ match: "scope", reason: "a scope the server joins on" },
	{ match: "scope_key", reason: "a key the server joins on" },
	{ match: "record_family", reason: "a name the server groups by" },
	{ match: "measure", reason: "a name the server groups by" },
	{ match: "grain_key", reason: "a key the server groups by" },
];
