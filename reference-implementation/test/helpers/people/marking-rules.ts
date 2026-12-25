// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the proof leaves alone when it puts a marker into a person's text.
 *
 * Marking rewrites every text value in the rows that belong to a person, so a
 * leak of any of it shows up as the marker. A value the server reads back and
 * acts on cannot take a marker: replacing `"active"` with `MARK-A-...` makes
 * the server treat the row as something else. Those columns, and those keys
 * inside JSON columns, are listed here.
 *
 * A name is a claim about what a column holds, so each rule also says what its
 * values must look like (`expects`). For a column, the test checks every value
 * the rule left alone against that shape: a column that a wildcard catches by
 * accident, and that holds a person's free text, fails the check instead of
 * passing as "not text". For a key inside a JSON value the rule is a gate: a
 * string under a key the rule names is kept only if it has the shape, else it is
 * text and takes a marker (a filter that lists its operators under a key called
 * `size_bytes` is not a size).
 *
 * Columns with a role (a key of their table, the owner, a proven reference)
 * are not listed: the proof watches for their values as ids and leaves them
 * as they are (personal-data.ts `findColumnRoles`). A rule with `scan` names
 * a column that is not a key but whose values the server joins on and that
 * are the same kind of thing as an id (a correlation id): its values are
 * watched for as ids too.
 *
 * A rule names a column glob (`*` matches any run of characters) and, when it
 * is about one table, a table glob. It applies to the column of that name and
 * to a key of that name inside any JSON value. `columnOnly` makes it apply to
 * the column and not to JSON keys. Every rule must match something in the
 * live schema (the test fails for a stale rule).
 */

/** What the values a rule leaves alone must look like. */
export type Shape =
	| "address" // a URL, a URN or a path, or a JSON list of them; no whitespace. Also watched for by exact value
	| "number" // digits
	| "opaque" // a hash, key, secret or code: no whitespace. Broad, so the replay also watches for each value kept under it by its exact value
	| "timestamp" // a time the date parser reads
	| "token" // one fixed word: letters, digits and `_ . : - / *`
	| "tokens"; // several such words separated by spaces

/** An empty string holds no text, so it has no shape to check. */
export const hasShape = (shape: Shape, value: string): boolean => value === "" || SHAPES[shape](value);

