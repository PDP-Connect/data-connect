// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The generic two-person replay. For every server route (authorization server
 * and resource server) it builds one request from the two-person world's own
 * objects and sends it as person B against person A's things, then reports
 * what the server said. Nothing here knows which route is red: `judge` turns
 * the observation into a result, and the manifest test compares that result
 * with the entry.
 *
 *   person   B signs in (session for the authorization server, owner token for
 *            the resource server, the collector credential for collector
 *            routes) and asks for A's ids. Refused, or only B's own answer, is
 *            the right result.
 *   admin    B is a member, A is the admin. A member must be refused. A's own
 *            answer must hold none of B's content.
 *   public   B and a caller with no credential. Neither answer may hold any
 *            of A's or B's things.
 *
 * Credentials the world cannot present (a token that only a live browser
 * session mints, a protocol code) are not driven; the manifest records them as
 * `cannot_drive` with a reason code from `CANNOT_DRIVE_CODES`.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";

import { issueOwnerToken, createCimdDocument, createHostedMcpGrantPackage, getPendingConsent } from "../../../server/auth.ts";
import { emitSpineEvent } from "../../../lib/spine.ts";
import {
	createRequestManualUploadArtifactStore,
	createRequestRecordRejectionStore,
} from "../../../server/request-store-factories.ts";
import { OWNER_PASSWORD_MIN_LENGTH } from "../../../server/owner-password-verifier.ts";
import { isPostgresStorageBackend } from "../../../server/postgres-storage.ts";
import { personScopeFromCheckedSubject } from "../../../server/person-scope.ts";
import { drainConnectorInstanceIndexWorkForTests } from "../../../server/records.ts";
import { runSearchIndexDirtyReconcileRound, settleSearchIndexSelfHealForTests } from "../../../server/search-index-reconcile.ts";
import { reconcilePersonalRetainedSize, rebuildPersonalRetainedSize } from "../../../server/retained-size-read-model.ts";
import { buildStreamDiscoveryCapabilities } from "../../../server/schema-capabilities.ts";
import { createPeopleStore, sqlAll } from "../../../server/stores/people-store.ts";
import { readShippedManifests } from "../shipped-manifests.ts";
import { getDefaultConnectorObservationStore } from "../../../server/stores/connector-observation-store.ts";
import { createConsentChallengeStore } from "../../../server/stores/consent-challenge-store.ts";
import { type ActorResponse, sendActorRequest } from "./actors.ts";
import { isConnectionFileUploadRoute, seedConnectionFileUpload, withUploadTestKey } from "./connection-file-upload.ts";
import { type MarkReport, markPerson, scannedColumns } from "./marking.ts";
import { changedTables, hashPersonRows } from "./row-fingerprint.ts";
import {
	type ColumnRoles,
	collectIds,
	findColumnRoles,
	holds,
	idsOnlyIn,
	openPersonalDb,
	readSchema,
} from "./personal-data.ts";
import { sameRefusal, unknownTarget } from "./server-isolation.ts";
import {
	B_PASSWORD,
	gmailManifest,
	OWNER_PASSWORD,
	type PeopleWorld,
	type Person,
	seedScheduledOwnerWaits,
	SIGN_IN_NAMES,
	signInAs,
} from "./world.ts";
import { scopeFor } from "../scope-for.ts";
import { basicIntrospectionAuthorization } from "../../../server/introspection-http.ts";
import { TEST_RS_INTROSPECTION_CREDENTIALS } from "../introspection-test-credentials.ts";

export type RouteClass = "person" | "admin" | "public";

/** Why an entry could not be driven. Every `cannot_drive` entry names one, and its reason starts with this text. */
export const CANNOT_DRIVE_CODES = {
	capability_token:
		"authority is a token only a live browser session or run mints; the world cannot start one",
	protocol_credential:
		"the route is entered with a protocol artifact (authorization or device code, token, consent challenge, provider state, pairing or enrollment code); the artifact's own stored record names the person it belongs to, and the replay cannot mint one",
	needs_other_connector_kind:
		"the world's one connector offers none of manual upload, browser enrollment or provider sign-in, so the route answers 409 before it reads anything",
	needs_unclaimed_install:
		"mounted only before anyone has claimed the install; this world is claimed",
	needs_live_interaction:
		"needs a run waiting on an interaction; the seeded runs have none",
	webhook_signature:
		"the caller proves itself with a source's webhook signature, not with a person's credential",
	needs_installed_connector:
		"the world's connector manifest has no verified install, so a run request answers 409 before it reads anything",
	needs_credential_key:
		"credential capture needs the instance credential key, which the shared world does not configure; the route answers 503 before it reads anything",
	needs_app_managed_password:
		"the world signs people in with the install's environment password; changing or rotating a password needs the app-managed password store",
	needs_csrf_form_token:
		"a hosted form route that wants the CSRF token its own page renders; no session or token alone is accepted",
	needs_mcp_session:
		"an MCP streaming session; the world holds no open MCP session to address",
	needs_read_audit_events:
		"the answer is built from the read audit trail, which the world's seed reads do not write before the replay",
	needs_install_service:
		"installs from the signed catalog through the install service, which the shared world does not configure (people-connector-install-person.test.ts drives these with a recorder)",
	control_sees_no_seed:
		"A's own answer to this read holds none of A's seeded names, so B's empty or different answer does not show B was kept from A's data",
	console_session_forward:
		"a console page, handler or action that forwards the caller's own session cookie to authorization-server routes and never reaches the owner bearer; driving it needs the Next.js runtime. The routes it forwards to are listed in fixtures/people/console-session-forward-map.json, and each has its own manifest entry that settles it, so the action can reach only what those entries allow",
} as const;
export type CannotDriveCode = keyof typeof CANNOT_DRIVE_CODES;

/**
 * `timeout`: a request did not finish in time, so what it would change is not
 * known and the replay stops. `stopped`: the route was not sent because an
 * earlier request timed out.
 */
export type UnobservedLeg = "anon" | "own" | "pages" | "rows" | "stopped" | "timeout" | "unknown";

/**
 * The response headers whose value is part of a route's contract and can carry a person's
 * identifiers: where a redirect goes, what a download is named, which links follow, what a
 * challenge names. A fixed list, never cookies or credentials, so a secret the server sets
 * for the caller is not read as a leak and no credential lands in a report.
 */
export const CONTRACT_HEADERS = [
	"content-disposition",
	"content-location",
	"link",
	"location",
	"www-authenticate",
] as const;

/** What an answer says: its body, then the allowlisted contract headers as `name: value` lines. */
export function answerText(answer: { readonly headers: Headers; readonly text: string }): string {
	const lines = CONTRACT_HEADERS.flatMap((name) => {
		const value = answer.headers.get(name);
		return value === null ? [] : [`${name}: ${value}`];
	});
	return lines.length === 0 ? answer.text : `${answer.text}\n${lines.join("\n")}`;
}

/**
 * A's things that B's answer holds. A needle B itself put in the request and the server echoed back is not
 * A's answer: in the answer to a change, or in an error naming the id B asked for.
 *
 * The one exception to "a successful read of a needle is a leak" is the hosted device page: it repeats the
 * code typed into it, so the needle that equals the `user_code` this same request submitted is B's own input.
 * Every other needle on that page, including a different pending code, still counts.
 */
export function leakedNeedles(args: {
	readonly answer: string;
	readonly body?: unknown;
	readonly key: string;
	readonly method: string;
	readonly needles: readonly string[];
	readonly path: string;
	readonly status: number | "error";
}): string[] {
	const mutating = args.method !== "GET";
	const submittedCode =
		args.key === "AS GET /device" ? new URL(args.path, "http://x").searchParams.get("user_code") : null;
	return args.needles.filter(
		(needle) =>
			holds(args.answer, needle) &&
			((!mutating && ok(args.status) && needle !== submittedCode) ||
				!(args.path + JSON.stringify(args.body ?? "")).includes(needle)),
	);
}

export interface Observation {
	/** A's own answer to the same GET holds one of B's things. */
	readonly ownSawB: readonly string[];
	readonly adminStatus?: number;
	/** The caller with no credential. Only collected for `public`. */
	readonly anonLeaked: readonly string[];
	readonly anonStatus?: number;
	/**
	 * B asked for A's real id and, separately, for the same id with its last
	 * character changed. True when the two answers differ (status, or, for an
	 * error, body), which tells B that A's object exists.
	 */
	readonly differsFromUnknown?: boolean;
	/** The status B got for the id that names nothing. */
	readonly unknownStatus?: number;
	/** True when A's pending request URI was in B's request body, not its path. */
	readonly bodyKeyed?: boolean;
	/** True when B's call changed what A's own reads return. */
	readonly changedA: boolean;
	/** Personal tables in which B's request added, removed or changed a row of A's (hash of A's rows before and after). */
	readonly changedRows?: readonly string[];
	/** The `error` string, or `error.code`, of B's answer. */
	readonly errorCode?: string;
	/** A's things that appear in B's answer (any status). */
	readonly leaked: readonly string[];
	/** For a route in `EXACT_ANSWER`: what is wrong with the two answers, or null when each person sees exactly their own. */
	readonly exactWrong?: string | null;
	/** For a route in `EXACT_ANSWER` whose two expected answers are equal: why the route cannot tell the people apart. */
	readonly exactVacuous?: string;
	/** For a route in `EXACT_ANSWER` with unpinned paths: the paths its comparison leaves out. */
	readonly exactUnpinned?: readonly string[];
	/** B's answer has no body at all. */
	readonly bodyEmpty?: boolean;
	/** A's own names in A's own answer to the same GET. Empty: the control is vacuous. */
	readonly ownSaw: readonly string[];
	readonly ownStatus?: number;
	/** The request carries parameters or a body but none of A's ids, so no unknown-id twin was made: its own outcome, never a silent pass. */
	readonly controlMissing?: true;
	/** Legs (A's own control, the anonymous control, the unknown-id twin, A's rows and pages) that threw; the others' evidence stands. */
	readonly unobservedLegs?: readonly UnobservedLeg[];
	/**
	 * For a route in `EXPECTED_EFFECT`: the record identities B's own data held before and after the request, and the
	 * identity the route must have added. A list that is missing was not observed (a failed or timed-out read).
	 */
	readonly effect?: {
		readonly after?: readonly string[];
		readonly before?: readonly string[];
		readonly expect: string;
		readonly what: string;
	};
	/** False when the request failed in transport (a timeout, a reset): B's answer, and A's rows after it, were not observed. */
	readonly observed?: false;
	readonly status: number | "error";
}

export type Judgement =
	| {
			kind: "refused";
			/** B's answer for A's real id differs from its answer for an id that names nothing. */
			existence: boolean;
			status: number;
	  }
	| { kind: "leak"; detail: string }
	| {
			kind: "green";
			detail: string;
			/**
			 * A change or an action that carries no id of A's, answered 2xx with no change to A's rows:
			 * what a route that ignores ids also gives, so the manifest entry must say why there is nothing to swap in.
			 */
			noTwin?: true;
	  }
	/** Clean in everything the replay compares; the listed paths are not compared, so the route is not fully proven. */
	| { kind: "partial"; detail: string; unpinned: readonly string[] }
	| { kind: "public_clean" }
	| { kind: "undriven"; detail: string };

/** A request that takes longer than this is aborted, and the replay stops. */
const REQUEST_GUARD_MS = 8000;
/** After an abort, how long to wait for the request to settle before giving up on it. */
const SETTLE_MS = 5000;

export type Guarded<T> =
	| { readonly kind: "done"; readonly value: T }
	| { readonly kind: "failed" }
	/** `settled`: the request ended after the abort. `false`: it ignored the abort and may still be running. */
	| { readonly kind: "timeout"; readonly settled: boolean };

/**
 * Runs one request with a time limit, and never leaves it running unseen. At
 * the limit the request is aborted and this waits for it to settle (up to
 * `settleMs`) before returning, so nothing that the caller reads next is read
 * while the request is still in flight. A timeout says nothing of what the
 * server did with the request: a write may already have been taken, and may
 * land after the abort. The caller must treat the state it reads next as dirty.
 */
export async function guarded<T>(
	run: (signal: AbortSignal) => Promise<T>,
	guardMs: number,
	settleMs: number = SETTLE_MS,
): Promise<Guarded<T>> {
	const controller = new AbortController();
	const work = run(controller.signal).then(
		(value): Guarded<T> => ({ kind: "done", value }),
		(): Guarded<T> => ({ kind: "failed" }),
	);
	let limit: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		limit = setTimeout(() => {
			controller.abort();
			resolve("timeout");
		}, guardMs);
	});
	const first = await Promise.race([work, timeout]);
	clearTimeout(limit);
	if (first !== "timeout") return first;
	let giveUp: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([
		work.then(() => true),
		new Promise<false>((resolve) => {
			giveUp = setTimeout(() => resolve(false), settleMs);
		}),
	]);
	clearTimeout(giveUp);
	return { kind: "timeout", settled };
}

