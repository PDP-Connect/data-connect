// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	type PairwiseInstanceBinding,
	type ValidatedPairwiseInstanceBindings,
	validatePairwiseInstanceBindings,
} from "./pairwise-identity.ts";
import type { ResponseRecord } from "./records.ts";
import { blobFetchUrl } from "./blob-fetch-url.ts";
import { APP_READ_BUSY_CODE, appReadBusyError } from "./app-read-scope.ts";

type IdentityError = Error & { code: string; param?: string };

function identityError(
	code: string,
	message: string,
	param?: string,
): IdentityError {
	return Object.assign(new Error(message), {
		code,
		...(param ? { param } : {}),
	});
}

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export interface PairwiseReadToken {
	readonly client_id?: unknown;
	readonly grant?: {
		readonly source?: { readonly id?: unknown } | null;
		readonly streams?:
			| readonly {
					readonly instance_ids?: readonly unknown[] | null;
					readonly name?: unknown;
			  }[]
			| null;
	} | null;
	readonly pdpp_instance_bindings?: unknown;
	readonly subject_id?: unknown;
}

export interface PairwiseReadMap {
	readonly bindings: readonly PairwiseInstanceBinding[];
	readonly byHandle: ReadonlyMap<string, string>;
	readonly byInternalId: ReadonlyMap<string, string>;
	readonly sourceId: string;
	readonly stream: string;
}

/**
 * Handle invariant: the handle derives from the app's sector, the issuer, the subject, the instance and the
 * source, not from the grant. It is unlinkable across apps. Two grants from the same app to the same source give
 * the same handle for the same instance, whatever their scope; the current grant decides only which instances
 * may be selected.
 *
 * Validate the complete authenticated client context before resolving a request selector. The grant names the
 * stored instances it authorizes; `pdpp_instance_bindings` must cover exactly those and is the only source of the
 * handle an app sees for each.
 */
export function pairwiseClientReadMap(
	token: PairwiseReadToken,
	sourceId: string,
	streamName: string,
): PairwiseReadMap {
	const grant = token?.grant;
	if (
		!nonEmpty(token?.client_id) ||
		!nonEmpty(token.subject_id) ||
		!grant ||
		!Array.isArray(grant.streams) ||
		!nonEmpty(grant.source?.id) ||
		grant.source.id !== sourceId
	) {
		throw identityError(
			"grant_invalid",
			"Authenticated client grant context is invalid",
		);
	}

	const streamNames = new Set<string>();
	const expected = new Set<string>();
	for (const stream of grant.streams) {
		if (
			!stream ||
			!nonEmpty(stream.name) ||
			streamNames.has(stream.name) ||
			!Array.isArray(stream.instance_ids) ||
			stream.instance_ids.length === 0
		) {
			throw identityError(
				"grant_invalid",
				"Authenticated client grant streams are invalid",
			);
		}
		streamNames.add(stream.name);
		const storedIds = new Set<string>();
		for (const storedId of stream.instance_ids) {
			if (!nonEmpty(storedId) || storedIds.has(storedId)) {
				throw identityError(
					"grant_invalid",
					"Authenticated client grant instances are invalid",
				);
			}
			storedIds.add(storedId);
			expected.add(JSON.stringify([sourceId, stream.name, storedId]));
		}
	}
	const target = grant.streams.find((stream) => stream.name === streamName);
	if (!target || !Array.isArray(target.instance_ids)) {
		throw identityError(
			"grant_invalid",
			"Requested stream is outside the authenticated grant",
		);
	}

	let bindings: ValidatedPairwiseInstanceBindings;
	try {
		if (!Array.isArray(token.pdpp_instance_bindings))
			throw new Error("missing bindings");
		bindings = validatePairwiseInstanceBindings(
			token.pdpp_instance_bindings as PairwiseInstanceBinding[],
		);
	} catch {
		throw identityError(
			"grant_invalid",
			"Authenticated client instance bindings are invalid",
		);
	}
	if (
		bindings.length !== expected.size ||
		bindings.some(
			(binding) =>
				Object.hasOwn(binding, "grant_id") ||
				!binding.stream ||
				!expected.has(
					JSON.stringify([
						binding.source_id,
						binding.stream,
						binding.rs_instance,
					]),
				),
		)
	) {
		throw identityError(
			"grant_invalid",
			"Authenticated client bindings do not exactly cover the grant",
		);
	}

	const byHandle = new Map<string, string>();
	const byInternalId = new Map<string, string>();
	for (const binding of bindings) {
		if (binding.stream !== streamName) continue;
		byHandle.set(binding.instance_id, binding.rs_instance);
		byInternalId.set(binding.rs_instance, binding.instance_id);
	}
	return { bindings, byHandle, byInternalId, sourceId, stream: streamName };
}

