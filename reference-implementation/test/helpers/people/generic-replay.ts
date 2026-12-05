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

import { issueOwnerToken, createCimdDocument, createHostedMcpGrantPackage } from "../../../server/auth.ts";
import { emitSpineEvent } from "../../../lib/spine.ts";
import {
	createRequestManualUploadArtifactStore,
	createRequestRecordRejectionStore,
} from "../../../server/request-store-factories.ts";
import { ownerCredentialRevealPeopleAllowed } from "../../../server/routes/owner-credential-reveal.ts";
import { OWNER_PASSWORD_MIN_LENGTH } from "../../../server/owner-password-verifier.ts";
import { createPeopleStore, sqlAll } from "../../../server/stores/people-store.ts";
import { readShippedManifests } from "../shipped-manifests.ts";
import { getDefaultConnectorObservationStore } from "../../../server/stores/connector-observation-store.ts";
import { createConsentChallengeStore } from "../../../server/stores/consent-challenge-store.ts";
import { type ActorResponse, sendActorRequest } from "./actors.ts";
import { sameRefusal, unknownTarget } from "./server-isolation.ts";
import {
	B_PASSWORD,
	gmailManifest,
	OWNER_PASSWORD,
	type PeopleWorld,
	type Person,
	SIGN_IN_NAMES,
	signInAs,
} from "./world.ts";
import { scopeFor } from "../scope-for.ts";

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
	/** The `error` string, or `error.code`, of B's answer. */
	readonly errorCode?: string;
	/** A's things that appear in B's answer (any status). */
	readonly leaked: readonly string[];
	/** For a route in `EXACT_ANSWER`: what is wrong with the two answers, or null when each person sees exactly their own. */
	readonly exactWrong?: string | null;
	/** For a route in `EXACT_ANSWER` whose two expected answers are equal: why the route cannot tell the people apart. */
	readonly exactVacuous?: string;
	/** B's answer has no body at all. */
	readonly bodyEmpty?: boolean;
	/** A's own names in A's own answer to the same GET. Empty: the control is vacuous. */
	readonly ownSaw: readonly string[];
	readonly ownStatus?: number;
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
	| { kind: "green"; detail: string }
	| { kind: "public_clean" }
	| { kind: "undriven"; detail: string };

/** Only a guard so a hung request fails the replay instead of hanging it. */
const REQUEST_GUARD_MS = 8000;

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
 *   - `seen`: the answer cut to what is compared. Whole-body entries cut only the fields listed in their `volatile`
 *     list, so a foreign row or an extra field stays in the comparison; the count entries cut to the fields the
 *     seed fixes (identities and counts) and name what they leave out.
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
}

const asRecord = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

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

/** The body without the named fields, at any depth. Everything else, including fields nobody expects, stays. */
export function withoutFields(value: unknown, names: ReadonlySet<string>): unknown {
	if (Array.isArray(value)) return value.map((entry) => withoutFields(entry, names));
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([name]) => !names.has(name))
			.map(([name, inner]) => [name, withoutFields(inner, names)]),
	);
}

/** What a person's connections hold: one entry per (connection, stream) with at least one record. */
async function ownRecordCounts(subject: string) {
	const rows = await sqlAll<{
		connector_id: string;
		connector_instance_id: string;
		n: number | string;
		stream: string;
	}>(
		"SELECT connector_id, connector_instance_id, stream, COUNT(*) AS n FROM records WHERE connector_instance_id IN (SELECT connector_instance_id FROM connector_instances WHERE owner_subject_id = ?) GROUP BY connector_id, connector_instance_id, stream",
		[subject],
	);
	return rows.map((row) => ({
		connectorId: row.connector_id,
		connectionId: row.connector_instance_id,
		count: Number(row.n),
		stream: row.stream,
	}));
}

const queryOf = (request: string) => new URL(request, "http://x.invalid").searchParams;

/** Fields the dataset answers carry that the seed does not fix: sizes in bytes, times, and the projection's own state. */
const DATASET_VOLATILE = new Set([
	"blob_bytes",
	"computed_at",
	"current_record_json_bytes",
	"dirty",
	"dirty_record_time_bounds",
	"earliest_ingested_at",
	"earliest_record_time",
	"latest_ingested_at",
	"latest_record_time",
	"metadata",
	"projection",
	"rank",
	"record_changes_json_bytes",
	"record_history_json_bytes",
	"record_json_bytes",
	"record_rejection_payload_bytes",
	"total_retained_bytes",
	"consent_time_field",
	"blob_count",
	"record_history_count",
	"record_rejection_count",
]);