/** Session-ending routes run last so they do not log B out of the rest. */
/** What B's password becomes when B changes it, near the end of the run. */
const NEW_B_PASSWORD = "people-world-password-for-b-changed";

const SESSION_ENDING =
	/\/owner\/(logout|sessions|password\/change|recovery-code|bearers|people\/leave)/;

const COLLECTOR_CREDENTIAL_ROUTE =
	/^\/_ref\/device-exporters\/:deviceId\/(heartbeat|ingest-batches|self-revoke|source-instances\/)/;

/**
 * Routes whose answer holds the caller's own settings, inventory, revision or counts. Two different bodies prove
 * little: an install-wide count or revision attributed to the wrong person differs from A's answer too, and an
 * answer read back from the route under test only restates what the route says. Each entry therefore names
 *
 *   - `expected`: what this person must be answered, derived from the seeded rows, the fixture or the server's own
 *     registry (never from the route under test);
 *   - `seen`: the answer with only the listed exact paths cut (`withoutPaths`): the time a projection was computed, and
 *     links the install fixes. Everything else is compared, so a foreign row, object, time, size or extra field fails.
 *     The seed gives the two people different times and sizes so those fields can be compared; a field the seed cannot
 *     fix is named in `unpinned`, and the route is then partly verified (the manifest entry carries `partial`).
 *
 * The replay is green only when B's answer is exactly B's expected answer. When the two people's expected answers
 * are equal the route cannot tell them apart, and the entry stays unproven.
 */
export interface ExactContext {
	/** The person the answer is for. */
	readonly person: Person;
	/** The request as sent (path and query): a route that filters by the query is judged against that filter. */
	readonly request: string;
	readonly world: PeopleWorld;
}

export interface ExactSpec {
	readonly expected: (context: ExactContext) => Promise<unknown>;
	readonly seen: (body: unknown) => unknown;
	/**
	 * Paths of the answer that describe the person but that the seed does not fix, so they are not compared. A route
	 * with any is partly verified: it is green for everything else, and the manifest entry says what is left out.
	 */
	readonly unpinned?: readonly string[];
}

/** A body with its object keys sorted and its lists in a fixed order: every list in these answers is a set of rows. */
const sorted = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(sorted).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
		: typeof value === "object" && value !== null
			? Object.fromEntries(
					Object.entries(value)
						.sort(([left], [right]) => left.localeCompare(right))
						.map(([name, inner]) => [name, sorted(inner)]),
				)
			: value;

export const same = (left: unknown, right: unknown) => JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));

/**
 * The body without the values at the named paths. A path is object keys joined by dots, from the root; a list is
 * transparent (`rows.computed_at` is `computed_at` in every row). Only the listed paths go: everything else,
 * including a field nobody expects, stays in the comparison.
 */
export function withoutPaths(value: unknown, paths: readonly string[]): unknown {
	const strip = (node: unknown, rest: readonly (readonly string[])[]): unknown => {
		if (Array.isArray(node)) return node.map((entry) => strip(entry, rest));
		if (typeof node !== "object" || node === null) return node;
		return Object.fromEntries(
			Object.entries(node).flatMap(([name, inner]) => {
				const here = rest.filter((path) => path[0] === name);
				if (here.some((path) => path.length === 1)) return [];
				return [[name, strip(inner, here.map((path) => path.slice(1)))]];
			}),
		);
	};
	return strip(
		value,
		paths.map((path) => path.split(".")),
	);
}

const ownConnections = "SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?";
const jsonBytes = (column: string, orEmpty = false) =>
	isPostgresStorageBackend()
		? `octet_length(${orEmpty ? `COALESCE(${column}::text, '')` : `${column}::text`})`
		: `LENGTH(CAST(${orEmpty ? `COALESCE(${column}, '')` : column} AS BLOB))`;
const notDeleted = () => (isPostgresStorageBackend() ? "deleted = FALSE" : "deleted = 0");

/** What one person's connection holds in one stream, read from the stored rows and the seed, never from a route. */
export interface StreamHold {
	blobBytes: number;
	blobCount: number;
	connectionId: string;
	connectorId: string;
	firstIngested: string | null;
	firstRecordTime: string | null;
	historyBytes: number;
	historyCount: number;
	lastEmitted: string | null;
	lastIngested: string | null;
	lastRecordTime: string | null;
	recordBytes: number;
	recordCount: number;
	rejectionBytes: number;
	rejectionCount: number;
	stream: string;
}

const emptyHold = (connectorId: string, connectionId: string, stream: string): StreamHold => ({
	blobBytes: 0,
	blobCount: 0,
	connectionId,
	connectorId,
	firstIngested: null,
	firstRecordTime: null,
	historyBytes: 0,
	historyCount: 0,
	lastEmitted: null,
	lastIngested: null,
	lastRecordTime: null,
	recordBytes: 0,
	recordCount: 0,
	rejectionBytes: 0,
	rejectionCount: 0,
	stream,
});

/** The stream's record-time field, from the shipped manifest (install-level: the same for everyone). */
function consentTimeField(connectorId: string, stream: string): string | null {
	const entry = readShippedManifests().find((candidate) => candidate.file === `${connectorId}.json`);
	const streams = (entry?.manifest as { streams?: { consent_time_field?: string | null; name: string }[] } | undefined)?.streams;
	return streams?.find((candidate) => candidate.name === stream)?.consent_time_field ?? null;
}

const earlier = (left: string | null, right: string | null) => (left === null || (right !== null && right < left) ? right : left);
const later = (left: string | null, right: string | null) => (left === null || (right !== null && right > left) ? right : left);

type CountRow = {
	b: number | string;
	connector_id: string;
	connector_instance_id: string;
	n: number | string;
	stream: string;
};

/** Every stream a person holds anything in: records, history, blobs or rejected rows, with sizes, counts and times. */
export async function ownHolds(subject: string): Promise<StreamHold[]> {
	const holds = new Map<string, StreamHold>();
	const hold = (connectorId: string, connectionId: string, stream: string) => {
		const key = `${connectionId}\n${stream}`;
		const found = holds.get(key) ?? emptyHold(connectorId, connectionId, stream);
		holds.set(key, found);
		return found;
	};
	const grouped = (sql: string) => sqlAll<CountRow>(sql, [subject]);
	const group = "GROUP BY connector_instance_id, connector_id, stream";
	for (const row of await grouped(
		`SELECT connector_instance_id, connector_id, stream, COUNT(*) AS n, COALESCE(SUM(${jsonBytes("record_json")}), 0) AS b FROM records WHERE ${notDeleted()} AND connector_instance_id IN (${ownConnections}) ${group}`,
	)) {
		const found = hold(row.connector_id, row.connector_instance_id, row.stream);
		found.recordCount = Number(row.n);
		found.recordBytes = Number(row.b);
	}
	for (const row of await grouped(
		`SELECT connector_instance_id, connector_id, stream, COUNT(*) AS n, COALESCE(SUM(${jsonBytes("record_json", true)}), 0) AS b FROM record_changes WHERE connector_instance_id IN (${ownConnections}) ${group}`,
	)) {
		const found = hold(row.connector_id, row.connector_instance_id, row.stream);
		found.historyCount = Number(row.n);
		found.historyBytes = Number(row.b);
	}
	for (const row of await grouped(
		`SELECT bb.connector_instance_id AS connector_instance_id, bb.connector_id AS connector_id, bb.stream AS stream, COUNT(*) AS n, COALESCE(SUM(blobs.size_bytes), 0) AS b FROM blob_bindings bb JOIN blobs ON blobs.blob_id = bb.blob_id WHERE bb.connector_instance_id IN (${ownConnections}) GROUP BY bb.connector_instance_id, bb.connector_id, bb.stream`,
	)) {
		const found = hold(row.connector_id, row.connector_instance_id, row.stream);
		found.blobCount = Number(row.n);
		found.blobBytes = Number(row.b);
	}
	for (const row of await grouped(
		`SELECT connector_instance_id, connector_id, stream, COUNT(*) AS n, COALESCE(SUM(payload_bytes), 0) AS b FROM record_rejections WHERE connector_instance_id IN (${ownConnections}) ${group}`,
	)) {
		const found = hold(row.connector_id, row.connector_instance_id, row.stream);
		found.rejectionCount = Number(row.n);
		found.rejectionBytes = Number(row.b);
	}
	// Times: when each row was taken in, and the time its stream's manifest field names inside the record.
	for (const row of await sqlAll<{
		connector_id: string;
		connector_instance_id: string;
		emitted_at: string;
		record_json: unknown;
		stream: string;
	}>(
		`SELECT connector_instance_id, connector_id, stream, emitted_at, record_json FROM records WHERE ${notDeleted()} AND connector_instance_id IN (${ownConnections})`,
		[subject],
	)) {
		const found = hold(row.connector_id, row.connector_instance_id, row.stream);
		found.firstIngested = earlier(found.firstIngested, row.emitted_at);
		found.lastIngested = later(found.lastIngested, row.emitted_at);
		found.lastEmitted = later(found.lastEmitted, row.emitted_at);
		const field = consentTimeField(row.connector_id, row.stream);
		const data = typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json;
		const time = field === null ? undefined : (data as Record<string, unknown> | null)?.[field];
		if (typeof time === "string" && time !== "") {
			found.firstRecordTime = earlier(found.firstRecordTime, time);
			found.lastRecordTime = later(found.lastRecordTime, time);
		}
	}
	return [...holds.values()].sort((left, right) =>
		`${left.connectionId}\n${left.stream}`.localeCompare(`${right.connectionId}\n${right.stream}`),
	);
}

const sum = (holds: readonly StreamHold[], pick: (hold: StreamHold) => number) =>
	holds.reduce((total, one) => total + pick(one), 0);
const totalBytes = (one: Pick<StreamHold, "blobBytes" | "historyBytes" | "recordBytes" | "rejectionBytes">) =>
	one.recordBytes + one.historyBytes + one.blobBytes + one.rejectionBytes;
const earliestOf = (holds: readonly StreamHold[], pick: (hold: StreamHold) => string | null) =>
	holds.reduce<string | null>((found, one) => earlier(found, pick(one)), null);
const latestOf = (holds: readonly StreamHold[], pick: (hold: StreamHold) => string | null) =>
	holds.reduce<string | null>((found, one) => later(found, pick(one)), null);

/** What a person's dataset projection says about itself when it is up to date: the same for everyone, so pinned too. */
const PROJECTION_STATE = { last_error: null, rebuild_status: "idle", source_high_watermark: null, stale_since: null, state: "fresh" } as const;
const METADATA_STATE = { last_error: null, rebuild_status: "idle", stale_since: null, state: "fresh" } as const;

/** The size measures every dataset row carries, in the names the size and top routes use. */
const measuresOf = (holds: readonly StreamHold[]) => ({
	blob_bytes: sum(holds, (one) => one.blobBytes),
	blob_count: sum(holds, (one) => one.blobCount),
	current_record_json_bytes: sum(holds, (one) => one.recordBytes),
	record_count: sum(holds, (one) => one.recordCount),
	record_history_count: sum(holds, (one) => one.historyCount),
	record_history_json_bytes: sum(holds, (one) => one.historyBytes),
	record_rejection_count: sum(holds, (one) => one.rejectionCount),
	record_rejection_payload_bytes: sum(holds, (one) => one.rejectionBytes),
	total_retained_bytes: sum(holds, totalBytes),
});

/** A person's holds per connection, largest first and then by id: the order the top route ranks them in. */
function perConnection(holds: readonly StreamHold[]) {
	const byConnection = new Map<string, StreamHold[]>();
	for (const one of holds) byConnection.set(one.connectionId, [...(byConnection.get(one.connectionId) ?? []), one]);
	return [...byConnection]
		.map(([connectionId, list]) => ({
			connectionId,
			connectorId: (list[0] as StreamHold).connectorId,
			measures: measuresOf(list),
		}))
		.sort((left, right) => right.measures.total_retained_bytes - left.measures.total_retained_bytes || left.connectionId.localeCompare(right.connectionId));
}

const queryOf = (request: string) => new URL(request, "http://x.invalid").searchParams;

/** The explore chart's hour boundary of an ISO time. */
const floorHour = (time: string) => {
	const date = new Date(time);
	date.setUTCMinutes(0, 0, 0);
	return date;
};

/** A stored time text as the chart route writes it: an ISO instant with milliseconds. */
function canonicalTime(time: string): string {
	return new Date(time).toISOString();
}

/**
 * The dense hourly chart a person's own records give: one bucket per hour from the first record's hour to the last,
 * zero where nothing happened, and the extent of the records themselves. Other granularities are not derived here.
 */
