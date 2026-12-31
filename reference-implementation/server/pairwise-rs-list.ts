// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { blobFetchUrl } from "./blob-fetch-url.ts";
import { APP_READ_BUSY_CODE, APP_READ_BUSY_MESSAGE, appReadBusyError } from "./app-read-scope.ts";
import {
	type PairwiseReadMap,
	type PairwiseReadToken,
	pairwiseClientReadMap,
	parsePairwiseReadSelectorSyntax,
	projectPairwiseDetailRecord,
} from "./pairwise-rs-identity.ts";

/**
 * What an app sees on every read that returns more than one record or stream: the app's own handle for an
 * instance, never the stored id. The record-detail and field-window routes do the same (pairwise-rs-identity.ts);
 * this module is the list family's half: list rows (and change feeds), the stream list, search, links, warnings,
 * selectors and errors.
 *
 * Owner reads are a separate map and are not touched here: the caller applies this only to client tokens.
 */

type IdentityError = Error & { code: string; param?: string };

function identityError(code: string, message: string, param?: string): IdentityError {
	return Object.assign(new Error(message), { code, ...(param ? { param } : {}) });
}

/** Every stored instance id the client's grant names, across streams: the exact set that must never reach it. */
export function storedIdsOf(token: PairwiseReadToken): string[] {
	const ids = new Set<string>();
	for (const stream of token.grant?.streams ?? []) {
		for (const id of stream.instance_ids ?? []) if (typeof id === "string" && id) ids.add(id);
	}
	return [...ids];
}

/** The selector keys an app may send, as stored members it never receives back. */
const STORED_MEMBER_KEYS = ["connection_id", "connector_instance_id"] as const;

const MAX_DECODE_ROUNDS = 5;

/** Whether `text`, or any percent-decoded form of it, holds one of the stored ids. Undecidable text counts as holding. */
export function holdsAnyStoredId(text: string, storedIds: readonly string[]): boolean {
	return holdsStoredId(text, storedIds, false);
}

/**
 * The real stored-id shapes: `cin_` plus 24 lowercase hex characters, and the unattributed form
 * `cin_unattributed_` plus 24 hex characters. Matched anywhere, with no word boundary, so an id embedded
 * after a word character or underscore still counts, while an ordinary word that merely contains `cin_`
 * (`marcin_kowalski`, `lucin_a`) does not.
 */
const STORED_ID_SHAPE = /cin_(?:unattributed_)?[0-9a-f]{24}/i;

/**
 * Whether `text`, or any percent-decoded form of it, holds one of the stored ids or a real stored-id
 * shape, embedded after any character, plain or percent-encoded. Undecidable text (still decoding after
 * the round cap) counts as holding, so callers fail closed. `allowedHandles` are the retry handles the
 * server minted for this client: an exact occurrence is exempt from the shape test (a minted handle whose
 * digest contains `cin_` is the app's own), but never from the exact stored-id test.
 */
export function holdsAnyStoredIdOrShape(
	text: string,
	storedIds: readonly string[],
	allowedHandles: readonly string[] = [],
): boolean {
	return holdsStoredId(text, storedIds, true, allowedHandles);
}