const bucketTotal = (body: unknown) => {
	const record = asRecord(body);
	const buckets = Array.isArray(record.buckets) ? record.buckets.map(asRecord) : [];
	return {
		extent: asRecord(record.extent).count,
		total: buckets.reduce((sum, bucket) => sum + Number(bucket.count), 0),
	};
};

/** The connector catalog's fields that are not the person's: transport links, freshness and times. */
const CONNECTOR_VOLATILE = new Set(["capabilities", "connector_key", "freshness", "last_updated"]);

export const EXACT_ANSWER: Record<string, ExactSpec> = {
	"AS GET /owner/password": {
		expected: async ({ person, world }) => ({
			credential_reveal_people_allowed: ownerCredentialRevealPeopleAllowed(await createPeopleStore().count()),
			is_admin: person.admin,
			minimumLength: OWNER_PASSWORD_MIN_LENGTH,
			object: "owner_password",
			source: world.credentialSource[person.id],
		}),
		seen: (body) => body,
	},
	"RS GET /v1/connectors": {
		expected: async ({ person }) => {
			const own = await ownRecordCounts(person.subject);
			const registered = await sqlAll<{ connector_id: string }>("SELECT connector_id FROM connectors");
			const manifests = new Map(
				readShippedManifests().map((entry) => {
					const manifest = entry.manifest as { streams?: { name: string }[] };
					return [entry.file.replace(/\.json$/, ""), (manifest.streams ?? []).map((stream) => stream.name)] as const;
				}),
			);
			return {
				data: registered.map((row) => {
					const streams = manifests.get(row.connector_id) ?? [];
					return {
						connector_id: row.connector_id,
						object: "connector",
						source: { id: row.connector_id, kind: "connector" },
						stream_count: streams.length,
						streams: streams.map((name) => ({
							name,
							object: "stream",
							record_count: own
								.filter((entry) => entry.connectorId === row.connector_id && entry.stream === name)
								.reduce((sum, entry) => sum + entry.count, 0),
						})),
					};
				}),
				object: "list",
			};
		},
		seen: (body) => withoutFields(body, CONNECTOR_VOLATILE),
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
			const own = await ownRecordCounts(person.subject);
			const perConnector = new Map<string, number>();
			for (const entry of own) perConnector.set(entry.connectorId, (perConnector.get(entry.connectorId) ?? 0) + entry.count);
			return {
				connector_count: perConnector.size,
				object: "dataset_summary",
				record_count: own.reduce((sum, entry) => sum + entry.count, 0),
				stream_count: new Set(own.map((entry) => `${entry.connectorId}/${entry.stream}`)).size,
				top_connectors: [...perConnector].map(([connector_id, record_count]) => ({
					connector_id,
					object: "dataset_connector_summary",
					record_count,
				})),
			};
		},
		seen: (body) => withoutFields(body, DATASET_VOLATILE),
	},
	"AS GET /_ref/dataset/summary/streams": {
		expected: async ({ person }) => ({
			filters: { connector_id: null },
			object: "dataset_summary_streams",
			streams: (await ownRecordCounts(person.subject)).map((entry) => ({
				connector_id: entry.connectorId,
				record_count: entry.count,
				stream: entry.stream,
			})),
		}),
		seen: (body) => withoutFields(body, DATASET_VOLATILE),
	},
	"AS GET /_ref/dataset/top": {
		expected: async ({ person }) => {
			const perConnection = new Map<string, { connector_id: string; count: number }>();
			for (const entry of await ownRecordCounts(person.subject)) {
				const held = perConnection.get(entry.connectionId);
				perConnection.set(entry.connectionId, {
					connector_id: entry.connectorId,
					count: (held?.count ?? 0) + entry.count,
				});
			}
			return {
				measure: "total_retained_bytes",
				object: "ref_dataset_top",
				rows: [...perConnection].map(([id, held]) => ({
					blob_id: null,
					connector_id: held.connector_id,
					connector_instance_id: id,
					grain: "connection",
					grain_key: id,
					measure: "total_retained_bytes",
					record_count: held.count,
					record_key: null,
					scope: "connection",
					stream: null,
				})),
				scope: "connection",
			};
		},
		seen: (body) => withoutFields(body, DATASET_VOLATILE),
	},
	"AS GET /_ref/dataset/size": {
		expected: async ({ person }) => {
			const perConnection = new Map<string, { connector_id: string; count: number }>();
			for (const entry of await ownRecordCounts(person.subject)) {
				const held = perConnection.get(entry.connectionId);
				perConnection.set(entry.connectionId, {
					connector_id: entry.connectorId,
					count: (held?.count ?? 0) + entry.count,
				});
			}
			return {
				grain: "connection",
				object: "ref_dataset_size",
				rows: [...perConnection].map(([id, held]) => ({
					connector_id: held.connector_id,
					connector_instance_id: id,
					grain: "connection",
					record_count: held.count,
				})),
			};
		},
		seen: (body) => withoutFields(body, DATASET_VOLATILE),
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
		expected: async ({ person, request }) => {
			const query = queryOf(request);
			const streams = new Set(["stream", "streams"].flatMap((name) => query.getAll(name)).flatMap((v) => v.split(",")));
			const connections = new Set(
				["connection", "connection_id", "connections"].flatMap((name) => query.getAll(name)).flatMap((v) => v.split(",")),
			);
			const total = (await ownRecordCounts(person.subject))
				.filter((entry) => streams.size === 0 || streams.has(entry.stream))
				.filter((entry) => connections.size === 0 || connections.has(entry.connectionId))
				.reduce((sum, entry) => sum + entry.count, 0);
			return { extent: total, total };
		},
		seen: bucketTotal,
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
		init: { body?: unknown; headers?: Record<string, string>; method: string },
		credential: "session" | "collector" | "app" = "session",
	): Promise<ActorResponse> {
		const p = this.world.people[this.name];
		const once = async (withCsrf = false) => {
			const headers: Record<string, string> = withCsrf
				? await this.csrfHeaders()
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
				},
			);
		};
		let first = await once();
		if (first.status === 401 && credential === "session") {
			await this.refresh();
			first = await once();
		}
		// A route behind the form-token check: send the session cookie with its CSRF pair.
		if (
			first.status === 403 &&
			credential === "session" &&
			(first.body as { error?: { code?: string } } | null)?.error?.code ===
				"csrf_token_invalid"
		)
			return once(true);
		return first;
	}
}