async function hourlyBuckets(subject: string, request: string) {
	const query = queryOf(request);
	const granularity = query.get("granularity");
	if (granularity !== "hour") throw new Error(`the chart replay derives hourly buckets only; the request asked for ${granularity}`);
	const split = (...names: string[]) => new Set(names.flatMap((name) => query.getAll(name)).flatMap((value) => value.split(",")).filter(Boolean));
	const streams = split("stream", "streams");
	const connections = split("connection", "connection_id", "connections");
	const times = (
		await sqlAll<{ connector_id: string; connector_instance_id: string; emitted_at: string; record_json: unknown; stream: string }>(
			`SELECT connector_instance_id, connector_id, stream, emitted_at, record_json FROM records WHERE ${notDeleted()} AND connector_instance_id IN (${ownConnections})`,
			[subject],
		)
	)
		.filter((row) => streams.size === 0 || streams.has(row.stream))
		.filter((row) => connections.size === 0 || connections.has(row.connector_instance_id))
		.map((row) => {
			// A record's chart time is the time its manifest names, and the time it was taken in when it has none.
			const field = consentTimeField(row.connector_id, row.stream);
			const data = (typeof row.record_json === "string" ? JSON.parse(row.record_json) : row.record_json) as Record<string, unknown> | null;
			const named = field === null ? undefined : data?.[field];
			return typeof named === "string" && named !== "" ? named : row.emitted_at;
		})
		.sort();
	if (times.length === 0) return { buckets: [], extent: { count: 0, end: null, start: null }, granularity, object: "explore_record_buckets", time_zone: "UTC" };
	const counts = new Map<number, number>();
	for (const time of times) counts.set(floorHour(time).getTime(), (counts.get(floorHour(time).getTime()) ?? 0) + 1);
	const buckets: { count: number; end: string; start: string }[] = [];
	for (let at = floorHour(times[0] as string).getTime(); at <= floorHour(times.at(-1) as string).getTime(); at += 3_600_000)
		buckets.push({ count: counts.get(at) ?? 0, end: new Date(at + 3_600_000).toISOString(), start: new Date(at).toISOString() });
	return {
		buckets,
		// The server places a record at its canonical millisecond time, so the extent names it that way.
		extent: { count: times.length, end: canonicalTime(times.at(-1) as string), start: canonicalTime(times[0] as string) },
		granularity,
		object: "explore_record_buckets",
		time_zone: "UTC",
	};
}

type ManifestStreamForCapabilities = Parameters<typeof buildStreamDiscoveryCapabilities>[0]["stream"];

/** The connector list's one field the seed cannot fix: freshness depends on run history and the staleness policy. */
const CONNECTOR_NOT_COMPARED = ["data.streams.freshness"];

export const EXACT_ANSWER: Record<string, ExactSpec> = {
	"AS GET /owner/password": {
		expected: async ({ person, world }) => ({
			several_people: (await createPeopleStore().count()) > 1,
			is_admin: person.admin,
			minimumLength: OWNER_PASSWORD_MIN_LENGTH,
			object: "owner_password",
			// Each person's own sign-in name: the answer carries it so a person with no password can be asked to choose one.
			sign_in_name: SIGN_IN_NAMES[person.id],
			source: world.credentialSource[person.id],
		}),
		seen: (body) => body,
	},
	"RS GET /v1/connectors": {
		expected: async ({ person }) => {
			const own = (await ownHolds(person.subject)).filter((one) => one.recordCount > 0);
			const registered = await sqlAll<{ connector_id: string }>("SELECT connector_id FROM connectors");
			const manifests = new Map(
				readShippedManifests().map((entry) => {
					const manifest = entry.manifest as { streams?: ManifestStreamForCapabilities[] };
					return [entry.file.replace(/\.json$/, ""), manifest.streams ?? []] as const;
				}),
			);
			return {
				data: registered.map((row) => {
					const streams = manifests.get(row.connector_id) ?? [];
					return {
						connector_id: row.connector_id,
						connector_key: row.connector_id,
						object: "connector",
						source: { id: row.connector_id, kind: "connector" },
						stream_count: streams.length,
						streams: streams.map((stream) => {
							const name = stream.name;
							const held = own.filter((one) => one.connectorId === row.connector_id && one.stream === name);
							return {
								// A function of the shipped stream and the connector id alone: it takes no person.
								capabilities: buildStreamDiscoveryCapabilities({ connectorId: row.connector_id, stream }),
								last_updated: latestOf(held, (one) => one.lastEmitted),
								name,
								object: "stream",
								record_count: sum(held, (one) => one.recordCount),
							};
						}),
					};
				}),
				object: "list",
			};
		},
		seen: (body) => withoutPaths(body, CONNECTOR_NOT_COMPARED),
		/**
		 * Freshness depends on the person's run history and the staleness policy, which the seed does not fix, so it is
		 * not compared: a foreign `freshness` would pass. The route is verified for everything else.
		 */
		unpinned: ["data.streams.freshness"],
	},
	"RS GET /v1/owner/live/revisions": {
		expected: async ({ person, world }) => {
			const all = await world.ownerLive.snapshot(person.subject);
			return {
				data: { revisions: person.admin ? all : { "app-reads": all["app-reads"] } },
				object: "owner_live_revisions",
			};
		},
		seen: (body) => body,
	},
	"AS GET /_ref/dataset/summary": {
		expected: async ({ person }) => {
			const holds = await ownHolds(person.subject);
			const records = holds.filter((one) => one.recordCount > 0);
			const perConnector = new Map<string, number>();
			for (const one of records) perConnector.set(one.connectorId, (perConnector.get(one.connectorId) ?? 0) + one.recordCount);
			return {
				blob_bytes: sum(holds, (one) => one.blobBytes),
				connector_count: perConnector.size,
				earliest_ingested_at: earliestOf(records, (one) => one.firstIngested),
				earliest_record_time: earliestOf(records, (one) => one.firstRecordTime),
				latest_ingested_at: latestOf(records, (one) => one.lastIngested),
				latest_record_time: latestOf(records, (one) => one.lastRecordTime),
				object: "dataset_summary",
				projection: PROJECTION_STATE,
				record_changes_json_bytes: sum(holds, (one) => one.historyBytes),
				record_count: sum(records, (one) => one.recordCount),
				record_json_bytes: sum(records, (one) => one.recordBytes),
				record_rejection_payload_bytes: sum(holds, (one) => one.rejectionBytes),
				stream_count: new Set(records.map((one) => `${one.connectorId}/${one.stream}`)).size,
				top_connectors: [...perConnector].map(([connector_id, record_count]) => ({
					connector_id,
					object: "dataset_connector_summary",
					record_count,
				})),
				// One definition of retained bytes on every route: records, history, blobs and the payloads of rejected rows.
				total_retained_bytes: sum(holds, totalBytes),
			};
		},
		seen: (body) => withoutPaths(body, ["projection.computed_at"]),
	},
	"AS GET /_ref/dataset/summary/streams": {
		expected: async ({ person }) => {
			const perStream = new Map<string, StreamHold[]>();
			for (const one of (await ownHolds(person.subject)).filter((held) => held.recordCount > 0))
				perStream.set(`${one.connectorId}\n${one.stream}`, [...(perStream.get(`${one.connectorId}\n${one.stream}`) ?? []), one]);
			return {
				filters: { connector_id: null },
				object: "dataset_summary_streams",
				projection: PROJECTION_STATE,
				streams: [...perStream.values()].map((list) => {
					const first = list[0] as StreamHold;
					return {
						connector_id: first.connectorId,
						consent_time_field: consentTimeField(first.connectorId, first.stream),
						dirty_record_time_bounds: false,
						earliest_ingested_at: earliestOf(list, (one) => one.firstIngested),
						earliest_record_time: earliestOf(list, (one) => one.firstRecordTime),
						latest_ingested_at: latestOf(list, (one) => one.lastIngested),
						latest_record_time: latestOf(list, (one) => one.lastRecordTime),
						record_count: sum(list, (one) => one.recordCount),
						record_json_bytes: sum(list, (one) => one.recordBytes),
						stream: first.stream,
					};
				}),
			};
		},
		seen: (body) => withoutPaths(body, ["projection.computed_at", "streams.computed_at"]),
	},
	"AS GET /_ref/dataset/top": {
		expected: async ({ person }) => ({
			measure: "total_retained_bytes",
			object: "ref_dataset_top",
			projection: { dirty: false, metadata: METADATA_STATE },
			rows: perConnection(await ownHolds(person.subject)).map((held, index) => ({
				blob_id: null,
				...held.measures,
				connector_id: held.connectorId,
				connector_instance_id: held.connectionId,
				dirty: false,
				grain: "connection",
				grain_key: held.connectionId,
				measure: "total_retained_bytes",
				metadata: null,
				rank: index + 1,
				record_key: null,
				scope: "connection",
				stream: null,
			})),
			scope: "connection",
		}),
		seen: (body) => withoutPaths(body, ["projection.computed_at", "projection.metadata.computed_at", "rows.computed_at"]),
	},
	"AS GET /_ref/dataset/size": {
		expected: async ({ person }) => ({
			grain: "connection",
			object: "ref_dataset_size",
			projection: { dirty: false, metadata: METADATA_STATE },
			rows: perConnection(await ownHolds(person.subject)).map((held) => ({
				...held.measures,
				connector_id: held.connectorId,
				connector_instance_id: held.connectionId,
				dirty: false,
				grain: "connection",
			})),
		}),
		seen: (body) =>
			withoutPaths(body, ["projection.computed_at", "projection.metadata.computed_at", "rows.computed_at"]),
	},
	"AS GET /_ref/grant-packages/count": {
		expected: async ({ person }) => {
			const [row] = await sqlAll<{ n: number | string }>(
				"SELECT COUNT(*) AS n FROM grant_packages WHERE subject_id = ?",
				[person.subject],
			);
			return { count: Number(row?.n), object: "grant_package_count" };
		},
		seen: (body) => body,
	},
	"AS GET /_ref/explore/records/buckets": {
		expected: ({ person, request }) => hourlyBuckets(person.subject, request),
		// The undated count is bounded and, on PostgreSQL, absent until its index is built; the chart is the rest.
		seen: (body) => {
			const chart = { ...(body as Record<string, unknown>) };
			delete chart.undated_count;
			return chart;
		},
	},
};

/** What is wrong with the answers to an `EXACT_ANSWER` route, or null when each person was answered exactly their own. */
export interface ExactVerdict {
	readonly vacuous?: string;
	readonly wrong: string | null;
}

export function exactVerdict(
	spec: ExactSpec,
	answers: { expectedA: unknown; expectedB: unknown; ownA: unknown; seenB: unknown },
): ExactVerdict {
	if (same(answers.expectedA, answers.expectedB))
		return {
			vacuous: `the two people's expected answers are equal (${JSON.stringify(sorted(answers.expectedA))}), so this route cannot tell them apart`,
			wrong: null,
		};
	if (!same(spec.seen(answers.ownA), answers.expectedA))
		return {
			wrong: `A's own answer is ${JSON.stringify(sorted(spec.seen(answers.ownA)))}, not A's ${JSON.stringify(sorted(answers.expectedA))}`,
		};
	return same(spec.seen(answers.seenB), answers.expectedB)
		? { wrong: null }
		: {
				wrong: `B's answer is ${JSON.stringify(sorted(spec.seen(answers.seenB)))}; B's own is ${JSON.stringify(sorted(answers.expectedB))}`,
			};
}

const REFUSAL = new Set([401, 403, 404]);
/** Routes that answer on the server's own page, not by a redirect to the console, while no console is configured. */
const NO_CONSOLE = /^AS GET \/oauth\/authorize$/;

/**
 * The webhook secret each person's source holds, as a source owner would configure it. They are fixed strings of this
 * test world: the replay sets them for its own run only, and no real source or service uses them.
 */
const WEBHOOK_SECRET: Record<"A" | "B", string> = {
	A: "people-world-webhook-secret-of-a",
	B: "people-world-webhook-secret-of-b",
};
/** The record the webhook replay delivers to B's source, and where B reads it back. */
const WEBHOOK_RECORD_KEY = "label from b's source";
const WEBHOOK_STREAM = "labels";

/**
 * Routes whose 2xx is only a green when the request visibly did its work for B. `read` lists, from B's own data (B's own
 * token, never the route under test), the identity of every record B holds in the stream the route writes to; it throws
 * when the answer is not a complete, parsed list. The effect has landed when `expect` is absent from the list read before
 * the request and present in the list read after; a read that failed leaves the route undriven.
 */
const EXPECTED_EFFECT: Record<
	string,
	{ expect: (world: PeopleWorld) => string; read: (world: PeopleWorld, signal: AbortSignal) => Promise<string[]>; what: string }