function holdsStoredId(
	text: string,
	storedIds: readonly string[],
	anyShape: boolean,
	allowedHandles: readonly string[] = [],
): boolean {
	let form = text;
	for (let round = 0; round <= MAX_DECODE_ROUNDS; round++) {
		const lower = form.toLowerCase();
		if (storedIds.some((id) => id && lower.includes(id.toLowerCase()))) return true;
		// No allowed-handle exemption: a handle embedding a stored-id shape (e.g. inst_v1_cin_<24 hex>)
		// is refused wherever it appears; a minted digest containing that shape is vanishingly unlikely.
		void allowedHandles;
		if (anyShape && STORED_ID_SHAPE.test(form)) return true;
		const next = form.replace(/%([0-9a-f]{2})/giu, (_escape, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
		if (next === form) return false;
		form = next;
	}
	return true;
}

/**
 * Whether a handle may be named to this client: never a stored id (exact, plain or encoded), and a
 * stored-id shape only inside a minted `inst_v1_` handle, which is exempt by exact match. A crafted
 * handle embedding a foreign stored id (`xcin_<24 hex>`) is not minted-shaped and is refused.
 */
export function isSafeClientHandle(handle: string, storedIds: readonly string[]): boolean {
	if (!handle || storedIds.includes(handle) || holdsAnyStoredId(handle, storedIds)) return false;
	return !holdsAnyStoredIdOrShape(handle, storedIds);
}

const FIXED_ERROR_MESSAGE = "The request could not be completed";

/** A typed error member (`code`, `type`, `param`, `retry_with`, `request_id`) the app may see, or undefined. */
function safeErrorToken(
	value: unknown,
	shape: RegExp,
	storedIds: readonly string[],
	allowedHandles: readonly string[],
): string | undefined {
	return typeof value === "string" && shape.test(value) && !holdsAnyStoredIdOrShape(value, storedIds, allowedHandles)
		? value
		: undefined;
}

/**
 * One `available_connections` entry built from an allowlist: a retry handle by exact match only, plus
 * `connector_key`, `stream` and `display_name` when they are strings holding no stored id. Every other
 * member, and every non-string value, is dropped.
 */
export type ClientHandles = readonly string[] | ReadonlyMap<string, string>;

function normalizeHandles(handles: ClientHandles): { allowed: readonly string[]; byStoredId?: ReadonlyMap<string, string> } {
	if (Array.isArray(handles)) return { allowed: handles };
	const byStoredId = handles as ReadonlyMap<string, string>;
	return { allowed: [...byStoredId.values()], byStoredId };
}

function projectAvailableConnectionEntry(
	entry: unknown,
	storedIds: readonly string[],
	allowedHandles: readonly string[],
	byStoredId?: ReadonlyMap<string, string>,
): Record<string, unknown> | undefined {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
	const source = entry as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	let namedId = false;
	for (const key of ["connection_id", "instance_id", "connector_instance_id"] as const) {
		const value = source[key];
		if (typeof value !== "string" || !value) continue;
		namedId = true;
		const handle = allowedHandles.includes(value) ? value : byStoredId?.get(value);
		if (handle && allowedHandles.includes(handle) && isSafeClientHandle(handle, storedIds)) {
			out[key === "instance_id" ? "instance_id" : "connection_id"] = handle;
		}
	}
	// An entry naming an id this caller has no handle for is outside its grant: drop it entirely,
	// descriptive fields and count included. An entry naming no id was already projected for this
	// caller (grant-scoped ambiguous-schema source) and keeps its descriptive fields.
	if (namedId && !("connection_id" in out) && !("instance_id" in out)) return undefined;
	for (const key of ["connector_key", "stream", "display_name"] as const) {
		const value = source[key];
		if (typeof value === "string" && !holdsAnyStoredIdOrShape(value, storedIds, allowedHandles)) out[key] = value;
	}
	return out;
}

/**
 * A client-visible error built only from fields the app may see: fixed-shape typed members, a message
 * holding no stored id (fixed text otherwise), and allowlisted `available_connections` entries naming
 * only this client's exact retry handles. Nothing else is copied through.
 */
function buildClientError(
	source: Record<string, unknown>,
	storedIds: readonly string[],
	handles: ClientHandles,
): Record<string, unknown> {
	const { allowed: allowedHandles, byStoredId } = normalizeHandles(handles);
	const busy = source.code === APP_READ_BUSY_CODE;
	const message =
		typeof source.message === "string" && !holdsAnyStoredIdOrShape(source.message, storedIds, allowedHandles)
			? source.message
			: FIXED_ERROR_MESSAGE;
	const out: Record<string, unknown> = {
		// Dotted codes (e.g. source.authorization_details_invalid) are real codes with their own status.
		code: busy ? APP_READ_BUSY_CODE : safeErrorToken(source.code, /^[A-Za-z0-9][A-Za-z0-9_]{0,63}(?:\.[A-Za-z0-9][A-Za-z0-9_]{0,63}){0,3}$/, storedIds, allowedHandles) ?? "api_error",
		message: busy ? APP_READ_BUSY_MESSAGE : message,
	};
	const type = safeErrorToken(source.type, /^[A-Za-z][A-Za-z0-9_]{0,63}$/, storedIds, allowedHandles);
	if (type) out.type = type;
	// Query parameter names: plain (`limit`, `content-type`) or bracketed (`streams[]`, `filter[amount][gte]`).
	const param = safeErrorToken(source.param, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:\[[A-Za-z0-9_.-]{0,64}\]){0,3}$/, storedIds, allowedHandles);
	if (param) out.param = param;
	const requestId = safeErrorToken(source.request_id, /^[A-Za-z0-9_-]{1,128}$/, storedIds, allowedHandles);
	if (requestId) out.request_id = requestId;
	const retryWith = safeErrorToken(source.retry_with, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, storedIds, allowedHandles);
	if (retryWith) out.retry_with = retryWith;
	// Typed members pdppError/PdppErrorBody emit, each shape- and stored-id-checked.
	const connectorId = safeErrorToken(source.connector_id ?? source.connectorId, /^[^\s]{1,512}$/, storedIds, allowedHandles);
	if (connectorId) out.connector_id = connectorId;
	for (const key of ["active_run_id", "trace_id"] as const) {
		const value = safeErrorToken(source[key], /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, storedIds, allowedHandles);
		if (value) out[key] = value;
	}
	// Recovery admission members arrive snake_case in a body and camelCase on a controller Error.
	const recoveryReason = safeErrorToken(source.recovery_admission_reason ?? source.recoveryAdmissionReason, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, storedIds, allowedHandles);
	if (recoveryReason) out.recovery_admission_reason = recoveryReason;
	const nextEligibleAt = safeErrorToken(source.next_eligible_at ?? source.nextEligibleAt, /^[0-9][0-9TZ:.+-]{0,63}$/, storedIds, allowedHandles);
	if (nextEligibleAt) out.next_eligible_at = nextEligibleAt;
	if (typeof source.next_step === "string" && source.next_step.length <= 512 && !holdsAnyStoredIdOrShape(source.next_step, storedIds, allowedHandles)) {
		out.next_step = source.next_step;
	}
	if (typeof source.resource_metadata === "string" && source.resource_metadata.length <= 2048 && !holdsAnyStoredIdOrShape(source.resource_metadata, storedIds, allowedHandles)) {
		try {
			const url = new URL(source.resource_metadata);
			if (url.protocol === "https:" || url.protocol === "http:") out.resource_metadata = source.resource_metadata;
		} catch { /* not a URL: dropped */ }
	}
	const gapCount = source.pending_pressure_gap_count ?? source.pendingPressureGapCount;
	if (typeof gapCount === "number" && Number.isFinite(gapCount) && gapCount >= 0) {
		out.pending_pressure_gap_count = gapCount;
	}
	if (Array.isArray(source.available_connections)) {
		out.available_connections = source.available_connections
			.map((entry) => projectAvailableConnectionEntry(entry, storedIds, allowedHandles, byStoredId))
			.filter((entry) => entry !== undefined);
	}
	return out;
}

/**
 * What the server itself wrote into a reply: every member except a person's own content (the `data` of a record,
 * a search hit's snippet and excerpt text). A person's data can hold any string, a stored-id-shaped one included,
 * and must never make a reply be refused.
 */
function serverWrittenText(body: unknown): string {
	return (
		JSON.stringify(body, (key, value: unknown) => {
			if (key === "snippet") return undefined;
			if (value && typeof value === "object" && !Array.isArray(value)) {
				const member = value as Record<string, unknown>;
				if (member.object === "record" && member.data && typeof member.data === "object" && !Array.isArray(member.data)) {
					// The record's content is the person's own; the file link on its blob_ref is written by the server.
					return { ...member, data: serverWrittenBlobLink(member.data) };
				}
				if (member.object === "evidence_excerpt") return { ...member, preview_text: undefined };
			}
			return value;
		}) ?? ""
	);
}

/** The `blob_ref.fetch_url` the server wrote into a record's data, alone, so the reply scan can see it. */
function serverWrittenBlobLink(data: unknown): unknown {
	const ref = (data as Record<string, unknown>).blob_ref;
	if (!ref || typeof ref !== "object" || Array.isArray(ref)) return undefined;
	const link = (ref as Record<string, unknown>).fetch_url;
	return typeof link === "string" ? { blob_ref: { fetch_url: link } } : undefined;
}

/**
 * Last line of defence, applied to every converted reply: what the server wrote into it (every key, id, link,
 * warning and cursor-looking string, but not a person's own record content) must not hold a stored id. Fails
 * closed with `grant_invalid`.
 */
export function assertNoStoredIds(body: unknown, storedIds: readonly string[]): void {
	if (holdsAnyStoredId(serverWrittenText(body), storedIds)) {
		throw identityError("grant_invalid", "Authenticated instance bindings are invalid");
	}
}

const UNBOUND_MAPS = new WeakSet<PairwiseReadMap>();

/** A token that carries no instance bindings at all (its source declares none, so no handle can exist for it). */
export function isUnboundMap(map: PairwiseReadMap): boolean {
	return UNBOUND_MAPS.has(map);
}

/**
 * The read map of a client token for one stream. Bindings that do not cover the grant throw `grant_invalid`: nothing
 * is read. A token with no bindings at all (the source declares none, so no handle exists) gets an empty, unbound
 * map: its replies name no instance, and carry no stored id either.
 */
export function clientListReadMap(token: PairwiseReadToken, streamName: string): PairwiseReadMap {
	const sourceId = token.grant?.source?.id;
	const bindings = token.pdpp_instance_bindings;
	if ((bindings === undefined || (Array.isArray(bindings) && bindings.length === 0)) && storedIdsOf(token).length === 0) {
		const unbound: PairwiseReadMap = {
			bindings: [],
			byHandle: new Map(),
			byInternalId: new Map(),
			sourceId: typeof sourceId === "string" ? sourceId : "",
			stream: streamName,
		};
		UNBOUND_MAPS.add(unbound);
		return unbound;
	}
	return pairwiseClientReadMap(token, typeof sourceId === "string" ? sourceId : "", streamName);
}

/**
 * Rewrite the instance selectors of a list-family request to the one the storage layer reads, the stored id.
 * `instance_id` (a handle) and `connection_id` (a handle, or the stored id a saved link names) are accepted and
 * must agree; a value outside the caller's scope is answered exactly as one that never existed. The stored
 * `connector_instance_id` alias keeps working as before. A value outside the caller's scope is the grant's
 * existing 403 `grant_instance_not_allowed`, worded without the value. `acceptStoredIds: false` takes handles only.
 */
export function translateClientSelector(
	query: Readonly<Record<string, unknown>>,
	readMap: PairwiseReadMap,
	sentQuery: Readonly<Record<string, unknown>> = query,
	{ acceptStoredIds = true }: { acceptStoredIds?: boolean } = {},
): Record<string, unknown> {
	if (isUnboundMap(readMap)) return { ...query };
	const notInGrant = (param: string) =>
		identityError("grant_instance_not_allowed", "The requested instance is not in the grant for this stream", param);
	// The deprecated stored-id alias keeps working as it did; it is checked against the caller's own scope. A route
	// that never had a stored-id link to honour (`acceptStoredIds: false`) answers it like an unknown instance.
	if (Object.hasOwn(query, "connector_instance_id")) {
		if (!acceptStoredIds) throw notInGrant("connector_instance_id");
		const alias = query.connector_instance_id;
		const other = query.connection_id ?? query.instance_id;
		if (typeof alias !== "string" || (other !== undefined && other !== alias)) {
			throw identityError("invalid_request", "Instance selector must be supplied once as a non-empty string", "connector_instance_id");
		}
		if (!readMap.byInternalId.has(alias)) throw notInGrant("connector_instance_id");
		return { ...query };
	}
	const given = parsePairwiseReadSelectorSyntax(query);
	const rest: Record<string, unknown> = { ...query };
	delete rest.instance_id;
	delete rest.connection_id;
	if (given === null) return rest;
	const internalId = readMap.byHandle.get(given) ?? (acceptStoredIds && readMap.byInternalId.has(given) ? given : undefined);
	if (!internalId) throw notInGrant(Object.hasOwn(sentQuery, "connection_id") ? "connection_id" : "instance_id");
	return { ...rest, connection_id: internalId };
}

/**
 * What a client token may see across every stream of its grant: a read map per stream, and one map of handles by
 * stored id (an instance has one handle for every stream), used for links and warnings that name no stream.
 */
export interface ClientReadScope {
	readonly all: PairwiseReadMap;
	readonly mapFor: (stream: string) => PairwiseReadMap | undefined;
	readonly storedIds: readonly string[];
}

export function clientReadScope(token: PairwiseReadToken): ClientReadScope {
	const names = (token.grant?.streams ?? []).map((stream) => String(stream.name));
	const maps = new Map<string, PairwiseReadMap>(names.map((name) => [name, clientListReadMap(token, name)]));
	const byHandle = new Map<string, string>();
	const byInternalId = new Map<string, string>();
	for (const map of maps.values()) {
		for (const [handle, id] of map.byHandle) byHandle.set(handle, id);
		for (const [id, handle] of map.byInternalId) byInternalId.set(id, handle);
	}
	const first = [...maps.values()][0];
	const unbound = maps.size > 0 && [...maps.values()].every(isUnboundMap);
	const all: PairwiseReadMap = {
		bindings: first?.bindings ?? [],
		byHandle,
		byInternalId,
		sourceId: first?.sourceId ?? "",
		stream: "*",
	};
	if (unbound) UNBOUND_MAPS.add(all);
	return { all, mapFor: (stream) => maps.get(stream), storedIds: storedIdsOf(token) };
}

/**
 * The `freshness` array of a client reply: each entry names its instance by the app's handle, and carries no
 * failure time (Core: a client-token response MUST NOT carry one). A token with no handles gets no array.
 */
function projectClientFreshness(freshness: unknown, map: PairwiseReadMap | undefined, unbound: boolean): unknown[] | undefined {
	if (unbound || !Array.isArray(freshness)) return undefined;
	return freshness.map((entry) => {
		const source = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
		const handle = typeof source.instance_id === "string" ? map?.byInternalId.get(source.instance_id) : undefined;
		if (!handle) throw identityError("grant_invalid", "Freshness names an instance outside the authenticated instance set");
		return { instance_id: handle, last_success_at: source.last_success_at ?? null };
	});
}

/**
 * A stream-summary row (`GET /v1/streams`): the stored members become the app's handle. `last_updated` is left out: it
 * moves when any field of any record changes, also one outside the grant (Core "Incremental sync").
 */
export function projectClientStreamSummary(row: unknown, scope: ClientReadScope): unknown {
	if (!row || typeof row !== "object" || Array.isArray(row)) {
		throw identityError("grant_invalid", "Stored stream summary is invalid");
	}
	const summary = row as Record<string, unknown>;
	const stored = [summary.connection_id, summary.connector_instance_id].filter((value) => value !== undefined && value !== null);
	if (stored.some((value) => typeof value !== "string" || value !== stored[0])) {
		throw identityError("grant_invalid", "Stored stream summary has inconsistent instance identity");
	}
	const handle = typeof stored[0] === "string" ? scope.mapFor(String(summary.name))?.byInternalId.get(stored[0]) : undefined;
	if (stored.length > 0 && !handle && !isUnboundMap(scope.all)) {
		throw identityError("grant_invalid", "Stored stream summary is outside the authenticated instance set");
	}
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(summary)) {
		if (key === "connection_id" || key === "connector_instance_id" || key === "freshness" || key === "last_updated") continue;
		out[key] = value;
	}
	const freshness = projectClientFreshness(summary.freshness, scope.mapFor(String(summary.name)), isUnboundMap(scope.all));
	if (freshness) out.freshness = freshness;
	if (handle) out.instance_id = handle;
	return out;
}