const OWNER_KEYS = "instance_id,rs_instance,source_id";

/** Validate the full authenticated owner binding set; unbound stored instances stay outside this map. */
export function pairwiseOwnerReadMap(
	token: PairwiseReadToken,
): PairwiseReadMap {
	let bindings: ValidatedPairwiseInstanceBindings;
	try {
		const raw = token?.pdpp_instance_bindings;
		if (!Array.isArray(raw)) throw new Error("missing owner bindings");
		for (const candidate of raw) {
			if (
				!candidate ||
				typeof candidate !== "object" ||
				Array.isArray(candidate) ||
				Object.keys(candidate).sort().join(",") !== OWNER_KEYS
			) {
				throw new Error("invalid owner binding shape");
			}
		}
		bindings = validatePairwiseInstanceBindings(
			raw as PairwiseInstanceBinding[],
		);
	} catch {
		throw identityError(
			"grant_invalid",
			"Authenticated owner instance bindings are invalid",
		);
	}
	const byHandle = new Map<string, string>();
	const byInternalId = new Map<string, string>();
	const sourceOfStoredId = new Map<string, string>();
	for (const binding of bindings) {
		// The reverse lookup is keyed by stored id alone, so one stored id under two sources, or with two handles,
		// would have the last binding replace the first without a sign. The validator checks that per source only.
		const priorSource = sourceOfStoredId.get(binding.rs_instance);
		if (
			priorSource !== undefined &&
			(priorSource !== binding.source_id || byInternalId.get(binding.rs_instance) !== binding.instance_id)
		) {
			throw identityError(
				"grant_invalid",
				"Authenticated owner instance bindings are invalid",
			);
		}
		sourceOfStoredId.set(binding.rs_instance, binding.source_id);
		byHandle.set(binding.instance_id, binding.rs_instance);
		byInternalId.set(binding.rs_instance, binding.instance_id);
	}
	return { bindings, byHandle, byInternalId, sourceId: "*", stream: "*" };
}

/** Narrow an already validated owner map to one authenticated source. */
export function pairwiseOwnerReadMapForSource(
	readMap: PairwiseReadMap,
	sourceId: string,
): PairwiseReadMap {
	const bindings = readMap.bindings.filter(
		(binding) => binding.source_id === sourceId,
	);
	return {
		bindings,
		byHandle: new Map(
			bindings.map((binding) => [binding.instance_id, binding.rs_instance]),
		),
		byInternalId: new Map(
			bindings.map((binding) => [binding.rs_instance, binding.instance_id]),
		),
		sourceId,
		stream: readMap.stream,
	};
}

/** Validate selector syntax without using authenticated identity state. */
export function parsePairwiseReadSelectorSyntax(
	query: Readonly<Record<string, unknown>>,
): string | null {
	const values: string[] = [];
	for (const key of ["instance_id", "connection_id"]) {
		if (!Object.hasOwn(query, key)) continue;
		const value = query[key];
		if (typeof value !== "string" || !value.trim()) {
			throw identityError(
				"invalid_request",
				"Instance selector must be supplied once as a non-empty string",
				key,
			);
		}
		values.push(value);
	}
	if (Object.hasOwn(query, "connector_instance_id")) {
		throw identityError(
			"invalid_request",
			"Use instance_id to select a record instance",
			"instance_id",
		);
	}
	if (values.length > 1 && values.some((value) => value !== values[0])) {
		throw identityError(
			"invalid_request",
			"Instance selectors must use the same public handle",
			"instance_id",
		);
	}
	return values[0] ?? null;
}