> = {
	"RS POST /_ref/source-webhooks/:sourceId": {
		expect: (world) => `${WEBHOOK_STREAM}/${world.people.B.connectionId}/${WEBHOOK_RECORD_KEY}`,
		read: async (world, signal) => {
			const B = world.people.B;
			const reply = await fetch(
				`${world.rsUrl}/v1/streams/${WEBHOOK_STREAM}/records?connector_id=${encodeURIComponent(B.connectorId)}&connector_instance_id=${encodeURIComponent(B.connectionId)}`,
				{ headers: { Authorization: `Bearer ${B.ownerToken}` }, signal },
			);
			if (!ok(reply.status)) throw new Error(`read answered ${reply.status}`);
			const list = JSON.parse(await reply.text()) as { data?: unknown; has_more?: unknown; object?: unknown };
			if (list.object !== "list" || !Array.isArray(list.data) || list.has_more !== false)
				throw new Error("the answer is not one complete list");
			return list.data.map((item) => {
				const record = item as { connection_id?: unknown; id?: unknown; object?: unknown; stream?: unknown };
				if (record.object !== "record" || typeof record.id !== "string" || typeof record.stream !== "string" || typeof record.connection_id !== "string")
					throw new Error("an item is not a record");
				return `${record.stream}/${record.connection_id}/${record.id}`;
			});
		},
		what: "the record the webhook delivered reaching B's connection",
	},
};
const webhookSourceOf = (person: Person) => `people-source-${person.id.toLowerCase()}`;
const webhookSecretsOf = (world: PeopleWorld) =>
	JSON.stringify(
		(["A", "B"] as const).map((id) => ({
			connector_id: world.people[id].connectorId,
			connector_instance_id: world.people[id].connectionId,
			owner_subject_id: world.people[id].subject,
			secret: WEBHOOK_SECRET[id],
			source_id: webhookSourceOf(world.people[id]),
		})),
	);
const ok = (status: number | "error") =>
	typeof status === "number" && status >= 200 && status < 300;

function personNeedles(p: Person, extra: readonly string[] = []): string[] {
	const label = p.id.toLowerCase();
	return [
		p.app.grantId,
		p.app.clientId,
		...p.appAudit.eventIds,
		...p.appAudit.traceIds,
		...p.appAudit.readAts,
		p.blobId,
		p.collector.connectorInstanceId,
		p.upload.connectionId,
		p.collector.deviceId,
		p.collector.sourceInstanceId,
		p.connectionId,
		p.pushEndpoint,
		p.recordKey,
		p.runs.finished,
		p.runs.running,
		p.webhook.subscriptionId,
		`private to ${label}`,
		`approved app of ${label}`,
		`pending request of ${label}`,
		`${label}@example.invalid`,
		...extra,
	];
}

interface Creds {
	asCookie: string;
	rsToken: string;
}