/** An envelope that holds no records (stream list, stream metadata, aggregation): links and meta projected, then scanned. */
export function projectClientPlainEnvelope(
	body: Record<string, unknown>,
	scope: ClientReadScope,
	rows?: (row: unknown) => unknown,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...body };
	if (rows && Array.isArray(body.data)) out.data = body.data.map(rows);
	if ("links" in body) {
		const links = projectClientLinks(body.links, scope.all, scope.storedIds);
		if (links) out.links = links;
		else delete out.links;
	}
	if (body.meta !== undefined) out.meta = projectClientMeta(body.meta, scope.all, scope.storedIds);
	assertNoStoredIds(out, scope.storedIds);
	return out;
}

/** One list row (a record, or a change-feed entry) as the app sees it. */
const IDENTITY_MEMBERS = ["connection_id", "connector_instance_id", "instance_id"] as const;

function withoutIdentity(row: unknown): unknown {
	if (!row || typeof row !== "object" || Array.isArray(row)) return row;
	return Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([key]) => !(IDENTITY_MEMBERS as readonly string[]).includes(key)));
}

/**
 * A token with no handle has no instance to name: the file link on a record's `blob_ref` (and on the records of
 * its expanded relations) goes back to the bare form, so no stored id reaches it.
 */
function withBareBlobLinks(row: unknown): unknown {
	if (!row || typeof row !== "object" || Array.isArray(row)) return row;
	const record = { ...(row as Record<string, unknown>) };
	const data = record.data;
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const ref = (data as Record<string, unknown>).blob_ref;
		if (ref && typeof ref === "object" && !Array.isArray(ref)) {
			const blobRef = ref as Record<string, unknown>;
			if (typeof blobRef.blob_id === "string" && typeof blobRef.fetch_url === "string") {
				record.data = { ...(data as Record<string, unknown>), blob_ref: { ...blobRef, fetch_url: blobFetchUrl(blobRef.blob_id, null) } };
			}
		}
	}
	const expanded = record.expanded;
	if (expanded && typeof expanded === "object" && !Array.isArray(expanded)) {
		record.expanded = Object.fromEntries(
			Object.entries(expanded as Record<string, unknown>).map(([name, relation]) => [name, withBareBlobLinksInRelation(relation)]),
		);
	}
	return record;
}