export const SHAPES: Readonly<Record<Shape, (value: string) => boolean>> = {
	address: (value) => {
		// A scheme and no whitespace (`https://...`, `urn:...`), or an absolute or relative path.
		const one = (text: string) => /^(?:[a-z][a-z0-9+.-]*:|\.{0,2}\/)\S*$/i.test(text);
		if (value.trimStart().startsWith("[")) {
			try {
				const list: unknown = JSON.parse(value);
				return Array.isArray(list) && list.every((item) => typeof item === "string" && one(item));
			} catch {
				return false;
			}
		}
		return one(value);
	},
	number: (value) => /^-?\d+(\.\d+)?$/.test(value),
	opaque: (value) => /^\S+$/.test(value),
	timestamp: (value) => /^\d{9,}$/.test(value) || !Number.isNaN(Date.parse(value)),
	token: (value) => /^[A-Za-z0-9_.:\-/*]{1,128}$/.test(value),
	tokens: (value) => /^[A-Za-z0-9_.:\-/*]+( [A-Za-z0-9_.:\-/*]+)*$/.test(value) && value.length <= 256,
};

export interface SkipRule {
	/** Only the column, not keys of that name inside JSON values. */
	readonly columnOnly?: boolean;
	/** What the values left alone must look like; the test checks every one. */
	readonly expects: Shape;
	/** Only keys of that name inside JSON values, not a column of that name. */
	readonly jsonOnly?: boolean;
	/** Column name or JSON key, `*` as a wildcard. */
	readonly match: string;
	readonly reason: string;
	/** Also watch for the values of this column as ids. */
	readonly scan?: boolean;
	/** Table name, `*` as a wildcard. Default: every table. */
	readonly table?: string;
}

const TIME = "a time stored as text; the server parses and compares it";
const COMPUTED = "a value the server computes from other values and compares on read";
const FIXED = "a fixed value the server branches on";
const ADDRESS = "an address the server calls or redirects to; a marker is not an address";
const NUMBER = "a number kept as text";
const NAME = "a name the server joins on or groups by";

export const SKIP_RULES: readonly SkipRule[] = [
	// Time. The server parses these and compares them.
	{ expects: "timestamp", match: "*_at", reason: TIME },
	{ expects: "timestamp", match: "*_time", reason: TIME },
	{ expects: "timestamp", match: "next_attempt_after", reason: TIME },
	{ expects: "timestamp", match: "*_start", reason: TIME },
	{ expects: "timestamp", match: "*_end", reason: TIME },
	// Values the server computes from other values and compares on read.
	{ expects: "opaque", match: "*_hash", reason: COMPUTED },
	{ expects: "opaque", match: "*_digest", reason: COMPUTED },
	{ expects: "opaque", match: "*_sha256", reason: COMPUTED },
	{ expects: "opaque", match: "sha256", reason: "a hash of a stored blob; the blob is read back and checked against it" },
	{ expects: "opaque", match: "*_fingerprint", reason: COMPUTED },
	{ expects: "opaque", match: "*_revision", reason: COMPUTED },
	{ expects: "opaque", match: "*_generation", reason: "a generation marker the server compares" },
	{ expects: "opaque", match: "generation", reason: "a generation marker the server compares" },
	{ expects: "token", match: "version", reason: "a schema or contract version the server branches on" },
	{ expects: "token", match: "*_version", reason: "a schema or contract version the server branches on" },
	{ expects: "opaque", match: "input_identity", reason: "an identity the server computes from the indexed input and compares" },
	{ expects: "opaque", match: "indexed_identity", reason: "the field names, model and storage a saved search index position holds for; the server computes them and compares them on read" },
	{ expects: "opaque", match: "client_sector", reason: "part of the unique key under which the server finds a pairwise handle; marking it makes two handles share one key" },
	{ expects: "opaque", match: "handle", reason: "the pairwise handle an app is given; the server finds the identity it stands for by this exact value" },
	{ expects: "opaque", match: "canonical_source_id", reason: "the source address the server binds an app's instance to and compares on read" },
	// Fixed values the code branches on.
	{ expects: "token", match: "status", reason: FIXED },
	{ expects: "token", match: "*_status", reason: FIXED },
	{ expects: "token", match: "*_state", reason: FIXED },
	{ expects: "token", match: "kind", reason: FIXED },
	{ expects: "token", match: "query_shape", reason: "the kind of read an app made; the app history selects its rows by it" },
	{ expects: "token", match: "*_kind", reason: FIXED },
	{ expects: "token", match: "type", reason: FIXED },
	{ expects: "token", match: "*_type", reason: FIXED },
	{ expects: "token", match: "*_mode", reason: FIXED },
	{ expects: "token", match: "lifecycle", reason: FIXED },
	{ expects: "token", match: "phase", reason: FIXED },
	{ expects: "token", match: "health", reason: FIXED },
	{ expects: "token", match: "backend", reason: FIXED },
	{ expects: "token", match: "provider", reason: "a fixed value (the provider's name) the server branches on" },
	{ expects: "token", match: "operation", reason: FIXED },
	{ expects: "token", match: "cause", reason: FIXED },
	{ expects: "token", match: "origin", reason: FIXED },
	{ expects: "token", match: "priority_class", reason: FIXED },
	{ expects: "token", match: "sensitivity", reason: FIXED },
	{ expects: "token", match: "resolution", reason: FIXED },
	{ expects: "token", match: "scheme", reason: FIXED },
	{ expects: "token", match: "issuer", reason: "a fixed value the server compares" },
	{ expects: "token", match: "purpose_code", reason: FIXED },
	{ expects: "token", match: "*_reason_code", reason: FIXED },
	{ expects: "token", match: "reason_code", reason: FIXED },
	{ expects: "token", match: "reason", reason: "a fixed value (a reason code) the server branches on" },
	{ expects: "token", match: "disabled_reason", reason: FIXED },
	{ expects: "token", match: "acquisition_method", reason: FIXED },
	{ expects: "token", match: "distance_metric", reason: FIXED },
	{ expects: "opaque", match: "model_id", reason: "a fixed model identifier the server compares to its own" },
	{ expects: "token", match: "platform", reason: FIXED },
	{ expects: "token", match: "collection_revision_event", reason: FIXED },
	{ expects: "token", match: "run_order_event", reason: FIXED },
	// Names the server joins on. They are the same for every person.
	{ expects: "token", match: "stream", reason: "a stream's name; the server joins on it and it is the same for every person" },
	{ expects: "token", match: "stream_*", reason: "a stream's name; the server joins on it" },
	{ expects: "token", match: "*_stream", reason: "a stream's name; the server joins on it" },
	{ columnOnly: true, expects: "token", match: "field", reason: "the name of the indexed field (subject, body); the server reads it back to say which field matched", table: "lexical_search_index" },
	{ expects: "address", jsonOnly: true, match: "id", reason: "inside a grant or a package, the registry address of the source it names; the server compares it to the connector's manifest", table: "grant*" },
	{ expects: "token", jsonOnly: true, match: "name", reason: "inside a grant or a request, the name of a stream or a field; the server matches it against the manifest" },
	{ expects: "token", jsonOnly: true, match: "fields", reason: "the names of the fields a grant covers; the server matches them against the manifest" },
	{ expects: "token", jsonOnly: true, match: "required_fields", reason: "the names of the fields a grant always returns; the server checks them against the grant's fields" },
	{ expects: "token", jsonOnly: true, match: "sort_field", reason: "the name of the field a grant sorts by; the server checks it against the grant's fields" },
	{ expects: "tokens", match: "scope", reason: "a scope the server joins on" },
	{ expects: "token", match: "scope_key", reason: "a key the server joins on" },
	{ expects: "token", match: "record_family", reason: NAME },
	{ expects: "token", match: "measure", reason: NAME },
	{ expects: "token", match: "grain_key", reason: NAME },
	// Addresses and secrets the server uses to reach or open something.
	{ expects: "address", match: "*_url", reason: ADDRESS },
	{ expects: "address", match: "*_uri", reason: ADDRESS },
	{ expects: "address", match: "*_uris", reason: ADDRESS },
	{ expects: "opaque", match: "*_secret", reason: "a secret the server uses to sign or open something" },
	{ columnOnly: true, expects: "opaque", match: "secret_text", reason: "a secret the server uses to sign a delivery" },
	{ columnOnly: true, expects: "opaque", match: "token", reason: "a credential the server compares" },
	{ columnOnly: true, expects: "opaque", match: "code", reason: "a one-time code the server looks the row up by" },
	{ columnOnly: true, expects: "opaque", match: "p256dh", reason: "a push key; a marker is not a valid key, so the push service would refuse it" },
	{ columnOnly: true, expects: "opaque", match: "auth", reason: "a push key; a marker is not a valid key, so the push service would refuse it" },
	{ columnOnly: true, expects: "opaque", match: "code_challenge", reason: "a PKCE challenge the server compares" },
	{ columnOnly: true, expects: "token", match: "code_challenge_method", reason: "a PKCE method the server branches on" },
	{ columnOnly: true, expects: "opaque", match: "*_path", reason: "a path on disk or in a document the server opens" },
	{ expects: "token", jsonOnly: true, match: "issuance_path", reason: "inside an audit event, the fixed name of the route a token was issued through" },
	{ columnOnly: true, expects: "token", match: "ip_address", reason: "an address the server compares to the request's" },
	// Correlation ids. They are not keys of the table that holds them, but the server looks
	// rows up by them and answers with them, so they are watched for as ids.
	{ expects: "opaque", match: "trace_id", reason: "a correlation id the server looks rows up by; it is watched for as an id, not marked", scan: true },
	// Counters kept as text.
	{ expects: "number", match: "*_count", reason: NUMBER },
	{ expects: "number", match: "*_bytes", reason: NUMBER },
	{ expects: "number", match: "owner_epoch", reason: "an epoch number the server compares" },
];