/** The refusal of a request that names no instance while its scope covers more than one. */
export function instanceIdRequired(): Error & { code: string; param?: string } {
	return identityError(
		"invalid_request",
		"instance_id is required when more than one record instance is available",
		"instance_id",
	);
}

/**
 * Parse the selector pair. Equal aliases are accepted; duplicate or malformed values fail closed. The value is a
 * public handle, or, for a saved link, a stored id that the caller's own scope holds.
 */
export function parsePairwiseReadSelector(
	query: Readonly<Record<string, unknown>>,
	readMap: PairwiseReadMap,
): { readonly handle: string; readonly internalId: string } {
	const handle = parsePairwiseReadSelectorSyntax(query);
	if (handle === null) {
		if (readMap.byHandle.size === 1) {
			const [handle, internalId] = readMap.byHandle.entries().next().value as [
				string,
				string,
			];
			return { handle, internalId };
		}
		if (readMap.byHandle.size === 0) {
			throw identityError(
				"not_found",
				"Instance is not available under this authorization",
				"instance_id",
			);
		}
		throw instanceIdRequired();
	}
	const internalId = readMap.byHandle.get(handle);
	if (!internalId) {
		// A link saved before handles existed names the stored id. It resolves only when that id is one the
		// caller's own grant or owner scope holds, and the answer is given with the public handle. An id outside
		// the scope is indistinguishable from an unknown one: the same not_found, nothing said about it.
		const publicHandle = readMap.byInternalId.get(handle);
		if (publicHandle) {
			return { handle: publicHandle, internalId: handle };
		}
		throw identityError(
			"not_found",
			"Instance is not available under this authorization",
			"instance_id",
		);
	}
	return { handle, internalId };
}

const CLIENT_EXPANSION_REFUSAL =
	/^(?:expand\[\]|expand_limit\[\.\.\.\]) is not supported for client-token reads in PDPP v0\.1$/;
const MANIFEST_INVALID =
	/^Connector manifest for [\w.:/-]{1,200} is malformed or no longer valid$/;