// A child record names no instance either: its identity members go, then its links are made bare.
const asUnboundRow = (row: unknown): unknown => withBareBlobLinks(withoutIdentity(row));

function withBareBlobLinksInRelation(relation: unknown): unknown {
	if (Array.isArray(relation)) return relation.map(asUnboundRow);
	if (!relation || typeof relation !== "object") return relation;
	const holder = relation as Record<string, unknown>;
	return Array.isArray(holder.data) ? { ...holder, data: holder.data.map(asUnboundRow) } : asUnboundRow(relation);
}

export function projectClientRow(row: unknown, readMap: PairwiseReadMap): unknown {
	if (isUnboundMap(readMap)) return withBareBlobLinks(withoutIdentity(row));
	if (row && typeof row === "object" && !Array.isArray(row)) {
		const record = row as Record<string, unknown>;
		const hasStoredMember = "connection_id" in record || "connector_instance_id" in record;
		// A client tombstone keeps only the protocol's members (Core Section 4), so its instance_id is the stored id
		// and nothing else names the instance: read it as the stored selector. A removed record with no identity at
		// all has nothing to rewrite; the reply scan still proves it holds no stored id.
		if (!hasStoredMember) {
			if (typeof record.instance_id !== "string") return row;
			return projectPairwiseDetailRecord({ ...record, connection_id: record.instance_id }, readMap);
		}
	}
	return projectPairwiseDetailRecord(row, readMap);
}