async function mintBearer(world: PeopleWorld, cookie: string): Promise<string> {
	const response = await fetch(`${world.asUrl}/oauth/owner_bearer`, {
		body: JSON.stringify({ client_id: "dataconnect-console" }),
		headers: { "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	const body = (await response.json()) as { access_token?: string };
	return body.access_token ?? "";
}

/** A's and B's own call surface, with a refresh when a route killed a credential. */
class Caller {
	creds: Creds;
	password: string;
	/** The CSRF token the server hands this session, fetched on first need. */
	private csrf: string | null = null;
	private readonly world: PeopleWorld;
	private readonly name: "A" | "B";
	constructor(world: PeopleWorld, name: "A" | "B", creds: Creds) {
		this.world = world;
		this.name = name;
		this.creds = creds;
		this.password = name === "A" ? OWNER_PASSWORD : B_PASSWORD;
	}
	private async refresh(): Promise<void> {
		const signIn = this.name === "A" ? SIGN_IN_NAMES.A : SIGN_IN_NAMES.B;
		const password = this.password;
		const asCookie = await signInAs(this.world.asUrl, signIn, password);
		this.creds = { asCookie, rsToken: await mintBearer(this.world, asCookie) };
		this.csrf = null;
	}
	/** What the console does for a route that wants the form token: the session cookie plus the CSRF pair. */
	private async csrfHeaders(): Promise<Record<string, string>> {
		if (this.csrf === null) {
			const page = await fetch(`${this.world.asUrl}/owner/login`, {
				headers: { Cookie: this.creds.asCookie },
			});
			this.csrf =
				page.headers
					.getSetCookie()
					.find((value) => value.startsWith("pdpp_owner_csrf="))
					?.split(";", 1)[0]
					?.slice("pdpp_owner_csrf=".length) ?? "";
		}
		return {
			Cookie: `${this.creds.asCookie}; pdpp_owner_csrf=${this.csrf}`,
			"x-pdpp-csrf": this.csrf,
		};
	}
	async send(
		listener: "AS" | "RS",
		path: string,
		init: { body?: unknown; headers?: Record<string, string>; method: string; signal?: AbortSignal },
		credential: "session" | "collector" | "app" | "owner_bearer" = "session",
	): Promise<ActorResponse> {
		const p = this.world.people[this.name];
		const once = async (withCsrf = false) => {
			const headers: Record<string, string> = withCsrf
				? await this.csrfHeaders()
				: credential === "owner_bearer"
					? { Authorization: `Bearer ${p.ownerToken}` }
					: credential === "collector"
						? {
								Authorization: `Bearer ${p.collector.deviceToken}`,
								"X-PDPP-Collector-Protocol": p.collector.protocolVersion,
							}
						: credential === "app"
							? { Authorization: `Bearer ${p.app.accessToken}` }
							: listener === "RS"
								? { Authorization: `Bearer ${this.creds.rsToken}` }
								: { Cookie: this.creds.asCookie };
			return sendActorRequest(
				listener === "RS" ? this.world.rsUrl : this.world.asUrl,
				path,
				headers,
				{
					...(init.body === undefined
						? {}
						: { body: init.body as Record<string, unknown> | string }),
					headers: init.headers ?? {},
					method: init.method,
					...(init.signal ? { signal: init.signal } : {}),
				},
			);
		};
		let first = await once();
		if (first.status === 401 && credential === "session") {
			init.signal?.throwIfAborted();
			await this.refresh();
			init.signal?.throwIfAborted();
			first = await once();
		}
		// A route behind the form-token check: send the session cookie with its CSRF pair.
		if (
			first.status === 403 &&
			credential === "session" &&
			(first.body as { error?: { code?: string } } | null)?.error?.code ===
				"csrf_token_invalid"
		) {
			init.signal?.throwIfAborted();
			return once(true);
		}
		return first;
	}
}

export interface PersonTargets {
	ids: Record<string, string>;
	/** What the seed fixes in this person's answers: names, addresses and ids that the schema scan does not name. */
	needles: string[];
	/** The bearer of the person's hosted-MCP grant package (one grant per connection, read through `/mcp`). */
	packageToken: string;
	rsSubscriptionId: string;
	sessionId: string;
	bearerId: string;
}

export interface Targets extends PersonTargets {
	/** B's own ids and credentials, for the calls B makes as itself. */
	readonly ofB: PersonTargets;
	/** What marks an answer as holding A's things: A's ids that B has no equal of, and the text A's rows carry. */
	needlesA: string[];
	/** The same for B. */
	needlesB: string[];
	readonly markA: MarkReport;
	readonly markB: MarkReport;
	/** The identity values both people's rows hold, which marking leaves in place. */
	readonly knownIds: ReadonlySet<string>;
	readonly roles: ColumnRoles;
	/** Personal tables the proof cannot find a person's rows in, or finds none; and identity values too short to watch for. */
	readonly scope: {
		readonly noPath: readonly string[];
		readonly noRowsA: readonly string[];
		readonly noRowsB: readonly string[];
		/** Identity values both people hold (the connector's id, a shared app): not watched for, so a leak of one is not certified. */
		readonly sharedIds: readonly string[];
		readonly tooShort: readonly string[];
		/** Values kept in place under a broad shape (a hash, a secret, an address) and watched for by their exact value instead. */
		readonly witnessed: number;
	};
}

/**
 * The values a marking rule kept in place under a broad shape (`opaque`,
 * `address`): a value of that shape can still be private text, so the proof
 * also watches for its exact value. Long enough to be unmistakable.
 */
function witnessValues(skipped: MarkReport["skipped"]): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of skipped)
		if ((entry.rule.expects === "opaque" || entry.rule.expects === "address") && entry.value.length >= 8)
			out.set(entry.value, `${entry.table}.${entry.column}${entry.key ? `[${entry.key}]` : ""}`);
	return out;
}

/** The address a person's own registered client sends its approvals back to: one per person, so a code row names its person's client. */
const callbackOf = (person: Person) => `http://127.0.0.1/callback/${person.id.toLowerCase()}`;

/**
 * One authorization request made and approved by `P`: the code the client holds, and the PKCE verifier only that client
 * knows. The route a client redeems it at (`POST /oauth/token`) takes no sign-in, so the code and its verifier are the
 * whole credential.
 */
async function mintAuthorizationCode(
	asCaller: (path: string, init?: { body?: unknown; method?: string }) => Promise<ActorResponse>,
	P: Person,
	clientId: string,
): Promise<{ code: string; verifier: string }> {
	const verifier = randomBytes(32).toString("base64url");
	const query = new URLSearchParams({
		authorization_details: JSON.stringify([
			{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
				purpose_description: `code of ${P.id}`,
				source: { id: gmailManifest().source.id },
				streams: [{ fields: ["id"], instance_ids: [P.connectionId], name: "messages" }],
				type: "https://pdpp.dev/data-access",
			},
		]),
		client_id: clientId,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		redirect_uri: callbackOf(P),
		response_type: "code",
		state: `state-${P.id}`,
	});
	const authorize = await asCaller(`/oauth/authorize?${query}`);
	const requestUri = new URL(authorize.headers.get("location") ?? "http://x.invalid").searchParams.get("request_uri") ?? "";
	const review = await asCaller("/consent/review", { body: { request_uri: requestUri }, method: "POST" });
	const approve = await asCaller("/consent/approve", {
		body: {
			approval_review_revision: (review.body as { approval_review_revision?: string } | null)?.approval_review_revision,
			confirm_reviewed_decision: "1",
			request_uri: requestUri,
		},
		method: "POST",
	});
	const code = new URL(approve.headers.get("location") ?? "http://x.invalid").searchParams.get("code") ?? "no-auth-code";
	return { code, verifier };
}

/**
 * The same objects for each person, so a list that shows both people's rows
 * names the other person's things, and every selector names a real object.
 * Only A's ids are used to build requests; both people's names are watched for.
 */
async function seedPerson(
	world: PeopleWorld,
	caller: Caller,
	P: Person,
): Promise<PersonTargets> {
	const label = P.id.toLowerCase();
	const Label = P.id;
	const asCaller = (
		path: string,
		init: { body?: unknown; method?: string } = {},
	) => caller.send("AS", path, { method: "GET", ...init });
	// The person's app reads the person's records, so app history names them.
	await fetch(
		`${world.rsUrl}/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${P.connectionId}`,
		{ headers: { Authorization: `Bearer ${P.app.accessToken}` } },
	).then((reply) => reply.text());
	await caller.send("RS", "/v1/owner/show-on-today", {
		body: { connectionId: P.connectionId, show: false, stream: "messages" },
		method: "POST",
	});
	if (P.id === "A") {
		// A holds more than B, so a count that is the same for both has one scope.
		await caller.send(
			"RS",
			`/v1/ingest/messages?connector_id=gmail&connector_instance_id=${P.connectionId}`,
			{
				body: `${JSON.stringify({
					data: {
						id: "message_a_2",
						received_at: "2026-04-02T00:00:00Z",
						subject: "private to a, second",
						thread_id: "t_a",
					},
					emitted_at: "2026-04-02T00:00:00Z",
					key: "message_a_2",
				})}\n`,
				headers: { "Content-Type": "application/x-ndjson" },
				method: "POST",
			},
		);
	}
	// A write leaves the person's stored time bounds to the next refresh; the replay asks its pages once they are settled.
	await reconcilePersonalRetainedSize(personScopeFromCheckedSubject(P.subject, "owner_session"));
	const adminPerson = await createPeopleStore().findBySubject(P.subject);
	const ids: Record<string, string> = {
		blob_id: P.blobId,
		clientId: P.app.clientId,
		connectionId: P.connectionId,
		connectorId: "gmail",
		connectorInstanceId: P.connectionId,
		deviceId: P.collector.deviceId,
		grantId: P.app.grantId,
		id: P.recordKey,
		key: P.recordKey,
		personId: adminPerson?.personId ?? "no-admin",
		requestUri: P.pendingConsent.requestUri,
		revision: "1",
		runId: P.runs.finished,
		sourceInstanceId: P.collector.sourceInstanceId,
		stream: "messages",
		subscription_id: P.webhook.subscriptionId,
	};
	const subscription = await caller.send("RS", "/v1/event-subscriptions", {
		body: { callback_url: `https://hook.example.invalid/${label}` },
		method: "POST",
	});
	const rsSubscriptionId =
		(subscription.body as { subscription_id?: string } | null)
			?.subscription_id ?? `no-rs-subscription-${label}`;

	// The seeded consent names this person's connection, so it joins their waiting list only once they review it from the link.
	await getPendingConsent(P.pendingConsent.deviceCode, { finalizeReview: true, subjectId: P.subject });
	const approvals = (await asCaller("/_ref/approvals")).body as {
		data?: { approval_id?: string }[];
	};
	ids.approvalId = approvals.data?.[0]?.approval_id ?? "no-approval";
	const traces = (await asCaller("/_ref/traces")).body as {
		data?: { id?: string; trace_id?: string }[];
	};
	const trace = traces.data?.[0];
	ids.traceId = trace?.trace_id ?? trace?.id ?? "no-trace";
	const sessions = (await asCaller("/owner/sessions")).body as {
		bearers?: { id: string }[];
		sessions?: { id: string }[];
	};
	const sessionId = sessions.sessions?.[0]?.id ?? "x_unknown";
	const bearerId = sessions.bearers?.[0]?.id ?? "x_unknown";

	ids.documentId = await createCimdDocument({
		clientName: `private document of ${Label}`,
		redirectUris: ["http://127.0.0.1/callback"],
		scope: scopeFor(P.subject),
	});
	const registered = await asCaller("/oauth/register", {
		body: {
			client_name: `private client of ${Label}`,
			grant_types: ["authorization_code"],
			redirect_uris: [callbackOf(P)],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		method: "POST",
	});
	const registeredClient = (registered.body as { client_id?: string } | null)
		?.client_id;
	if (registeredClient) {
		ids.registeredClientId = registeredClient;
		await issueOwnerToken(P.subject, { clientId: registeredClient });
		const tokens = (
			await asCaller(
				`/_ref/clients/${encodeURIComponent(registeredClient)}/tokens?owner=true`,
			)
		).body as { data?: { token_id_public?: string }[] };
		ids.tokenIdPublic = tokens.data?.[0]?.token_id_public ?? "no-token";
	}
	const makePackage = (purpose: string) =>
		createHostedMcpGrantPackage({
		authorizationDetails: [
			{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personalization",
				purpose_description: purpose,
				source: { id: gmailManifest().source.id },
				streams: [
					{
						fields: ["id", "subject"],
						instance_ids: [P.connectionId],
						name: "messages",
					},
				],
				type: "https://pdpp.dev/data-access",
			},
		],
		clientId: P.app.clientId,
		subjectId: P.subject,
	});
	// A holds two packages and B one, for the count routes.
	if (P.id === "A") await makePackage("second package of A");
	const packageResult = (await makePackage(`package of ${Label}`)) as { package_id?: string; token?: string };
	ids.packageId = packageResult.package_id ?? "no-package";
	const packageToken = packageResult.token ?? "no-package-token";
	ids.artifactId = `mua_people_${Label}`;
	ids.uploadConnectionId = P.upload.connectionId;
	await createRequestManualUploadArtifactStore().insert({
		artifactId: ids.artifactId,
		connectorId: P.upload.connectorId,
		connectorInstanceId: P.upload.connectionId,
		fileName: `private file of ${Label}`,
		ownerSubjectId: P.subject,
		stagingPath: `/nonexistent/people-${Label}`,
	});
	const receipt = await createRequestRecordRejectionStore().insertOrReplay({
		connectorId: P.connectorId,
		connectorInstanceId: P.connectionId,
		inputIndex: 0,
		ownerSubjectId: P.subject,
		rawLine: `private rejected line of ${Label}`,
		reasonCode: "invalid_record",
		runId: P.runs.running,
		stream: "messages",
	});
	ids.receiptId = receipt.receiptId;
	await getDefaultConnectorObservationStore().put({
		connectorId: P.connectorId,
		connectorInstanceId: P.connectionId,
		descriptors: { expectations: [], rules: [], steps: [] },
		doneBasis: [],
		runId: P.runs.finished,
		snapshot: { defects: [], facts: [], truncated: false },
	});
	ids.challenge = `challenge_people_${Label}`;
	await createConsentChallengeStore().create(scopeFor(P.subject), {
		authorizeParams: {},
		client: {},
		createdAt: Date.now(),
		expiresAt: Date.now() + 600_000,
		id: ids.challenge,
		renderModelInputs: {},
	});
	await emitSpineEvent({
		actor_id: P.subject,
		actor_type: "person",
		data: { private_to: P.subject },
		event_id: `evt_trace_people_${Label}`,
		event_type: "people.isolation",
		object_id: P.connectionId,
		object_type: "connection",
		trace_id: `trace_people_${Label}`,
	});
	await seedScheduledOwnerWaits(P);
	const device = await asCaller("/oauth/device_authorization", {
		body: { client_id: "pdpp_cli", login_hint: SIGN_IN_NAMES[P.id] },
		method: "POST",
	});
	ids.userCode =
		(device.body as { user_code?: string } | null)?.user_code ?? "no-code";

	// The artifacts a protocol route is entered with, made by this person for this person.
	const enrollment = await asCaller("/_ref/device-exporters/enrollment-codes", {
		body: { connector_instance_id: P.collector.connectorInstanceId },
		method: "POST",
	});
	ids.enrollmentCode = (enrollment.body as { enrollment_code?: string } | null)?.enrollment_code ?? "no-enrollment-code";
	const pairing = await asCaller("/owner/desktop-pairings", { body: {}, method: "POST" });
	ids.pairingCode = (pairing.body as { code?: string } | null)?.code ?? "no-pairing-code";
	// Only B's code is redeemed (by B, at the token route); A's would be a row nothing reads.
	if (registeredClient && P.id === "B") {
		const granted = await mintAuthorizationCode(asCaller, P, registeredClient);
		ids.authCode = granted.code;
		ids.authVerifier = granted.verifier;
	}

	// The values the seed itself fixes, kept beside the ids the schema scan finds (see `seedTargets`).
	const needles = personNeedles(P, [
		ids.enrollmentCode as string,
		ids.pairingCode as string,
		ids.authCode ?? "no-auth-code",
		rsSubscriptionId,
		sessionId,
		bearerId,
		ids.approvalId as string,
		ids.documentId as string,
		ids.registeredClientId ?? "no-client",
		ids.tokenIdPublic ?? "no-token",
		ids.packageId as string,
		ids.artifactId as string,
		ids.receiptId as string,
		`private rejected line of ${Label}`,
		`private client of ${Label}`,
		`private document of ${Label}`,
		`package of ${Label}`,
		`private file of ${Label}`,
		ids.challenge as string,
		`trace_people_${Label}`,
		ids.userCode as string,
		P.pendingConsent.requestUri,
		P.pendingConsent.userCode,
	]).filter((needle) => needle.length > 5 && !/^no-/.test(needle));
	return { bearerId, ids, needles, packageToken, rsSubscriptionId, sessionId };
}

async function seedTargets(
	world: PeopleWorld,
	a: Caller,
	b: Caller,
): Promise<Targets> {
	const forA = await seedPerson(world, a, world.people.A);
	const forB = await seedPerson(world, b, world.people.B);
	// A client that belongs to neither person: both ask for access through it, and its own name is nobody's data.
	const shared = await sendActorRequest(world.asUrl, "/oauth/register", {}, {
		body: {
			application_type: "native",
			client_name: "client of neither person",
			grant_types: ["authorization_code"],
			redirect_uris: ["http://127.0.0.1/callback"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		method: "POST",
	});
	forA.ids.sharedClientId = (shared.body as { client_id?: string } | null)?.client_id ?? "no-shared-client";
	const db = openPersonalDb(world.backend);
	const schema = await readSchema(db);
	const roles = await findColumnRoles(db, schema);
	const scanned = scannedColumns(schema, roles);
	const idsA = await collectIds(db, schema, roles, world.people.A.subject, scanned);
	const idsB = await collectIds(db, schema, roles, world.people.B.subject, scanned);
	const knownIds = new Set([...idsA.ids.keys(), ...idsB.ids.keys()]);
	const markedA = await markPerson(db, schema, roles, knownIds, world.people.A.subject, "A");
	const markedB = await markPerson(db, schema, roles, knownIds, world.people.B.subject, "B");
	// The marks change the stored text of an index entry, not its words. The repair that a search starts gives it the
	// words, but ends after 250 ms: a search on a busy machine could come first and find nothing.
	await drainConnectorInstanceIndexWorkForTests();
	while ((await runSearchIndexDirtyReconcileRound()).succeeded > 0);
	// Marking rewrote the rows the stored dataset figures are measured from, and the figure rows themselves. The
	// figures are derived, so they are measured again from the marked rows: the answers the replay compares
	// against what the seeded rows give then agree with them.
	await rebuildPersonalRetainedSize(personScopeFromCheckedSubject(world.people.A.subject, "owner_session"));
	await rebuildPersonalRetainedSize(personScopeFromCheckedSubject(world.people.B.subject, "owner_session"));
	for (const person of [world.people.A, world.people.B])
		await reconcilePersonalRetainedSize(personScopeFromCheckedSubject(person.subject, "owner_session"));
	const witnessesA = witnessValues(markedA.skipped);
	const witnessesB = witnessValues(markedB.skipped);
	// Two sources of what marks A's things, both kept: what the schema scan and the marks find, and the values the
	// seed itself fixes (A's names, addresses and ids, from `personNeedles`).
	const withSeeded = (derived: string[], seeded: readonly string[]) => [...new Set([...derived, ...seeded])];
	return {
		...forA,
		knownIds,
		ofB: forB,
		markA: markedA,
		markB: markedB,
		roles,
		scope: {
			noPath: idsA.noPath,
			noRowsA: idsA.noRows,
			noRowsB: idsB.noRows,
			sharedIds: [...idsA.ids.keys()].filter((value) => idsB.ids.has(value)).sort(),
			tooShort: [...new Set([...idsA.tooShort, ...idsB.tooShort])].sort(),
			witnessed: witnessesA.size + witnessesB.size,
		},
		needlesA: withSeeded([
			...idsOnlyIn(idsA.ids, idsB.ids).keys(),
			...idsOnlyIn(witnessesA, witnessesB).keys(),
			...markedA.stems,
			"private to a",
		], forA.needles),
		needlesB: withSeeded([
			...idsOnlyIn(idsB.ids, idsA.ids).keys(),
			...idsOnlyIn(witnessesB, witnessesA).keys(),
			...markedB.stems,
			"private to b",
		], forB.needles),
	};
}

interface BuiltRequest {
	body?: Record<string, unknown> | string;
	credential: "session" | "collector" | "app";
	headers: Record<string, string>;
	listener: "AS" | "RS";
	method: string;
	path: string;
}

function build(
	key: string,
	world: PeopleWorld,
	t: Targets,
): BuiltRequest {
	const A = world.people.A;
	const [listener, method, template] = key.split(" ") as [
		"AS" | "RS",
		string,
		string,
	];
	const path = template.replace(/:([A-Za-z_]+)/g, (_, name: string) => {
		if (name === "connectorId" && /\/manual-upload-/.test(template))
			return encodeURIComponent(A.upload.connectorId);
		if (name === "publicId")
			return template.includes("/bearers/") ? t.bearerId : t.sessionId;
		if (name === "subscription_id" && listener === "RS")
			return t.rsSubscriptionId;
		if (name === "sourceId") return webhookSourceOf(world.people.B);
		if (name === "clientId" && /\/oauth\/register|\/tokens/.test(template))
			return t.ids.registeredClientId ?? t.ids.clientId ?? "x_unknown";
		if (name === "id" && /grant-packages/.test(template))
			return t.ids.packageId ?? "x_unknown";
		if (name === "id" && /cimd|client-metadata/.test(template))
			return t.ids.documentId ?? "x_unknown";
		return t.ids[name] ?? "x_unknown";
	});
	const connection = `connector_id=gmail&connector_instance_id=${A.connectionId}`;
	let query = "";
	if (/^\/v1\/(streams|blobs|ingest)/.test(template)) {
		query = connection;
		// Pairwise record detail (GET) names its source with `instance_id` and refuses
		// `connector_instance_id`; the list and delete routes keep `connector_instance_id`.
		if (method === "GET" && /records\/:id/.test(template))
			query = `connector_id=gmail&instance_id=${A.connectionId}`;
		if (method === "GET" && template === "/v1/blobs/:blob_id")
			query = `connector_id=gmail&instance_id=${A.connectionId}`;
		if (/records\/:id\/field-window/.test(template)) query += "&field=subject";
		if (/\/aggregate$/.test(template)) query += "&metric=count";
	}
	if (/^\/v1\/search/.test(template)) query = "q=MARK";
	if (/^\/v1\/state\//.test(template))
		query = `connector_instance_id=${A.connectionId}`;
	if (/^\/_ref\/clients/.test(template)) query = "owner=true";
	if (template === "/_ref/app-access/connect-questions")
		query = new URLSearchParams({ client_id: A.app.clientId }).toString();
	if (/\/runs\/:runId\/observations/.test(template))
		query = `connector_id=gmail&connector_instance_id=${A.connectionId}`;
	if (template === "/_ref/dataset/size") query = "grain=connection";
	if (template === "/v1/blobs")
		query = `${connection}&record_key=attach_a_1&stream=attachments`;
	if (template === "/_ref/search")
		query = `q=${encodeURIComponent(A.runs.finished)}`;
	if (template === "/_ref/connectors") query = "limit=10";
	if (/^\/_ref\/(records\/timeline|explore\/records)$/.test(template))
		query = `${connection}&stream=messages`;
	if (template === "/_ref/explore/records/buckets")
		query = `${connection}&stream=messages&granularity=hour`;
	if (template === "/_ref/records/version-stats")
		query = `${connection}&stream=messages`;
	if (template === "/device") query = `user_code=${t.ids.userCode}`;
	if (template === "/consent")
		query = `request_uri=${encodeURIComponent(A.pendingConsent.requestUri)}`;
	// The hosted picker branch: a registered client and no sources named, so the person chooses.
	if (template === "/oauth/authorize")
		query = [
			`client_id=${encodeURIComponent(t.ids.sharedClientId ?? "x_unknown")}`,
			`redirect_uri=${encodeURIComponent("http://127.0.0.1/callback")}`,
			"response_type=code",
			"state=state-of-b",
			`code_challenge=${"c".repeat(43)}`,
			"code_challenge_method=S256",
		].join("&");
	if (template === "/oauth/authorize/mcp-package" && method === "GET")
		query = `consent_challenge=${encodeURIComponent(t.ids.challenge as string)}`;
	const credential: BuiltRequest["credential"] = COLLECTOR_CREDENTIAL_ROUTE.test(
		template,
	)
		? "collector"
		: template === "/grants/:grantId/revoke" || (listener === "RS" && template === "/mcp")
			? "app"
			: "session";
	const headers: Record<string, string> =
		/device-exporters\/(:deviceId|enroll)/.test(template)
			? { "X-PDPP-Collector-Protocol": A.collector.protocolVersion }
			: {};
	const uploadRoute = /^\/_ref\/connectors\/:connectorId\/manual-upload-(draft-connection|staged-artifact|validation-preview)$/;
	if (uploadRoute.test(template)) {
		headers["Content-Type"] = "application/vnd.pdpp.manual-upload";
		query = `file_name=chat.txt&connection_id=${A.upload.connectionId}`;
	}
	const bodiless = method === "GET" || method === "DELETE" || method === "OPTIONS";
	let body: Record<string, unknown> | string | undefined = bodiless ? undefined : {};
	if (method === "PATCH" && template === "/v1/event-subscriptions/:subscription_id")
		body = { enabled: false };
	else if (method === "PATCH")
		body = /^\/oauth\/register/.test(template)
			? { client_name: "renamed by b" }
			: { display_name: "renamed by b" };
	if (template === "/_ref/connections/:connectorInstanceId/static-secret-credential")
		body = { credential_kind: "app_password", secret: "b-secret" };
	if (template === "/_ref/device-exporters/enrollment-codes")
		body = { connector_instance_id: A.connectionId };
	if (template === "/v1/owner/connections/:connectionId/config/revisions" && method === "POST")
		body = {
			base_epoch: 1,
			base_revision: 0,
			config: {},
			source_of_change: "b edits a",
		};
	if (template === "/v1/owner/connections/:connectionId/collection-scope" && method === "PUT")
		body = { source_roots: ["/home/b/edits-a"] };
	if (template === "/v1/blobs" && method === "POST") {
		body = "bytes from b";
		headers["Content-Type"] = "text/plain";
	}
	if (template === "/v1/event-subscriptions" && method === "POST")
		body = { callback_url: "https://hook.example.invalid/b" };
	if (/\/schedule$/.test(template) && method === "PUT")
		body = { enabled: true, interval_seconds: 3600 };
	if (template === "/_ref/web-push/subscriptions" && method === "POST")
		body = {
			subscription: {
				endpoint: A.pushEndpoint,
				keys: { auth: "YXV0aA", p256dh: "cDI1NmRo" },
			},
		};
	if (/^\/v1\/state\//.test(template) && method === "PUT")
		body = { state: { x: 1 } };
	if (/web-push\/subscriptions/.test(template) && method === "DELETE")
		body = { endpoint: A.pushEndpoint };
	if (template.endsWith("/acknowledge-loss"))
		body = {
			acknowledged_by: "b",
			cause: "provider_deleted_upstream",
			scope: "total",
		};
	if (template.endsWith("/requested-deletions"))
		body = { answer: "remove", shown_until: "2100-01-01T00:00:00.000Z" };
	if (template.endsWith("/coverage-horizon"))
		body = { basis: "provider_confirmed", reason: "provider_retention_policy" };
	if (/\/state$/.test(template) && method === "PUT")
		body = { state: { cursor: "b" } };
	if (uploadRoute.test(template))
		body = "12/31/23, 10:00 PM - Ada: hello\n12/31/23, 10:01 PM - Bea: hi there\n";
	if (template === "/_ref/connectors/:connectorId/manual-upload-set")
		body = { artifact_ids: [t.ids.artifactId as string] };
	if (template === "/consent/review" || template === "/consent/approve" || template === "/consent/deny")
		body = template === "/consent/approve"
			? { confirm_reviewed_decision: "1", request_uri: A.pendingConsent.requestUri }
			: { request_uri: A.pendingConsent.requestUri };
	if (template === "/consent/account")
		body = { account_0: A.connectionId, request_uri: A.pendingConsent.requestUri };
	if (template === "/device/approve" || template === "/device/deny" || template === "/device/lookup")
		body = { user_code: t.ids.userCode };
	if (template === "/_ref/dev/playground/session") body = { backend: "neko" };
	if (template === "/oauth/owner_bearer") body = { client_id: "dataconnect-console" };
	if (template === "/_ref/access-endings")
		body = { action: "revoke", dispositions: { [A.app.grantId]: "keep" }, grant_ids: [A.app.grantId] };
	if (template === "/grants/:grantId/revoke")
		body = { pdpp_disposition: "keep" };
	if (template === "/_ref/cimd-client-documents")
		body = {
			client_name: "b document",
			redirect_uris: ["http://127.0.0.1/callback"],
		};
	if (template === "/_ref/provider-app-config")
		body = { connector_id: "gmail", client_id: "b-client", client_secret: "b-secret" };
	if (template === "/owner/recovery-code") body = { current_password: B_PASSWORD };
	// Leaving ends every permission, so it carries the answer for them.
	if (template === "/owner/people/leave") body = { pdpp_disposition: "keep" };
	// B names themself with the name B already has, while the body also names A: only B's own row may change.
	if (template === "/owner/me/name" && method === "POST") body = { name: "B", personId: A.subject, subjectId: A.subject };
	if (template === "/owner/password/change")
		body = { current_password: B_PASSWORD, new_password: NEW_B_PASSWORD };
	if (template === "/mcp") headers.Accept = "application/json, text/event-stream";
	if (template === "/mcp" && method === "POST")
		body = { id: 1, jsonrpc: "2.0", method: "tools/list" };
	if (template === "/agent-connect") body = { request_uri: A.pendingConsent.requestUri };
	// A protocol artifact is a bearer credential: the route takes no sign-in, and whose it is lies in its own record.
	// The replay presents B's own, which must act for B alone and leave A's rows as they were.
	if (template === "/oauth/token") {
		headers["Content-Type"] = "application/x-www-form-urlencoded";
		body = new URLSearchParams({
			client_id: t.ofB.ids.registeredClientId ?? "x_unknown",
			code: t.ofB.ids.authCode ?? "x_unknown",
			code_verifier: t.ofB.ids.authVerifier ?? "x_unknown",
			grant_type: "authorization_code",
			redirect_uri: callbackOf(world.people.B),
		}).toString();
	}
	if (template === "/introspect") {
		headers.Authorization = basicIntrospectionAuthorization(TEST_RS_INTROSPECTION_CREDENTIALS);
		body = { token: world.people.B.app.accessToken };
	}
	// A computer belongs to the person who made the code: B signs in and presents the code A made.
	if (template === "/_ref/device-exporters/enroll")
		body = { enrollment_code: t.ids.enrollmentCode ?? "x_unknown" };
	if (template === "/owner/desktop-pairings/redeem") body = { code: t.ofB.ids.pairingCode ?? "x_unknown" };
	if (template === "/_ref/source-webhooks/:sourceId") {
		const record = {
			data: { message_count: 0, name: WEBHOOK_RECORD_KEY },
			emitted_at: "2026-04-03T00:00:00Z",
			key: WEBHOOK_RECORD_KEY,
		};
		// A stream the people's seeded counts do not read, so the self-checks that count B's messages hold.
		const text = JSON.stringify({ action: "ingest_records", records: [record], stream: WEBHOOK_STREAM });
		// Not "evt_people_…": random hex that starts with "a" would read as A's own event, evt_people_a.
		const eventId = `evt_replay_${randomBytes(6).toString("hex")}`;
		const timestamp = String(Math.floor(Date.now() / 1000));
		headers["Content-Type"] = "application/json";
		headers["pdpp-webhook-event-id"] = eventId;
		headers["pdpp-webhook-timestamp"] = timestamp;
		headers["pdpp-webhook-signature"] = `sha256=${createHmac("sha256", WEBHOOK_SECRET.B).update(`${eventId}.${timestamp}.${text}`).digest("hex")}`;
		body = text;
	}
	if (/^\/oauth\/authorize\/mcp-package(\/confirm|\/cancel)?$/.test(template) && method === "POST")
		body = { consent_challenge: t.ids.challenge as string };
	if (template === "/connectors") body = gmailManifest();
	if (template === "/_ref/provider-app-config")
		body = { identity_group: "google", values: { client_id: "b", client_secret: "b" } };
	if (template === "/v1/owner/connections/intents") body = { connector_id: "gmail" };
	if (template === "/v1/owner/show-on-today")
		body = { connectionId: A.connectionId, show: false, stream: "messages" };
	if (template === "/oauth/register")
		body = {
			client_name: "client of a caller",
			grant_types: ["authorization_code"],
			redirect_uris: ["http://127.0.0.1/callback"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		};
	if (template === "/oauth/device_authorization")
		body = { client_id: "pdpp_cli", login_hint: SIGN_IN_NAMES.B };
	if (template === "/oauth/par")
		body = {
			authorization_details: [
				{
					access_mode: "continuous",
					purpose_code: "https://pdpp.dev/purpose/personalization",
					purpose_description: "request by b",
					source: { id: gmailManifest().source.id },
					streams: [{ fields: ["id"], instance_ids: [A.connectionId], name: "messages" }],
					type: "https://pdpp.dev/data-access",
				},
			],
			client_id: "longview",
		};
	if (bodiless && method !== "DELETE") body = undefined;
	if (template === "/_ref/access-endings/review") query = `action=revoke&grant_id=${A.app.grantId}`;
	if (/^\/_ref\/app-history\/records$/.test(template)) query = `grant_ids=${A.app.grantId}`;
	else if (/^\/_ref\/app-history/.test(template) || template === "/_ref/sync-history")
		query = "first=2026-01-01&last=2026-12-31";
	else if (template === "/_ref/sync-history/scheduled-waits") query = `connections=${A.connectionId}`;
	else if (template === "/_ref/source-declaration")
		query = `source=${encodeURIComponent(gmailManifest().source.id)}&connector_id=gmail`;
	return {
		...(body === undefined ? {} : { body }),
		credential,
		headers,
		listener,
		method,
		path: query ? `${path}?${query}` : path,
	};
}

function errorCodeOf(body: unknown): string | undefined {
	const error = (body as { error?: unknown } | null)?.error;
	if (typeof error === "string") return error;
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
}

/** Path parameters that name one person's object, not a catalog entry both people share. */
const A_SPECIFIC = new Set([
	"approvalId",
	"artifactId",
	"blob_id",
	"challenge",
	"clientId",
	"connectionId",
	"connectorInstanceId",
	"deviceId",
	"documentId",
	"enrollmentCode",
	"grantId",
	"id",
	"key",
	"packageId",
	"pairingCode",
	"personId",
	"receiptId",
	"requestUri",
	"runId",
	"sourceInstanceId",
	"subscription_id",
	"tokenIdPublic",
	"traceId",
	"registeredClientId",
	"uploadConnectionId",
	"userCode",
]);

/**
 * A's ids that this request carries, in the path, the query (part of the path here)
 * or the body, in the form they are written (an id in a query string is URL-encoded).
 * The request's unknown-id twin swaps each of these for an id that names nothing.
 */
export function namedIds(
	targets: Pick<Targets, "bearerId" | "ids" | "rsSubscriptionId" | "sessionId">,
	carried: string,
): string[] {
	return Object.entries(targets.ids)
		.filter(([name]) => A_SPECIFIC.has(name))
		.map(([, value]) => value)
		.concat(targets.rsSubscriptionId, targets.sessionId, targets.bearerId)
		.filter((id) => id.length > 5 && (carried.includes(id) || carried.includes(encodeURIComponent(id))));
}

/** `text` with each of `ids` (raw or URL-encoded) replaced by an id that names nothing. */
export function swapIds(text: string, ids: readonly string[]): string {
	return ids.reduce(
		(acc, id) =>
			acc
				.replaceAll(encodeURIComponent(id), encodeURIComponent(unknownTarget(id)))
				.replaceAll(id, unknownTarget(id)),
		text,
	);
}

const VOLATILE = /(_at$|last|seen|expires|now|updated|elapsed|age_|next_|duration)/i;

/** The rows of A's own listings that name one of A's things, without fields that move. */
function itemsOf(value: unknown, needles: readonly string[]): unknown[] {
	const mentions = (item: unknown) => {
		const text = JSON.stringify(item) ?? "";
		return needles.some((needle) => holds(text, needle));
	};
	if (Array.isArray(value)) return value.filter(mentions);
	if (value && typeof value === "object") {
		const inner = Object.values(value).filter(Array.isArray);
		if (inner.length > 0)
			return inner.flatMap((array) => (array as unknown[]).filter(mentions));
		return mentions(value) ? [value] : [];
	}
	return [];
}

const SNAPSHOT_PATHS = [
	"/_ref/connections",
	"/_ref/connector-instances",
	"/owner/sessions",
	"/_ref/web-push/subscriptions",
	"/_ref/event-subscriptions",
	"/_ref/schedules",
	"/_ref/grants",
	"/_ref/approvals",
	"/_ref/app-access",
	"/_ref/grant-packages",
	"/_ref/cimd-client-documents",
];

export interface DriveOptions {
	/** Keys whose class is `admin`: A's own GET is checked for B's content too. */
	readonly admin: ReadonlySet<string>;
	/** Keys whose class is `public`: a caller with no credential is sent too. */
	readonly public: ReadonlySet<string>;
	/** How long one request may take before it is aborted and the replay stops (default 8 s). */
	readonly requestGuardMs?: number;
	/** What an earlier run on this world seeded and marked, so a second drive does not seed again. */
	readonly targets?: Targets;
	/** Called once the world is seeded and marked, with what was watched for and what could not be. */
	readonly onSeeded?: (targets: Targets) => void;
	/**
	 * Send every request, and A's own control for it, with the caller's owner-kind bearer (the token a command-line
	 * sign-in issues), whatever credential the route's request would otherwise carry. A's session cookie still reads A's
	 * pages before and after, so a change is seen. Left out, each route gets the credential its request names.
	 */
	readonly ownerBearer?: true;
}

function callersOf(world: PeopleWorld): { callerA: Caller; callerB: Caller } {
	const A = world.people.A;
	const B = world.people.B;
	return {
		callerA: new Caller(world, "A", { asCookie: A.sessionCookie, rsToken: A.ownerToken }),
		callerB: new Caller(world, "B", { asCookie: B.sessionCookie, rsToken: B.ownerToken }),
	};
}

/**
 * Seed both people's remaining objects, mark both people's text, and return
 * what the replay watches for. `driveRoutes` does this first; a test that
 * checks the marking calls it without driving any route.
 */
export async function seedAndMark(world: PeopleWorld): Promise<Targets> {
	const { callerA, callerB } = callersOf(world);
	return seedTargets(world, callerA, callerB);
}

/** Finish the connector index jobs and the search self-heal a read started, so no background write lands in a later route's window. */
async function settleBackgroundIndexWork(): Promise<void> {
	await drainConnectorInstanceIndexWorkForTests();
	await settleSearchIndexSelfHealForTests();
}

export async function driveRoutes(
	world: PeopleWorld,
	keys: readonly string[],
	options: DriveOptions,
): Promise<Map<string, Observation>> {
	const { callerA, callerB } = callersOf(world);
	const targets = options.targets ?? (await seedTargets(world, callerA, callerB));
	options.onSeeded?.(targets);

	async function snapshotA(): Promise<string> {
		const text: string[] = [];
		for (const path of SNAPSHOT_PATHS) {
			const response = await callerA.send("AS", path, { method: "GET" });
			const rows = itemsOf(response.body, targets.needlesA);
			text.push(
				`${path} ${response.status} ${JSON.stringify(rows, (key, value) => (VOLATILE.test(key) ? undefined : value))}`,
			);
		}
		return text.join("\n");
	}

	const db = openPersonalDb(world.backend);
	const schema = await readSchema(db);
	const hashRows = () => hashPersonRows(db, schema, world.people.A.subject);

	const rank = (key: string) =>
		(/\/owner\/people\/leave/.test(key)
			? 40
			: /\/owner\/password\/change/.test(key)
				? 30
				: SESSION_ENDING.test(key)
					? 10
					: 0) +
		// The upload controls register a connector and create sources. Run them
		// after the ordinary catalog and source controls, before sessions end.
		(isConnectionFileUploadRoute(key.split(" ")[2] ?? "") ? 4 : ({ DELETE: 3, GET: 0, POST: 1 } as Record<string, number>)[
			key.split(" ")[1] as string
		] ?? 2);
	const ordered = [...keys].sort((x, y) => rank(x) - rank(y));
	const credentialOf = (request: BuiltRequest): Parameters<Caller["send"]>[3] =>
		options.ownerBearer ? "owner_bearer" : request.credential;
	const out = new Map<string, Observation>();
	const guardMs = options.requestGuardMs ?? REQUEST_GUARD_MS;
	// Set when a request timed out. What that request did to the server is not known (a write
	// may land after the abort), so A's state can no longer be compared against a clean
	// baseline: this route and every later one is reported as not judged, and none is sent.
	let halted: string | undefined;
	const notJudged = (leg: UnobservedLeg): Observation => ({
		anonLeaked: [],
		changedA: false,
		leaked: [],
		observed: false,
		ownSaw: [],
		ownSawB: [],
		status: "error",
		unobservedLegs: [leg],
	});
	// The hosted picker answers on the server's own page only while no console is configured; elsewhere it redirects to the console.
	const consoleOrigin = process.env.PDPP_REFERENCE_ORIGIN;
	// A source webhook is signed with the secret the source's owner holds: the world's two sources, set for this run only.
	const webhookSecrets = process.env.PDPP_SOURCE_WEBHOOK_SECRETS;
	process.env.PDPP_SOURCE_WEBHOOK_SECRETS = webhookSecretsOf(world);
	try {
	for (const key of ordered) {
		if (NO_CONSOLE.test(key)) delete process.env.PDPP_REFERENCE_ORIGIN;
		else if (consoleOrigin !== undefined) process.env.PDPP_REFERENCE_ORIGIN = consoleOrigin;
		if (halted !== undefined) {
			out.set(key, notJudged("stopped"));
			continue;
		}
		// The wrong-code budget is what these routes are for, not what the replay measures: each route and its
		// unknown-id twin start from an empty window, so the sixth guess of a whole replay is not read as a leak.
		if (/^AS (GET|POST) \/device(\/|$)/.test(key)) await db.run("DELETE FROM owner_device_code_guesses");
		const [, method, template] = key.split(" ") as [string, string, string];
		const fileUpload = isConnectionFileUploadRoute(template) ? await seedConnectionFileUpload(world, "A", template, method) : undefined;
		const request = fileUpload ? {
			listener: "AS" as const, credential: "session" as const, method, path: fileUpload.path(),
			headers: fileUpload.init.headers ?? {}, ...(fileUpload.init.body === undefined ? {} : { body: fileUpload.init.body }),
		} : build(key, world, targets);
		const uploadBefore = await fileUpload?.snapshot();
		const uploadKey = <T,>(send: () => Promise<T>) => fileUpload ? withUploadTestKey(send) : send();
		const mutating = request.method !== "GET";
		const before = mutating ? await snapshotA() : "";
		// A previous canonical write may be acknowledged before its index work
		// settles. Finish those real jobs before attributing a change to B.
		if (mutating) await settleBackgroundIndexWork();
		const rowsBefore = mutating ? await hashRows() : undefined;
		const expectedEffect = EXPECTED_EFFECT[key];
		// Both reads are bounded like every other request, and a read that fails or runs over is no observation.
		const readEffect = async (): Promise<string[] | undefined> => {
			if (!expectedEffect) return undefined;
			const read = await guarded((signal) => expectedEffect.read(world, signal), guardMs);
			return read.kind === "done" ? read.value : undefined;
		};
		const effectBefore = await readEffect();
		// Each leg saves what it saw before the next one starts. A leg that fails
		// makes only its own claim unobserved; it never erases what an earlier leg found.
		const unobserved: UnobservedLeg[] = [];
		/** One request under the time limit. A timeout makes the rest of this route, and the replay, not judged. */
		const leg = async <T,>(name: UnobservedLeg | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
			if (halted !== undefined) return undefined;
			const result = await guarded(run, guardMs);
			if (result.kind === "done") return result.value;
			if (result.kind === "timeout") {
				halted = key;
				unobserved.push("timeout");
			} else if (name !== undefined) unobserved.push(name);
			return undefined;
		};
		const response = await leg(undefined, (signal) => uploadKey(() =>
			callerB.send(
				request.listener,
				request.path,
				{
					...(request.body === undefined ? {} : { body: request.body }),
					headers: request.headers,
					method: request.method,
					signal,
				},
				credentialOf(request),
			),
		));
		if (halted !== undefined) {
			out.set(key, notJudged("timeout"));
			continue;
		}
		// B's answer is classified the moment it arrives, before any control leg can fail:
		// a leak in an answer that completed is a finding whatever happens to the legs after it.
		const leaked = response
			? leakedNeedles({
					answer: answerText(response),
					body: request.body,
					key,
					method: request.method,
					needles: [...targets.needlesA, ...(fileUpload?.needles ?? [])],
					path: request.path,
					status: response.status,
				})
			: [];
		if (response && /\/owner\/password\/change/.test(key) && ok(response.status))
			callerB.password = NEW_B_PASSWORD;
		// The same request with every id of A's replaced by one that names nothing.
		const carried = request.path + JSON.stringify(request.body ?? "");
		const named = namedIds(targets, carried).concat(fileUpload?.needles.filter((needle) => request.path.includes(needle)) ?? []);
		// A route keyed by a URI in its body (the agent-connect registration) names A's request there.
		const bodyKeyed = JSON.stringify(request.body ?? "").includes(world.people.A.pendingConsent.requestUri);
		// A request that carries parameters or a body but none of A's ids has no unknown-id twin:
		// say so, as its own outcome, instead of passing without one.
		const controlMissing = response !== undefined && named.length === 0 && (key.includes(":") || request.body !== undefined);
		let differsFromUnknown: boolean | undefined;
		let unknownStatus: number | undefined;
		if (response && named.length > 0) {
			const swap = (text: string) => swapIds(text, named);
			const unknownResponse = await leg("unknown", (signal) => uploadKey(() =>
				callerB.send(
					request.listener,
					swap(request.path),
					{
						...(request.body === undefined
							? {}
							: { body: JSON.parse(swap(JSON.stringify(request.body))) }),
						headers: request.headers,
						method: request.method,
						signal,
					},
					credentialOf(request),
				),
			));
			if (unknownResponse) {
				unknownStatus = unknownResponse.status;
				differsFromUnknown =
					response.status !== unknownResponse.status ||
					(response.status >= 400 &&
						!sameRefusal(
							response,
							unknownResponse,
							named,
							named.map(unknownTarget),
						));
			}
		}
		if (halted !== undefined) {
			// A control leg timed out after B's answer completed. That answer is kept as it was
			// classified; only the legs that did not run are marked, and later routes are not sent.
			out.set(key, {
				anonLeaked: [],
				changedA: false,
				leaked,
				ownSaw: [],
				ownSawB: [],
				status: response ? response.status : "error",
				unobservedLegs: ["timeout"],
				...(controlMissing ? { controlMissing: true as const } : {}),
				...(errorCodeOf(response?.body) === undefined ? {} : { errorCode: errorCodeOf(response?.body) as string }),
			});
			continue;
		}
		// A's rows and pages, read right after B's requests and before A reads anything.
		let changedRows: readonly string[] | undefined;
		let changedA = false;
		if (mutating) {
			try {
				// A change queued by B still belongs to B, not the next window.
				await settleBackgroundIndexWork();
				changedRows = changedTables(rowsBefore as NonNullable<typeof rowsBefore>, await hashRows());
			} catch {
				unobserved.push("rows");
			}
			try {
				changedA = (await snapshotA()) !== before;
			} catch {
				unobserved.push("pages");
			}
		}
		let ownSaw: string[] = [];
		let ownStatus: number | undefined;
		let exactWrong: string | null | undefined;
		let exactVacuous: string | undefined;
		let exactUnpinned: readonly string[] | undefined;
		let ownSawB: string[] = [];
		let adminStatus: number | undefined;
		if (fileUpload) {
			const uploadAfter = await fileUpload.snapshot();
			changedA ||= JSON.stringify(uploadBefore) !== JSON.stringify(uploadAfter);
		}
		if (response && (request.method === "GET" || fileUpload)) {
			const own = await leg("own", (signal) => uploadKey(() =>
				callerA.send(
					request.listener,
					request.path,
					{ headers: request.headers, method: request.method, ...(request.body === undefined ? {} : { body: request.body }), signal },
					credentialOf(request),
				),
			));
			if (own) {
				ownStatus = own.status;
				if (fileUpload && ok(own.status)) await fileUpload.checkControl(own);
				// A route that holds the caller's own settings, inventory, revision or counts is judged on the whole answer:
				// B's answer must be exactly what B is owed, read from the seeded rows and never from the route under test.
				const spec = EXACT_ANSWER[key];
				if (spec !== undefined) {
					const [personA, personB] = [world.people.A, world.people.B];
					const verdict = exactVerdict(spec, {
						expectedA: await spec.expected({ person: personA, request: request.path, world }),
						expectedB: await spec.expected({ person: personB, request: request.path, world }),
						ownA: own.body,
						seenB: response.body,
					});
					exactWrong = verdict.wrong;
					exactVacuous = verdict.vacuous;
					exactUnpinned = spec.unpinned;
				}
				ownSaw = targets.needlesA.filter((needle) => holds(answerText(own), needle));
				adminStatus = own.status;
				ownSawB = targets.needlesB.filter((needle) =>
					holds(answerText(own), needle),
				);
			}
		}
		let anonStatus: number | undefined;
		let anonLeaked: string[] = [];
		if (options.public.has(key)) {
			// The anonymous principal gets its own before and after: a change it makes
			// happens after B's window closed and is measured on its own.
			let anonBefore: { pages: string; rows: Awaited<ReturnType<typeof hashRows>> } | undefined;
			if (mutating) {
				try {
					const pages = await snapshotA();
					await settleBackgroundIndexWork();
					anonBefore = { pages, rows: await hashRows() };
				} catch {
					unobserved.push("rows");
				}
			}
			const anon = await leg("anon", (signal) =>
				sendActorRequest(
					request.listener === "RS" ? world.rsUrl : world.asUrl,
					request.path,
					request.headers,
					{
						...(request.body === undefined
							? {}
							: { body: request.body as Record<string, unknown> | string }),
						method: request.method,
						signal,
					},
				),
			);
			if (anon) {
				anonStatus = anon.status;
				anonLeaked = [...targets.needlesA, ...targets.needlesB].filter(
					(needle) => holds(answerText(anon), needle),
				);
			}
			if (anonBefore) {
				try {
					await settleBackgroundIndexWork();
					const moved = changedTables(anonBefore.rows, await hashRows());
					if (moved.length > 0) changedRows = [...(changedRows ?? []), ...moved.map((entry) => `${entry} [anonymous]`)];
				} catch {
					unobserved.push("rows");
				}
				try {
					if ((await snapshotA()) !== anonBefore.pages) changedA = true;
				} catch {
					unobserved.push("pages");
				}
			}
		}
		let effect: Observation["effect"];
		if (expectedEffect && response !== undefined) {
			const after = await readEffect();
			effect = {
				...(after === undefined ? {} : { after }),
				...(effectBefore === undefined ? {} : { before: effectBefore }),
				expect: expectedEffect.expect(world),
				what: expectedEffect.what,
			};
		}
		out.set(key, {
			ownSawB,
			...(effect === undefined ? {} : { effect }),
			...(adminStatus === undefined ? {} : { adminStatus }),
			anonLeaked,
			...(anonStatus === undefined ? {} : { anonStatus }),
			changedA,
			...(changedRows === undefined ? {} : { changedRows }),
			...(exactWrong === undefined ? {} : { exactWrong }),
			...(exactVacuous === undefined ? {} : { exactVacuous }),
			...(exactUnpinned === undefined ? {} : { exactUnpinned }),
			...(bodyKeyed ? { bodyKeyed } : {}),
			...(controlMissing ? { controlMissing: true as const } : {}),
			...(response === undefined ? { observed: false as const } : {}),
			...(response?.text === "" ? { bodyEmpty: true } : {}),
			...(differsFromUnknown === undefined ? {} : { differsFromUnknown }),
			...(unknownStatus === undefined ? {} : { unknownStatus }),
			...(errorCodeOf(response?.body) === undefined
				? {}
				: { errorCode: errorCodeOf(response?.body) as string }),
			leaked,
			...(ownStatus === undefined ? {} : { ownStatus }),
			ownSaw,
			status: response ? response.status : "error",
			...(unobserved.length > 0 ? { unobservedLegs: unobserved } : {}),
		});
	}
	} finally {
		if (consoleOrigin === undefined) delete process.env.PDPP_REFERENCE_ORIGIN;
		else process.env.PDPP_REFERENCE_ORIGIN = consoleOrigin;
		if (webhookSecrets === undefined) delete process.env.PDPP_SOURCE_WEBHOOK_SECRETS;
		else process.env.PDPP_SOURCE_WEBHOOK_SECRETS = webhookSecrets;
	}
	return out;
}

/**
 * What an observation means for a route of this class. `undriven` means the
 * request never tested authorization (a 400 for a bad body, a 409 before any
 * lookup, a 5xx, or a control that returned nothing of A's), and the entry
 * must say `cannot_drive`, or the request must be fixed.
 */
export function judge(cls: RouteClass, key: string, seen: Observation): Judgement {
	const [, method, template] = key.split(" ");
	// What was found counts first, whatever the class and whatever else went unobserved:
	// A's name in an answer, or a change to A's state, is a leak even when a later
	// control leg failed or B's own answer never arrived.
	const changedRows = seen.changedRows ?? [];
	const found = [...seen.anonLeaked, ...seen.leaked];
	if (seen.ownSawB.length > 0)
		return {
			detail:
				cls === "admin"
					? `admin A saw B's ${seen.ownSawB}`
					: `A's own answer holds B's ${seen.ownSawB}`,
			kind: "leak",
		};
	if (found.length > 0 || seen.changedA || changedRows.length > 0)
		return {
			detail:
				changedRows.length > 0
					? `B's call (${seen.status}) changed A's rows in ${changedRows}`
					: seen.changedA
						? `B's call (${seen.status}) changed A's things`
						: cls === "public"
							? `public answer holds ${found}`
							: `B's answer (${seen.status}) holds A's ${seen.leaked}`,
			kind: "leak",
		};
	// Nothing found. A leg that did not run proves nothing about its own claim.
	if (seen.unobservedLegs?.includes("stopped"))
		return {
			detail: "not judged: an earlier request timed out, so the replay stopped and this route was never sent",
			kind: "undriven",
		};
	if (seen.unobservedLegs?.includes("timeout"))
		return {
			detail: "not judged: the request timed out and was aborted; what it did to the server is unknown, and the replay stopped",
			kind: "undriven",
		};
	if (seen.status === "error" || seen.observed === false)
		return {
			detail: "not observed: the request failed in transport, so B's answer is unknown",
			kind: "undriven",
		};
	// A request that can change data needs a before and after comparison of A's rows.
	if (method !== "GET" && seen.changedRows === undefined)
		return {
			detail: "not observed: no before and after comparison of A's rows, so a write cannot be ruled out",
			kind: "undriven",
		};
	if (seen.unobservedLegs && seen.unobservedLegs.length > 0)
		return {
			detail: `not observed: ${seen.unobservedLegs.join(", ")} did not complete, so what it would show is unknown`,
			kind: "undriven",
		};
	if (cls === "public") {
		// A public route is clean when B's answer and the anonymous answer were both
		// observed and neither is a server error. A 5xx says nothing of authorization.
		if (seen.anonStatus === undefined)
			return { detail: "not observed: the anonymous control never ran", kind: "undriven" };
		if (typeof seen.status === "number" && seen.status >= 500)
			return { detail: `B's answer was a server error (${seen.status})`, kind: "undriven" };
		if (seen.anonStatus >= 500)
			return { detail: `the anonymous answer was a server error (${seen.anonStatus})`, kind: "undriven" };
		return { kind: "public_clean" };
	}
	if (cls === "admin") {
		if (seen.status === 401 || seen.status === 403 || seen.status === 404)
			return { existence: seen.differsFromUnknown === true, kind: "refused", status: seen.status };
		return { detail: `member B not refused: ${seen.status}`, kind: "leak" };
	}
	if (
		seen.differsFromUnknown === true &&
		!ok(seen.status) &&
		!REFUSAL.has(seen.status as number) &&
		seen.errorCode !== "not_found"
	)
		return {
			detail: `B's ${seen.status} for A's id differs from its answer for an id that names nothing`,
			kind: "leak",
		};
	if (
		ok(seen.status) &&
		seen.unknownStatus !== undefined &&
		!ok(seen.unknownStatus)
	)
		return {
			detail: `B's request naming A's id answered ${seen.status}; the same request naming an id that names nothing answered ${seen.unknownStatus}`,
			kind: "leak",
		};
	if ((method === "GET" || isConnectionFileUploadRoute(template ?? "")) && seen.ownStatus !== undefined && !ok(seen.ownStatus))
		return { detail: `A's own control answers ${seen.ownStatus}`, kind: "undriven" };
	// A route keyed by a URI the caller holds cannot answer by who the caller is. B's answer for A's
	// pending request URI equal to its answer for one that names nothing shows B learned nothing from it.
	if (
		seen.bodyKeyed === true &&
		seen.differsFromUnknown === false &&
		typeof seen.status === "number" &&
		seen.status >= 400 &&
		seen.status < 500 &&
		seen.status !== 401
	)
		return { existence: false, kind: "refused", status: seen.status };
	if (
		typeof seen.status === "number" &&
		((REFUSAL.has(seen.status) && seen.status !== 401) ||
			(seen.status >= 400 && seen.status < 500 && seen.errorCode === "not_found"))
	)
		return {
			existence: seen.differsFromUnknown === true,
			kind: "refused",
			status: seen.status,
		};
	if (ok(seen.status)) {
		if (seen.effect !== undefined) {
			const { after, before, expect, what } = seen.effect;
			if (before === undefined || after === undefined)
				return {
					detail: `not observed: B's data was not read ${before === undefined ? "before" : "after"} the request, so whether ${what} happened is unknown`,
					kind: "undriven",
				};
			if (before.includes(expect) || !after.includes(expect))
				return {
					detail: `B's call answered ${seen.status}, but ${what} was not observed: an answer that did nothing proves nothing`,
					kind: "undriven",
				};
		}
		// A GET whose own control never saw A's data cannot show that B was kept from it:
		// an empty or different answer is what a request that reads nothing gives too.
		// Only the count routes, where the two people hold different amounts, prove it
		// from the answers alone.
		if (method === "GET" && seen.exactVacuous !== undefined)
			return { detail: seen.exactVacuous, kind: "undriven" };
		if (method === "GET" && seen.exactWrong !== undefined)
			return seen.exactWrong === null
				? seen.exactUnpinned === undefined
					? { detail: "B's answer is exactly B's own and holds none of A's", kind: "green" }
					: {
							detail: `B's answer is exactly B's own and holds none of A's, except ${seen.exactUnpinned.join(", ")}, which the seed does not fix and which are not compared`,
							kind: "partial",
							unpinned: seen.exactUnpinned,
						}
				: { detail: seen.exactWrong, kind: "leak" };
		if (method === "GET" && seen.ownSaw.length === 0) {
			return {
				detail: "A's own answer holds none of A's names, so B's holding none proves nothing",
				kind: "undriven",
			};
		}
		return {
			detail: `B answered ${seen.status} with none of A's things`,
			kind: "green",
			// A change with no id of A's in it: A's rows hashing the same shows B's call did not touch them,
			// but not that the route would have refused an id of A's. A read is backed by A's own control.
			...(seen.controlMissing && method !== "GET" ? { noTwin: true as const } : {}),
		};
	}
	return { detail: `B answered ${seen.status}, which is not an authorization answer`, kind: "undriven" };
}

/**
 * What the replay has not settled. A run that drove every route and found no
 * leak is still not a pass while a route was undriven (`cannot_drive`) or is
 * known to leak (`known_red`): both are open work, and `complete` says so.
 */
export function openWork(entries: Record<string, { partial?: readonly string[]; result: string }>): {
	readonly cannotDrive: number;
	readonly complete: boolean;
	readonly knownRed: number;
	readonly partial: number;
	readonly summary: string;
} {
	const count = (result: string) =>
		Object.values(entries).filter((entry) => entry.result === result).length;
	const cannotDrive = count("cannot_drive");
	const knownRed = count("known_red");
	const partial = Object.values(entries).filter((entry) => (entry.partial?.length ?? 0) > 0).length;
	const complete = cannotDrive === 0 && knownRed === 0 && partial === 0;
	return {
		cannotDrive,
		complete,
		knownRed,
		partial,
		summary: complete
			? "every route driven, fully compared, and none leaks"
			: `NOT COMPLETE: ${knownRed} known_red (leak today), ${cannotDrive} cannot_drive (never driven, so open, not passed), ${partial} partial (clean, but part of the answer is not compared)`,
	};
}