/** Keep translated storage identifiers and backend messages out of HTTP errors. */
export function safePairwiseDetailError(value: unknown): Error & {
	code: string;
	param?: string;
	retry_after_seconds?: number;
} {
	const source = value as { code?: unknown; param?: unknown } | null;
	const code = typeof source?.code === "string" ? source.code : "";
	if (code === APP_READ_BUSY_CODE) return appReadBusyError();
	const param =
		code === "invalid_request" &&
		typeof source?.param === "string" &&
		/^[a-z_]{1,64}$/.test(source.param)
			? source.param
			: undefined;
	const message = String((source as { message?: unknown } | null)?.message ?? "");
	if (code === "invalid_request") {
		// The client-token expansion refusal is fixed text that names only the parameter, and a caller
		// needs it to learn that expansion is unavailable to its token rather than malformed.
		const text = CLIENT_EXPANSION_REFUSAL.test(message)
			? message
			: "The record detail request is invalid";
		return Object.assign(new Error(text), {
			code,
			...(param ? { param } : {}),
		});
	}
	if (code === "connector_invalid" && MANIFEST_INVALID.test(message)) {
		// Names only the connector key the caller read through; the owner must repair that manifest.
		return Object.assign(new Error(message), { code });
	}
	// The message repeats only the field names the caller sent, then (see readable-fields.ts) the names the stream
	// declares as readable: manifest names, never values or stored ids.
	const unknownField = /^Unknown field: [\w.-]{1,128}(?:, [\w.-]{1,128})*\.(?: This stream's readable fields: [^\n]{1,2000})?$/.exec(message);
	if (code === "unknown_field" && unknownField) {
		return Object.assign(new Error(unknownField[0]), { code });
	}
	// A `fields` request outside the grant: the message names only the names the caller sent (Core `field_not_granted`).
	const ungranted = /^Fields are not in this grant: [^\s,]{1,128}(?:, [^\s,]{1,128})*\.$/.exec(message);
	if (code === "field_not_granted" && source?.param === "fields" && ungranted) {
		return Object.assign(new Error(ungranted[0]), { code, param: "fields" });
	}
	if (code === "stream_not_declared" || code === "invalid_expand") {
		const message = code === "stream_not_declared"
			? "The requested stream is not declared"
			: "The record expansion request is invalid";
		return Object.assign(new Error(message), { code });
	}
	if (code === "authorization_state.unsupported_legacy_shape") {
		return Object.assign(new Error("Fresh consent is required"), { code });
	}
	if (code === "grant_invalid") {
		return Object.assign(
			new Error("Grant is malformed or no longer valid"),
			{
				code,
			},
		);
	}
	if (code === "grant_stream_not_allowed") {
		return Object.assign(new Error("The requested stream is not available"), {
			code,
		});
	}
	if (
		code === "not_found" ||
		code === "connection_not_found" ||
		code === "connector_instance_not_found"
	) {
		return Object.assign(new Error("Record or source not found"), {
			code: "not_found",
		});
	}
	if (code === "field_not_found" || code === "field_not_granted") {
		return Object.assign(
			new Error("The requested record field is not available"),
			code === "field_not_granted" && source?.param === "fields" ? { code, param: "fields" } : { code },
		);
	}
	return Object.assign(new Error("Record detail request failed"), {
		code: "api_error",
	});
}

/** The window rules of record-field-window.ts: a selector's name and what it must be, never a value from the request. */
const WINDOW_RULE = /^(?:offset_chars|limit_chars|(?:before|after)_chars|before_chars and after_chars|q) (?:must be|require|is exclusive with) [a-z_ <=\d-]{1,40}$/;

/**
 * The error of a field-window read. Field-window codes keep their code with fixed text; everything else, including
 * any message that could carry a stored id, goes through `safePairwiseDetailError`.
 */
export function safePairwiseFieldWindowError(value: unknown): Error & {
	code: string;
	param?: string;
	retry_after_seconds?: number;
} {
	const source = value as { code?: unknown; param?: unknown } | null;
	const code = typeof source?.code === "string" ? source.code : "";
	const fixed: Record<string, string> = {
		field_not_text: "The requested field is not a text field",
		invalid_field_path: "The field path is invalid",
		query_not_found: "The text was not found in the requested field",
	};
	if (code in fixed) {
		return Object.assign(new Error(fixed[code] as string), {
			code,
			...(typeof source?.param === "string" && /^[a-z_]{1,64}$/.test(source.param)
				? { param: source.param }
				: {}),
		});
	}
	if (code === "invalid_window") {
		const param =
			typeof source?.param === "string" && /^[a-z_]{1,64}$/.test(source.param)
				? source.param
				: undefined;
		const message = (value as { message?: unknown }).message;
		const text = typeof message === "string" && WINDOW_RULE.test(message) ? message : `${param ?? "window"} must be an integer`;
		return Object.assign(new Error(text), {
			code,
			...(param ? { param } : {}),
		});
	}
	return safePairwiseDetailError(value);
}

const INTERNAL_SELECTOR_KEYS = [
	"connection_id",
	"connector_instance_id",
] as const;

/**
 * What a record read does with each top-level member of the stored envelope. The answer is deny-by-default: it is
 * built from the members classified here and nothing else, so a field a producer adds that this code has not
 * classified never reaches the app. The table is keyed by the envelope type, so adding a member to the type fails
 * the compiler until someone decides which of the three it is:
 *   pass    the protocol's own member, carrying no identity; copied as it is (`data` is the application's, never inspected)
 *   screen  a string the stored id could appear in: kept only when it is a string that does not hold the stored id
 *   rebuild links, meta, expanded and instance_id are rebuilt from validated parts and the public handle
 *   drop    the stored selectors; the app is given the handle instead
 */
const ENVELOPE_MEMBERS = {
	connection_id: "drop",
	connector_instance_id: "drop",
	data: "pass",
	deleted: "pass",
	deleted_at: "pass",
	display_name: "screen",
	emitted_at: "pass",
	expanded: "rebuild",
	id: "pass",
	instance_id: "rebuild",
	links: "rebuild",
	meta: "rebuild",
	object: "pass",
	placement: "drop",
	record_json_bytes: "pass",
	removal: "pass",
	stream: "pass",
} as const satisfies Record<keyof ResponseRecord | "links", "pass" | "screen" | "rebuild" | "drop">;

function envelopeMember(key: string): "pass" | "screen" | "rebuild" | "drop" {
	return Object.hasOwn(ENVELOPE_MEMBERS, key) ? ENVELOPE_MEMBERS[key as keyof typeof ENVELOPE_MEMBERS] : "drop";
}

type RebuiltMember = {
	[K in keyof typeof ENVELOPE_MEMBERS]: (typeof ENVELOPE_MEMBERS)[K] extends "rebuild" ? K : never;
}[keyof typeof ENVELOPE_MEMBERS];

interface RebuildContext {
	handle: string;
	internalId: string;
	readMap: PairwiseReadMap;
}

/** How each rebuilt member is made from its stored value; undefined leaves the member out. Keyed by the same table. */
const REBUILD: Record<RebuiltMember, (item: unknown, context: RebuildContext) => unknown> = {
	expanded: (item, { internalId, readMap }) => projectExpandedRelations(item, readMap, internalId),
	instance_id: (_item, { handle }) => handle,
	links: (item, { handle, internalId }) => publicProtocolLinks(item, handle, internalId),
	meta: (item, { internalId }) => publicProtocolMeta(item, internalId),
};

/** Project record envelopes and expanded children without changing application data. */
export function projectPairwiseDetailRecord(
	value: unknown,
	readMap: PairwiseReadMap,
	inheritedInternalId: string | null = null,
): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw identityError("grant_invalid", "Stored record envelope is invalid");
	}
	const record = value as Record<string, unknown>;
	const selectors = INTERNAL_SELECTOR_KEYS.map((key) => record[key]).filter(
		(selector) => selector !== undefined && selector !== null,
	);
	if (
		selectors.some(
			(selector) => typeof selector !== "string" || selector !== selectors[0],
		)
	) {
		throw identityError(
			"grant_invalid",
			"Stored record envelope has inconsistent instance identity",
		);
	}
	const internalId =
		(selectors[0] as string | undefined) ?? inheritedInternalId;
	if (
		!internalId ||
		(inheritedInternalId && internalId !== inheritedInternalId)
	) {
		throw identityError(
			"grant_invalid",
			"Stored record envelope is outside its selected instance",
		);
	}
	const handle = readMap.byInternalId.get(internalId);
	if (!handle)
		throw identityError(
			"grant_invalid",
			"Stored record is outside the authenticated instance set",
		);
	// The selected handle replaces whatever the envelope carries, so an instance_id that names another instance would
	// be silently relabelled as this one. A stored envelope carries its own stored id there (records.ts sets
	// instance_id = connection_id), and an already projected one carries the handle; anything else is refused.
	if (record.instance_id !== undefined && record.instance_id !== handle && record.instance_id !== internalId) {
		throw identityError(
			"grant_invalid",
			"Stored record envelope names a different instance",
		);
	}
	// The envelope is built from the classified members only (see ENVELOPE_MEMBERS): anything else on the stored
	// record, including a field a producer adds later, is left out. Members keep the stored order, so a record with
	// nothing to screen serializes exactly as it did; instance_id takes its own place, or the end if it had none.
	const rebuild = { handle, internalId, readMap };
	const entries: Array<[string, unknown]> = [];
	for (const [key, item] of Object.entries(record)) {
		// An absent value (an own key holding undefined) is not serialized, so there is nothing to project.
		if (item === undefined) continue;
		const member = envelopeMember(key);
		if (member === "drop") continue;
		if (member === "rebuild") {
			const rebuilt = REBUILD[key as RebuiltMember](item, rebuild);
			if (rebuilt === undefined) continue;
			entries.push([key, rebuilt]);
		} else if (member === "screen") {
			if (typeof item === "string" && !holdsStoredId(item, internalId)) entries.push([key, item]);
		} else if (key === "data") {
			entries.push([key, withBlobInstanceHandle(item, handle)]);
		} else {
			entries.push([key, item]);
		}
	}
	const projected: Record<string, unknown> = Object.fromEntries(entries);
	if (!Object.hasOwn(projected, "instance_id")) projected.instance_id = handle;
	return projected;
}