const LINK_ORIGIN = "http://link.invalid";

/**
 * A list's `links` set: the stored selectors in a link's query are replaced by the handle, and a link that still
 * holds a stored id anywhere is dropped. A link not on this server's path space is dropped.
 */
export function projectClientLinks(
	links: unknown,
	readMap: PairwiseReadMap,
	storedIds: readonly string[],
): Record<string, unknown> | undefined {
	if (!links || typeof links !== "object" || Array.isArray(links)) return undefined;
	const rebuilt: Record<string, unknown> = {};
	for (const [name, link] of Object.entries(links as Record<string, unknown>)) {
		if (link === null) {
			rebuilt[name] = null;
			continue;
		}
		if (typeof link !== "string" || holdsAnyStoredId(name, storedIds) || !link.startsWith("/")) continue;
		try {
			const url = new URL(link, LINK_ORIGIN);
			if (url.origin !== LINK_ORIGIN || url.username || url.password) continue;
			const unbound = isUnboundMap(readMap);
			// A selector is the caller's own stored id (turned into its handle) or one of its handles. A value that is
			// neither names an instance outside the caller's set: the link is dropped, never passed through.
			const selected = [...STORED_MEMBER_KEYS, "instance_id"]
				.flatMap((key) => url.searchParams.getAll(key))
				.map((value) => readMap.byInternalId.get(value) ?? (readMap.byHandle.has(value) ? value : null));
			if (!unbound && selected.includes(null)) continue;
			for (const key of [...STORED_MEMBER_KEYS, "instance_id"]) url.searchParams.delete(key);
			if (selected[0] != null && !unbound) url.searchParams.set("instance_id", selected[0]);
			url.hash = "";
			if (holdsAnyStoredId(decodeURIComponent(url.pathname), storedIds)) continue;
			if ([...url.searchParams].some(([key, value]) => holdsAnyStoredId(key, storedIds) || holdsAnyStoredId(value, storedIds))) continue;
			rebuilt[name] = `${url.pathname}${url.search}`;
		} catch {
			// a link that cannot be parsed cannot be proved free of a stored id: it is dropped
		}
	}
	return rebuilt;
}