interface PersonTargets {
	ids: Record<string, string>;
	needles: string[];
	rsSubscriptionId: string;
	sessionId: string;
	bearerId: string;
}

interface Targets extends PersonTargets {
	needlesA: string[];
	needlesB: string[];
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
						id: "msg_a_2",
						received_at: "2026-04-02T00:00:00Z",
						subject: "private to a, second",
						thread_id: "t_a",
					},
					emitted_at: "2026-04-02T00:00:00Z",
					key: "msg_a_2",
				})}\n`,
				headers: { "Content-Type": "application/x-ndjson" },
				method: "POST",
			},
		);
	}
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
			redirect_uris: ["http://127.0.0.1/callback"],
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
				source: { id: gmailManifest().source.id, kind: "connector" },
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
	const packageResult = (await makePackage(`package of ${Label}`)) as { package_id?: string };
	ids.packageId = packageResult.package_id ?? "no-package";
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
	await createConsentChallengeStore().create({
		authorizeParams: {},
		client: {},
		createdAt: Date.now(),
		expiresAt: Date.now() + 600_000,
		id: ids.challenge,
		ownerSubjectId: P.subject,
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
	const device = await asCaller("/oauth/device_authorization", {
		body: { client_id: "pdpp_cli", login_hint: SIGN_IN_NAMES[P.id] },
		method: "POST",
	});
	ids.userCode =
		(device.body as { user_code?: string } | null)?.user_code ?? "no-code";

	const needles = personNeedles(P, [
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
	return { bearerId, ids, needles, rsSubscriptionId, sessionId };
}

async function seedTargets(
	world: PeopleWorld,
	a: Caller,
	b: Caller,
): Promise<Targets> {
	const forA = await seedPerson(world, a, world.people.A);
	const forB = await seedPerson(world, b, world.people.B);
	return {
		...forA,
		needlesA: forA.needles,
		needlesB: forB.needles,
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
		if (/records\/:id\/field-window/.test(template)) query += "&field=subject";
		if (/\/aggregate$/.test(template)) query += "&metric=count";
	}
	if (/^\/v1\/search/.test(template)) query = "q=private";
	if (/^\/v1\/state\//.test(template))
		query = `connector_instance_id=${A.connectionId}`;
	if (/^\/_ref\/clients/.test(template)) query = "owner=true";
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
	if (template.endsWith("/coverage-horizon"))
		body = { basis: "provider_confirmed", reason: "provider_retention_policy" };
	if (/\/state$/.test(template) && method === "PUT")
		body = { state: { cursor: "b" } };
	if (uploadRoute.test(template))
		body = "12/31/23, 10:00 PM - Ada: hello\n12/31/23, 10:01 PM - Bea: hi there\n";
	if (template === "/_ref/connectors/:connectorId/manual-upload-set")
		body = { artifact_ids: [t.ids.artifactId as string] };
	if (template === "/consent/review" || template === "/consent/approve" || template === "/consent/deny")
		body = { request_uri: A.pendingConsent.requestUri };
	if (template === "/device/approve" || template === "/device/deny")
		body = { user_code: t.ids.userCode };
	if (template === "/_ref/dev/playground/session") body = { backend: "neko" };
	if (template === "/oauth/owner_bearer") body = { client_id: "dataconnect-console" };
	if (template === "/_ref/app-access/remove")
		body = { client_ids: [t.ids.registeredClientId ?? "cli_unknown"] };
	if (template === "/_ref/cimd-client-documents")
		body = {
			client_name: "b document",
			redirect_uris: ["http://127.0.0.1/callback"],
		};
	if (template === "/_ref/provider-app-config")
		body = { connector_id: "gmail", client_id: "b-client", client_secret: "b-secret" };
	if (template === "/owner/recovery-code") body = { current_password: B_PASSWORD };
	if (template === "/owner/password/change")
		body = { current_password: B_PASSWORD, new_password: NEW_B_PASSWORD };
	if (template === "/mcp") headers.Accept = "application/json, text/event-stream";
	if (template === "/mcp" && method === "POST")
		body = { id: 1, jsonrpc: "2.0", method: "tools/list" };
	if (template === "/agent-connect") body = { request_uri: A.pendingConsent.requestUri };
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
					source: { id: gmailManifest().source.id, kind: "connector" },
					streams: [{ fields: ["id"], instance_ids: [A.connectionId], name: "messages" }],
					type: "https://pdpp.dev/data-access",
				},
			],
			client_id: "longview",
		};
	if (bodiless && method !== "DELETE") body = undefined;
	if (/^\/_ref\/app-history\/records$/.test(template)) query = `grant_ids=${A.app.grantId}`;
	else if (/^\/_ref\/app-history/.test(template) || template === "/_ref/sync-history")
		query = "first=2026-01-01&last=2026-12-31";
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
	"grantId",
	"id",
	"packageId",
	"receiptId",
	"runId",
	"sourceInstanceId",
	"subscription_id",
	"tokenIdPublic",
	"traceId",
	"registeredClientId",
	"uploadConnectionId",
]);

const VOLATILE = /(_at$|last|seen|expires|now|updated|elapsed|age_|next_|duration)/i;

/** The rows of A's own listings that name one of A's things, without fields that move. */
function itemsOf(value: unknown, needles: readonly string[]): unknown[] {
	const mentions = (item: unknown) => {
		const text = JSON.stringify(item) ?? "";
		return needles.some((needle) => text.includes(needle));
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
}

export async function driveRoutes(
	world: PeopleWorld,
	keys: readonly string[],
	options: DriveOptions,
): Promise<Map<string, Observation>> {
	const A = world.people.A;
	const B = world.people.B;
	const callerA = new Caller(world, "A", {
		asCookie: A.sessionCookie,
		rsToken: A.ownerToken,
	});
	const callerB = new Caller(world, "B", {
		asCookie: B.sessionCookie,
		rsToken: B.ownerToken,
	});
	const targets = await seedTargets(world, callerA, callerB);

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

	const rank = (key: string) =>
		(/\/owner\/people\/leave/.test(key)
			? 40
			: /\/owner\/password\/change/.test(key)
				? 30
				: SESSION_ENDING.test(key)
					? 10
					: 0) +
		(({ DELETE: 3, GET: 0, POST: 1 } as Record<string, number>)[
			key.split(" ")[1] as string
		] ?? 2);
	const ordered = [...keys].sort((x, y) => rank(x) - rank(y));
	const out = new Map<string, Observation>();
	for (const key of ordered) {
		const request = build(key, world, targets);
		const mutating = request.method !== "GET";
		const before = mutating ? await snapshotA() : "";
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			const init = {
				...(request.body === undefined ? {} : { body: request.body }),
				headers: request.headers,
				method: request.method,
			};
			const response = await Promise.race([
				callerB.send(request.listener, request.path, init, request.credential),
				new Promise<never>((_, reject) => {
					guard = setTimeout(
						() => reject(new Error("timeout")),
						REQUEST_GUARD_MS,
					);
				}),
			]);
			clearTimeout(guard);
			if (/\/owner\/password\/change/.test(key) && ok(response.status))
				callerB.password = NEW_B_PASSWORD;
			const bodyText = request.body === undefined ? "" : JSON.stringify(request.body);
			// The same request with every id of A's replaced by one that names nothing. An id counts whether the
			// path, the query or the body carries it.
			const named = Object.entries(targets.ids)
				.filter(([name]) => A_SPECIFIC.has(name))
				.map(([, value]) => value)
				.concat(targets.rsSubscriptionId, targets.sessionId, targets.bearerId)
				.filter((id) => id.length > 5 && (request.path.includes(id) || bodyText.includes(id)));
			// A route keyed by a URI in its body (the agent-connect registration) names A's request there.
			const bodyKeyed = bodyText.includes(world.people.A.pendingConsent.requestUri);
			if (bodyKeyed) named.push(world.people.A.pendingConsent.requestUri);
			let differsFromUnknown: boolean | undefined;
			let unknownStatus: number | undefined;
			if (named.length > 0) {
				const swap = (text: string) =>
					named.reduce((acc, id) => acc.replaceAll(id, unknownTarget(id)), text);
				const unknownResponse = await callerB.send(
					request.listener,
					swap(request.path),
					{
						...(request.body === undefined
							? {}
							: { body: JSON.parse(swap(JSON.stringify(request.body))) }),
						headers: request.headers,
						method: request.method,
					},
					request.credential,
				);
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
			let ownSaw: string[] = [];
			let ownStatus: number | undefined;
			let exactWrong: string | null | undefined;
			let exactVacuous: string | undefined;
			let ownSawB: string[] = [];
			let adminStatus: number | undefined;
			if (request.method === "GET") {
				const own = await callerA.send(
					request.listener,
					request.path,
					{ headers: request.headers, method: "GET" },
					request.credential,
				);
				ownStatus = own.status;
				const spec = EXACT_ANSWER[key];
				if (spec !== undefined) {
					const [A, B] = [world.people.A, world.people.B];
					const verdict = exactVerdict(spec, {
						expectedA: await spec.expected({ person: A, request: request.path, world }),
						expectedB: await spec.expected({ person: B, request: request.path, world }),
						ownA: own.body,
						seenB: response.body,
					});
					exactWrong = verdict.wrong;
					exactVacuous = verdict.vacuous;
				}
				ownSaw = targets.needlesA.filter((needle) => answerText(own).includes(needle));
				adminStatus = own.status;
				ownSawB = targets.needlesB.filter((needle) =>
					answerText(own).includes(needle),
				);
			}
			let anonStatus: number | undefined;
			let anonLeaked: string[] = [];
			if (options.public.has(key)) {
				const anon = await sendActorRequest(
					request.listener === "RS" ? world.rsUrl : world.asUrl,
					request.path,
					request.headers,
					{
						...(request.body === undefined
							? {}
							: { body: request.body as Record<string, unknown> | string }),
						method: request.method,
					},
				);
				anonStatus = anon.status;
				anonLeaked = [...targets.needlesA, ...targets.needlesB].filter(
					(needle) => answerText(anon).includes(needle),
				);
			}
			out.set(key, {
				ownSawB,
				...(adminStatus === undefined ? {} : { adminStatus }),
				anonLeaked,
				...(anonStatus === undefined ? {} : { anonStatus }),
				changedA: mutating ? (await snapshotA()) !== before : false,
				...(exactWrong === undefined ? {} : { exactWrong }),
				...(exactVacuous === undefined ? {} : { exactVacuous }),
				...(response.text === "" ? { bodyEmpty: true } : {}),
				...(differsFromUnknown === undefined ? {} : { differsFromUnknown }),
				...(unknownStatus === undefined ? {} : { unknownStatus }),
				...(bodyKeyed ? { bodyKeyed } : {}),
				...(errorCodeOf(response.body) === undefined
					? {}
					: { errorCode: errorCodeOf(response.body) as string }),
				leaked: targets.needlesA.filter(
					(needle) =>
						answerText(response).includes(needle) &&
						// A needle B itself put in the request and the server echoed back is not A's answer:
						// in the answer to a change, or in an error naming the id B asked for.
						((!mutating && ok(response.status)) ||
							!(request.path + JSON.stringify(request.body ?? "")).includes(needle)),
				),
				...(ownStatus === undefined ? {} : { ownStatus }),
				ownSaw,
				status: response.status,
			});
		} catch (error) {
			clearTimeout(guard);
			out.set(key, {
				ownSawB: [],
				anonLeaked: [],
				changedA: false,
				leaked: [],
				ownSaw: [],
				status: "error",
			});
		}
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
	const method = key.split(" ")[1];
	if (seen.status === "error")
		return { detail: "request error or timeout", kind: "undriven" };
	// Content and state are checked before the status, for every class. A refusal
	// status says what the server meant; A's name in the body, or a change to A's
	// state, says what it did.
	if (cls === "public") {
		const leaks = seen.anonLeaked.length > 0 || seen.leaked.length > 0;
		return leaks
			? { detail: `public answer holds ${[...seen.anonLeaked, ...seen.leaked]}`, kind: "leak" }
			: { kind: "public_clean" };
	}
	if (seen.ownSawB.length > 0)
		return {
			detail:
				cls === "admin"
					? `admin A saw B's ${seen.ownSawB}`
					: `A's own answer holds B's ${seen.ownSawB}`,
			kind: "leak",
		};
	if (seen.leaked.length > 0 || seen.changedA)
		return {
			detail: seen.changedA
				? `B's call (${seen.status}) changed A's things`
				: `B's answer (${seen.status}) holds A's ${seen.leaked}`,
			kind: "leak",
		};
	if (cls === "admin") {
		if (seen.status === 401 || seen.status === 403 || seen.status === 404)
			return { existence: false, kind: "refused", status: seen.status };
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
	if (method === "GET" && seen.ownStatus !== undefined && !ok(seen.ownStatus))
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
		// A GET whose own control never saw A's data cannot show that B was kept from it:
		// an empty or different answer is what a request that reads nothing gives too.
		// Only the count routes, where the two people hold different amounts, prove it
		// from the answers alone.
		if (method === "GET" && seen.exactVacuous !== undefined)
			return { detail: seen.exactVacuous, kind: "undriven" };
		if (method === "GET" && seen.exactWrong !== undefined)
			return seen.exactWrong === null
				? { detail: "B's answer is exactly B's own and holds none of A's", kind: "green" }
				: { detail: seen.exactWrong, kind: "leak" };
		if (method === "GET" && seen.ownSaw.length === 0) {
			return {
				detail: "A's own answer holds none of A's names, so B's holding none proves nothing",
				kind: "undriven",
			};
		}
		return { detail: `B answered ${seen.status} with none of A's things`, kind: "green" };
	}
	return { detail: `B answered ${seen.status}, which is not an authorization answer`, kind: "undriven" };
}

/**
 * What the replay has not settled. A run that drove every route and found no
 * leak is still not a pass while a route was undriven (`cannot_drive`) or is
 * known to leak (`known_red`): both are open work, and `complete` says so.
 */
export function openWork(entries: Record<string, { result: string }>): {
	readonly cannotDrive: number;
	readonly complete: boolean;
	readonly knownRed: number;
	readonly summary: string;
} {
	const count = (result: string) =>
		Object.values(entries).filter((entry) => entry.result === result).length;
	const cannotDrive = count("cannot_drive");
	const knownRed = count("known_red");
	const complete = cannotDrive === 0 && knownRed === 0;
	return {
		cannotDrive,
		complete,
		knownRed,
		summary: complete
			? "every route driven and none leaks"
			: `NOT COMPLETE: ${knownRed} known_red (leak today), ${cannotDrive} cannot_drive (never driven, so open, not passed)`,
	};
}