/**
 * The server writes `fetch_url` onto a record's `blob_ref` with the stored instance id in it. An app is given its own
 * handle there, like everywhere else. The rest of `data` is the application's and is left as it is.
 */
function withBlobInstanceHandle(data: unknown, handle: string): unknown {
	if (!data || typeof data !== "object" || Array.isArray(data)) return data;
	const record = data as Record<string, unknown>;
	const ref = record.blob_ref;
	if (!ref || typeof ref !== "object" || Array.isArray(ref)) return data;
	const blobRef = ref as Record<string, unknown>;
	if (typeof blobRef.blob_id !== "string" || typeof blobRef.fetch_url !== "string") return data;
	return { ...record, blob_ref: { ...blobRef, fetch_url: blobFetchUrl(blobRef.blob_id, handle) } };
}

/**
 * The relation map of a record: each relation is null (a has_one with no match), one child record, or a list of
 * them. Anything else is refused, so nothing of another shape reaches the answer.
 */
function projectExpandedRelations(expanded: unknown, readMap: PairwiseReadMap, internalId: string): Record<string, unknown> {
	// A stored record read carries `expanded` only as a map of relations (both stores write `{}` and then fill it);
	// null appears only as one relation's value, never as the whole field. A producer that ever emits a null `expanded`
	// must change this check together with the record-detail compatibility test.
	if (!expanded || typeof expanded !== "object" || Array.isArray(expanded)) {
		throw identityError("grant_invalid", "Stored record relations are invalid");
	}
	// Built as entries, as before, so a relation named "__proto__" stays an own property.
	const relations: Array<[string, unknown]> = [];
	for (const [name, relation] of Object.entries(expanded as Record<string, unknown>)) {
		// A relation name is protocol-owned (it comes from the manifest), so one that holds the stored id is not a
		// relation of this record: it is dropped, as a link name is.
		if (holdsStoredId(name, internalId)) continue;
		if (relation === null) {
			relations.push([name, null]);
		} else if (
			typeof relation === "object" &&
			Array.isArray((relation as Record<string, unknown>).data)
		) {
			const list = relation as Record<string, unknown>;
			// The relationship list wrapper is protocol-owned: it is rebuilt from the protocol's own fields, so nothing
			// else a producer put on it (links, meta, a cursor) can carry a stored id.
			relations.push([
				name,
				{
					data: (list.data as unknown[]).map((child) => projectPairwiseDetailRecord(child, readMap, internalId)),
					has_more: list.has_more === true,
					object: "list",
				},
			]);
		} else {
			// A single child record. projectPairwiseDetailRecord refuses a value that is not a record.
			relations.push([name, projectPairwiseDetailRecord(relation, readMap, internalId)]);
		}
	}
	return Object.fromEntries(relations);
}