/** A warning's `detail` names a connection by stored id; the app is given its handle instead. */
function projectWarning(warning: unknown, readMap: PairwiseReadMap, storedIds: readonly string[]): unknown {
	if (!warning || typeof warning !== "object" || Array.isArray(warning)) return undefined;
	const copy = structuredClone(warning) as Record<string, unknown>;
	const detail = copy.detail;
	if (detail && typeof detail === "object" && !Array.isArray(detail)) {
		const d = detail as Record<string, unknown>;
		const stored = typeof d.connection_id === "string" ? d.connection_id : undefined;
		for (const key of STORED_MEMBER_KEYS) delete d[key];
		if (stored && readMap.byInternalId.has(stored)) d.instance_id = readMap.byInternalId.get(stored);
		if (stored && isUnboundMap(readMap) && typeof copy.message === "string") copy.message = copy.message.split(stored).join("the instance");
		if (typeof copy.message === "string" && stored && copy.message.includes(stored)) {
			copy.message = copy.message.split(stored).join(readMap.byInternalId.get(stored) ?? "the instance");
		}
	}
	return holdsAnyStoredId(JSON.stringify(copy), storedIds) ? undefined : copy;
}

export function projectClientMeta(meta: unknown, readMap: PairwiseReadMap, storedIds: readonly string[]): unknown {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return meta;
	const copy = { ...(meta as Record<string, unknown>) };
	if (Array.isArray(copy.warnings)) {
		copy.warnings = copy.warnings.map((w) => projectWarning(w, readMap, storedIds)).filter((w) => w !== undefined);
	}
	return copy;
}

/** A list envelope (records, changes): rows, links and meta projected; anything else is kept and then scanned. */
export function projectClientListEnvelope(
	body: Record<string, unknown>,
	readMap: PairwiseReadMap,
	storedIds: readonly string[],
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...body };
	if (Array.isArray(body.data)) out.data = body.data.map((row) => projectClientRow(row, readMap));
	if ("links" in body) {
		const links = projectClientLinks(body.links, readMap, storedIds);
		if (links) out.links = links;
		else delete out.links;
	}
	if (body.meta !== undefined) out.meta = projectClientMeta(body.meta, readMap, storedIds);
	assertNoStoredIds(out, storedIds);
	return out;
}

const CODE_TEXT: Readonly<Record<string, string>> = {
	grant_invalid: "Authenticated instance bindings are invalid",
	not_found: "Instance is not available under this authorization",
};

/**
 * An error that may name a stored id is replaced by one that cannot. A caller's own handle or ordinary text passes;
 * a connection that does not exist, or is outside the scope, is one answer for both.
 */