const LINK_PLACEHOLDER_ORIGIN = "http://link.invalid";

/**
 * `url`'s path and query as a reference that stays on `origin`, or null. The reference must start with exactly one
 * "/" (a path that normalization turned into "//host/..." or "/\\host" would read as authority-relative once it is
 * emitted bare) and must resolve to `origin` when read against it.
 */
export function localReference(url: URL, origin: string): string | null {
	const reference = `${url.pathname}${url.search}`;
	if (!/^\/(?![/\\])/u.test(reference)) return null;
	try {
		return new URL(reference, origin).origin === origin ? reference : null;
	} catch {
		return null;
	}
}

/**
 * A protocol link set rebuilt from the public handle. A link is kept only if it parses, and it is rebuilt from its
 * path and query (its fragment is dropped): the stored selectors are replaced by the handle, and the link is dropped if the stored id still
 * appears anywhere else in it (a path segment, another query key or value), or in its name.
 */
function publicProtocolLinks(links: unknown, handle: string, internalId: string): Record<string, string> | undefined {
	if (!links || typeof links !== "object" || Array.isArray(links)) return undefined;
	const rebuilt: Record<string, string> = {};
	for (const [name, link] of Object.entries(links as Record<string, unknown>)) {
		// A link's name is as much a part of the answer as its value, so a name that holds the stored id drops the link.
		if (typeof link !== "string" || holdsStoredId(name, internalId)) continue;
		try {
			// The resource server writes protocol links as a path and query. Anything else (another scheme or host,
			// credentials, `//host`, or `/\host`, which a URL parser reads as a host) would send the app's handle
			// to another place, so it is dropped. The parse below confirms the link stayed on the placeholder origin.
			if (!link.startsWith("/")) continue;
			const url = new URL(link, LINK_PLACEHOLDER_ORIGIN);
			if (url.origin !== LINK_PLACEHOLDER_ORIGIN || url.username || url.password) continue;
			for (const key of INTERNAL_SELECTOR_KEYS) url.searchParams.delete(key);
			url.searchParams.delete("instance_id");
			// A fragment is never sent to a server and means nothing in a protocol link, so it is dropped: it cannot
			// carry the stored id, raw or percent-encoded, into the answer.
			url.hash = "";
			const safe = !holdsStoredId(decodeURIComponent(url.pathname), internalId)
				&& [...url.searchParams].every(([key, value]) => !holdsStoredId(key, internalId) && !holdsStoredId(value, internalId));
			if (!safe) continue;
			url.searchParams.set("instance_id", handle);
			const reference = localReference(url, LINK_PLACEHOLDER_ORIGIN);
			if (reference) rebuilt[name] = reference;
		} catch {
			// a link that cannot be parsed cannot be proved free of a stored id: it is dropped
		}
	}
	return rebuilt;
}