export function safeClientListError(
	error: unknown,
	storedIds: readonly string[],
	allowedHandles: ClientHandles = [],
): unknown {
	const source = error as Record<string, unknown> | null;
	const code = typeof source?.code === "string" ? source.code : "";
	if (code === APP_READ_BUSY_CODE) return appReadBusyError();
	const message = typeof source?.message === "string" ? source.message : "";
	if (
		(code === "connection_not_found" || code === "connector_instance_not_found") &&
		holdsAnyStoredIdOrShape(message, storedIds, normalizeHandles(allowedHandles).allowed)
	) {
		// Same code and kind as ever; only the text that named a stored id is replaced.
		return Object.assign(new Error("No active connection is available under this grant."), { code });
	}
	// Always the rebuilt error: handleError serializes members beyond the checked fields
	// (connectorId, active_run_id, recovery admission, trace_id), so the original is never returned.
	const built = buildClientError(
		{
			code: source?.code,
			message: source?.message,
			type: source?.type,
			param: source?.param,
			request_id: source?.request_id,
			retry_with: source?.retry_with,
			available_connections: source?.available_connections,
			connector_id: source?.connector_id,
			connectorId: source?.connectorId,
			active_run_id: source?.active_run_id,
			recovery_admission_reason: source?.recovery_admission_reason ?? source?.recoveryAdmissionReason,
			next_eligible_at: source?.next_eligible_at ?? source?.nextEligibleAt,
			pending_pressure_gap_count: source?.pending_pressure_gap_count ?? source?.pendingPressureGapCount,
			resource_metadata: source?.resource_metadata,
			next_step: source?.next_step,
			trace_id: source?.trace_id,
		},
		storedIds,
		allowedHandles,
	);
	const status = typeof source?.status === "number" ? { status: source.status } : {};
	const statusCode = typeof source?.statusCode === "number" ? { statusCode: source.statusCode } : {};
	const retryAfter = typeof source?.retry_after_seconds === "number" ? { retry_after_seconds: source.retry_after_seconds } : {};
	// The code's fixed text replaces a message only when that message named a stored id; ordinary text
	// (e.g. "Unknown source: <provider>") stays as the route wrote it.
	const fixedText = built.message !== message ? CODE_TEXT[code] : undefined;
	return Object.assign(new Error(fixedText ?? (built.message as string)), {
		...built,
		...(typeof built.connector_id === "string" ? { connectorId: built.connector_id } : {}),
		// The wire projector (recoveryAdmissionExtrasForWire) reads these camelCase off the Error.
		...(typeof built.recovery_admission_reason === "string" ? { recoveryAdmissionReason: built.recovery_admission_reason } : {}),
		...(typeof built.next_eligible_at === "string" ? { nextEligibleAt: built.next_eligible_at } : {}),
		...(typeof built.pending_pressure_gap_count === "number" ? { pendingPressureGapCount: built.pending_pressure_gap_count } : {}),
		code: fixedText ? code : built.code,
		message: fixedText ?? built.message,
		...status,
		...statusCode,
		...retryAfter,
	});
}

// Core 8, "Get stream metadata": an app's answer is a closed projection of its grant. What the source can do today
// (query, views, relationships, capabilities, cursor, key) is owner metadata, so a member not named here never leaves.
const CLIENT_STREAM_METADATA_MEMBERS = Object.keys({
	object: true,
	name: true,
	schema: true,
	availability: true,
	instance_ids: true,
	resources: true,
	time_constraint: true,
	links: true,
	meta: true,
	warnings: true,
});

/** Stream metadata: the granted facts only; `instance_ids` (stored) become the app's handles. */
export function projectClientStreamMetadata(body: Record<string, unknown>, scope: ClientReadScope): Record<string, unknown> {
	const streamMap = typeof body.name === "string" ? scope.mapFor(body.name) : undefined;
	const out: Record<string, unknown> = {};
	for (const member of CLIENT_STREAM_METADATA_MEMBERS) {
		if (body[member] !== undefined) out[member] = body[member];
	}
	// For an app, the metadata builder puts the grant's frozen sort field in `cursor_field`.
	if (typeof body.cursor_field === "string") out.sort_field = body.cursor_field;
	const freshness = projectClientFreshness(body.freshness, streamMap ?? scope.all, isUnboundMap(scope.all));
	if (freshness) out.freshness = freshness;
	if (Array.isArray(body.instance_ids) && isUnboundMap(scope.all)) {
		delete out.instance_ids;
	} else if (Array.isArray(body.instance_ids)) {
		out.instance_ids = body.instance_ids.map((id) => {
			const handle = typeof id === "string" ? (streamMap ?? scope.all).byInternalId.get(id) : undefined;
			if (!handle) throw identityError("grant_invalid", "Stream metadata names an instance outside the grant");
			return handle;
		});
	}
	return projectClientPlainEnvelope(out, scope);
}

/**
 * Inside a hit, below its top level (evidence excerpts and their read recipes): a stored member becomes the app's
 * handle and a path-only URL string is rewritten like a link. A value that names a stored id any other way is left
 * for the final reply guard to refuse.
 */
function projectNestedHitValue(value: unknown, scope: ClientReadScope): unknown {
	if (Array.isArray(value)) return value.map((item) => projectNestedHitValue(item, scope));
	if (typeof value === "string") {
		if (!value.startsWith("/v1/")) return value;
		return projectClientLinks({ u: value }, scope.all, scope.storedIds)?.u ?? undefined;
	}
	if (!value || typeof value !== "object") return value;
	const source = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	let stored: string | undefined;
	for (const [key, item] of Object.entries(source)) {
		if (key === "connection_id" || key === "connector_instance_id") {
			if (typeof item === "string") stored = item;
			continue;
		}
		const projected = projectNestedHitValue(item, scope);
		if (projected !== undefined) out[key] = projected;
	}
	if (stored !== undefined && !isUnboundMap(scope.all)) {
		const handle = scope.all.byInternalId.get(stored);
		if (!handle) throw identityError("grant_invalid", "Search hit is outside the authenticated instance set");
		out.instance_id = handle;
	}
	return out;
}

/** A search hit: the stored members become the app's handle; a hit link is rewritten like any other link. */
export function projectClientSearchHit(hit: unknown, scope: ClientReadScope): unknown {
	if (!hit || typeof hit !== "object" || Array.isArray(hit)) return hit;
	const record = hit as Record<string, unknown>;
	const stored = [record.connection_id, record.connector_instance_id].filter((value) => typeof value === "string");
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (key === "connection_id" || key === "connector_instance_id") continue;
		out[key] = key === "links" ? projectClientLinks(value, scope.all, scope.storedIds) : projectNestedHitValue(value, scope);
	}
	if (stored.length > 0 && !isUnboundMap(scope.all)) {
		const handle = scope.all.byInternalId.get(stored[0] as string);
		if (!handle || stored.some((value) => value !== stored[0])) {
			throw identityError("grant_invalid", "Search hit is outside the authenticated instance set");
		}
		out.instance_id = handle;
	}
	return out;
}

/**
 * A client-visible error reply, built from an allowlist rather than scrubbed after the fact: only the
 * `error` member survives, and inside it only typed members, an untainted message (fixed text
 * otherwise) and allowlisted `available_connections` entries. A string error becomes fixed-shape
 * typed members; top-level members other than `error` are dropped unscanned because they are never
 * copied. A body with no `error` member is not an error reply and is returned as it was.
 */
export function sanitizeErrorBody(
	body: unknown,
	storedIds: readonly string[],
	allowedHandles: ClientHandles = [],
): unknown {
	if (!body || typeof body !== "object" || Array.isArray(body)) return body;
	const error = (body as Record<string, unknown>).error;
	if (typeof error === "string") {
		return { error: buildClientError({ message: error }, storedIds, allowedHandles) };
	}
	if (!error || typeof error !== "object" || Array.isArray(error)) {
		return { error: buildClientError({}, storedIds, allowedHandles) };
	}
	return { error: buildClientError(error as Record<string, unknown>, storedIds, allowedHandles) };
}

/**
 * `GET /v1/schema`: every `instance_ids` list and every `granted_connections` entry, wherever it sits in the
 * document, names the app's handles. A connection entry keeps its other members (display name, connector key).
 */
export function projectClientSchema(body: Record<string, unknown>, scope: ClientReadScope): Record<string, unknown> {
	const unbound = isUnboundMap(scope.all);
	const handleOf = (id: unknown): string => {
		const handle = typeof id === "string" ? scope.all.byInternalId.get(id) : undefined;
		if (!handle) throw identityError("grant_invalid", "Schema names an instance outside the grant");
		return handle;
	};
	const walk = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(walk);
		if (!value || typeof value !== "object") return value;
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			if (key === "instance_ids" && Array.isArray(item)) {
				if (!unbound) out[key] = item.map(handleOf);
			} else if (key === "granted_connections" && Array.isArray(item)) {
				out[key] = item.map((entry) => {
					if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
					const connection: Record<string, unknown> = {};
					for (const [member, memberValue] of Object.entries(entry as Record<string, unknown>)) {
						if (member === "connector_instance_id") continue;
						if (member === "connection_id") {
							if (!unbound) connection.instance_id = handleOf(memberValue);
						}
						else connection[member] = walk(memberValue);
					}
					return connection;
				});
			} else {
				out[key] = walk(item);
			}
		}
		return out;
	};
	return projectClientPlainEnvelope(walk(body) as Record<string, unknown>, scope);
}