/**
 * The members of a record's `meta` the protocol defines: the read warnings, the money annotation of granted fields,
 * and the count and window of a read. Anything else a producer put there is not the protocol's to vouch for, so it
 * is not carried to the app.
 */
const PROTOCOL_META_MEMBERS: ReadonlySet<string> = new Set(["count", "field_money", "warnings", "window"]);

/** A record's protocol-owned metadata: only the defined members, with the stored selector keys and any value or key that carries the stored id (in any decoded form) removed. */
function publicProtocolMeta(value: unknown, internalId: string): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.filter(([key]) => PROTOCOL_META_MEMBERS.has(key))
			.map(([key, item]) => [key, publicProtocolMetaValue(item, internalId)])
			.filter(([, item]) => item !== undefined),
	);
}

function publicProtocolMetaValue(value: unknown, internalId: string): unknown {
	if (typeof value === "string") return holdsStoredId(value, internalId) ? undefined : value;
	if (Array.isArray(value)) return value.map((item) => publicProtocolMetaValue(item, internalId)).filter((item) => item !== undefined);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.filter(([key]) => !(INTERNAL_SELECTOR_KEYS as readonly string[]).includes(key) && !holdsStoredId(key, internalId))
				.map(([key, item]) => [key, publicProtocolMetaValue(item, internalId)])
				.filter(([, item]) => item !== undefined),
		);
	}
	return value;
}

const MAX_DECODE_ROUNDS = 5;

/**
 * Whether `text`, or any percent-decoded form of it, contains the stored id. Percent escapes are decoded one level
 * at a time (a double-encoded value is still one stored id), with either hex case. Text that is still changing after
 * the last round cannot be shown to be free of it and counts as holding it. Used only on protocol-owned values; the
 * application's own data is never passed through it.
 */
function holdsStoredId(text: string, internalId: string): boolean {
	let form = text;
	for (let round = 0; round <= MAX_DECODE_ROUNDS; round++) {
		if (form.includes(internalId)) return true;
		const next = form.replace(/%([0-9a-f]{2})/giu, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
		if (next === form) return false;
		form = next;
	}
	return true;
}

export function clientGrantForPairwiseDetail(
	grant: Record<string, unknown>,
	streamName: string,
	internalId: string,
): Record<string, unknown> {
	const streams = grant.streams;
	if (!Array.isArray(streams))
		throw identityError(
			"grant_invalid",
			"Authenticated grant streams are invalid",
		);
	return {
		...grant,
		streams: streams.map((stream) => {
			if (
				!stream ||
				typeof stream !== "object" ||
				(stream as Record<string, unknown>).name !== streamName
			)
				return stream;
			return {
				...(stream as Record<string, unknown>),
				instance_ids: [internalId],
			};
		}),
	};
}
