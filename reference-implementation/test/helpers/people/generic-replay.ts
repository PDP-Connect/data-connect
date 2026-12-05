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
import { createPeopleStore } from "../../../server/stores/people-store.ts";
import { getDefaultConnectorObservationStore } from "../../../server/stores/connector-observation-store.ts";
import { createConsentChallengeStore } from "../../../server/stores/consent-challenge-store.ts";
import { type ActorResponse, sendActorRequest } from "./actors.ts";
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
	SIGN_IN_NAMES,
	signInAs,
} from "./world.ts";

export type RouteClass = "person" | "admin" | "public";

/** Why an entry could not be driven. Every `cannot_drive` entry names one, and its reason starts with this text. */
export const CANNOT_DRIVE_CODES = {
	capability_token:
		"authority is a token only a live browser session or run mints; the world cannot start one",
	protocol_credential:
		"the caller proves itself with a protocol code (authorization code, PAR, pairing code, token); no person's session or token is involved",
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
		"a console page, handler or action that forwards the caller's own session cookie to authorization-server routes and never reaches the owner bearer; driving it needs the Next.js runtime, and the import graph cannot name which routes it calls. The authorization-server routes themselves are replayed",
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
	/** True when B's call changed what A's own reads return. */
	readonly changedA: boolean;
	/** Personal tables in which B's request added, removed or changed a row of A's (hash of A's rows before and after). */
	readonly changedRows?: readonly string[];
	/** The `error` string, or `error.code`, of B's answer. */
	readonly errorCode?: string;
	/** A's things that appear in B's answer (any status). */
	readonly leaked: readonly string[];
	/** B's and A's answers to the same GET, without fields that move, are not equal. */
	readonly bodyDiffers?: boolean;
	/** B's answer has no body at all. */
	readonly bodyEmpty?: boolean;
	/** A's own names in A's own answer to the same GET. Empty: the control is vacuous. */
	readonly ownSaw: readonly string[];
	readonly ownStatus?: number;
	/** The request carries parameters or a body but none of A's ids, so no unknown-id twin was made: its own outcome, never a silent pass. */
	readonly controlMissing?: true;
	/** Legs (A's own control, the anonymous control, the unknown-id twin, A's rows and pages) that threw; the others' evidence stands. */
	readonly unobservedLegs?: readonly UnobservedLeg[];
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

/** Routes that answer with counts. A and B hold different amounts, so equal answers mean one scope. */
export const COUNT_ORACLE = new Set([
	"AS GET /_ref/dataset/summary",
	"AS GET /_ref/dataset/summary/streams",
	"AS GET /_ref/dataset/top",
	"AS GET /_ref/dataset/size",
	"AS GET /_ref/grant-packages/count",
	"AS GET /_ref/explore/records/buckets",
]);

const REFUSAL = new Set([401, 403, 404]);
const ok = (status: number | "error") =>
	typeof status === "number" && status >= 200 && status < 300;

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
		subjectId: P.subject,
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
	const packageResult = (await makePackage(`package of ${Label}`)) as { package_id?: string; token?: string };
	ids.packageId = packageResult.package_id ?? "no-package";
	const packageToken = packageResult.token ?? "no-package-token";
	ids.artifactId = `mua_people_${Label}`;
	await createRequestManualUploadArtifactStore().insert({
		artifactId: ids.artifactId,
		connectorId: P.connectorId,
		connectorInstanceId: P.connectionId,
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

	return { bearerId, ids, packageToken, rsSubscriptionId, sessionId };
}

async function seedTargets(
	world: PeopleWorld,
	a: Caller,
	b: Caller,
): Promise<Targets> {
	const forA = await seedPerson(world, a, world.people.A);
	const forB = await seedPerson(world, b, world.people.B);
	const db = openPersonalDb(world.backend);
	const schema = await readSchema(db);
	const roles = await findColumnRoles(db, schema);
	const scanned = scannedColumns(schema, roles);
	const idsA = await collectIds(db, schema, roles, world.people.A.subject, scanned);
	const idsB = await collectIds(db, schema, roles, world.people.B.subject, scanned);
	const knownIds = new Set([...idsA.ids.keys(), ...idsB.ids.keys()]);
	const markedA = await markPerson(db, schema, roles, knownIds, world.people.A.subject, "A");
	const markedB = await markPerson(db, schema, roles, knownIds, world.people.B.subject, "B");
	const witnessesA = witnessValues(markedA.skipped);
	const witnessesB = witnessValues(markedB.skipped);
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
		needlesA: [
			...idsOnlyIn(idsA.ids, idsB.ids).keys(),
			...idsOnlyIn(witnessesA, witnessesB).keys(),
			...markedA.stems,
			"private to a",
		],
		needlesB: [
			...idsOnlyIn(idsB.ids, idsA.ids).keys(),
			...idsOnlyIn(witnessesB, witnessesA).keys(),
			...markedB.stems,
			"private to b",
		],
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
	if (/^\/v1\/search/.test(template)) query = "q=MARK";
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
	"key",
	"packageId",
	"personId",
	"receiptId",
	"requestUri",
	"runId",
	"sourceInstanceId",
	"subscription_id",
	"tokenIdPublic",
	"traceId",
	"registeredClientId",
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
		(({ DELETE: 3, GET: 0, POST: 1 } as Record<string, number>)[
			key.split(" ")[1] as string
		] ?? 2);
	const ordered = [...keys].sort((x, y) => rank(x) - rank(y));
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
	for (const key of ordered) {
		if (halted !== undefined) {
			out.set(key, notJudged("stopped"));
			continue;
		}
		const request = build(key, world, targets);
		const mutating = request.method !== "GET";
		const before = mutating ? await snapshotA() : "";
		const rowsBefore = mutating ? await hashRows() : undefined;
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
		const response = await leg(undefined, (signal) =>
			callerB.send(
				request.listener,
				request.path,
				{
					...(request.body === undefined ? {} : { body: request.body }),
					headers: request.headers,
					method: request.method,
					signal,
				},
				request.credential,
			),
		);
		if (halted !== undefined) {
			out.set(key, notJudged("timeout"));
			continue;
		}
		// B's answer is classified the moment it arrives, before any control leg can fail:
		// a leak in an answer that completed is a finding whatever happens to the legs after it.
		const leaked = response
			? targets.needlesA.filter(
					(needle) =>
						holds(answerText(response), needle) &&
						// A needle B itself put in the request and the server echoed back is not A's answer:
						// in the answer to a change, or in an error naming the id B asked for.
						((!mutating && ok(response.status)) ||
							!(request.path + JSON.stringify(request.body ?? "")).includes(needle)),
				)
			: [];
		if (response && /\/owner\/password\/change/.test(key) && ok(response.status))
			callerB.password = NEW_B_PASSWORD;
		// The same request with every id of A's replaced by one that names nothing.
		const carried = request.path + JSON.stringify(request.body ?? "");
		const named = namedIds(targets, carried);
		// A request that carries parameters or a body but none of A's ids has no unknown-id twin:
		// say so, as its own outcome, instead of passing without one.
		const controlMissing = response !== undefined && named.length === 0 && (key.includes(":") || request.body !== undefined);
		let differsFromUnknown: boolean | undefined;
		let unknownStatus: number | undefined;
		if (response && named.length > 0) {
			const swap = (text: string) => swapIds(text, named);
			const unknownResponse = await leg("unknown", (signal) =>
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
					request.credential,
				),
			);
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
		let bodyDiffers: boolean | undefined;
		let ownSawB: string[] = [];
		let adminStatus: number | undefined;
		if (response && request.method === "GET") {
			const own = await leg("own", (signal) =>
				callerA.send(
					request.listener,
					request.path,
					{ headers: request.headers, method: "GET", signal },
					request.credential,
				),
			);
			if (own) {
				ownStatus = own.status;
				const stable = (text: string) =>
					text.replace(/"(request_id|[a-z_]*(_at|expires|now|seen)[a-z_]*)":"[^"]*"/gi, "");
				bodyDiffers = stable(own.text) !== stable(response.text);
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
					anonBefore = { pages: await snapshotA(), rows: await hashRows() };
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
		out.set(key, {
			ownSawB,
			...(adminStatus === undefined ? {} : { adminStatus }),
			anonLeaked,
			...(anonStatus === undefined ? {} : { anonStatus }),
			changedA,
			...(changedRows === undefined ? {} : { changedRows }),
			...(bodyDiffers === undefined ? {} : { bodyDiffers }),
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
	if (method === "GET" && seen.ownStatus !== undefined && !ok(seen.ownStatus))
		return { detail: `A's own control answers ${seen.ownStatus}`, kind: "undriven" };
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
		if (method === "GET" && seen.ownSaw.length === 0) {
			if (COUNT_ORACLE.has(key))
				return seen.bodyDiffers === true
					? { detail: "B's answer differs from A's although the two hold different amounts", kind: "green" }
					: { detail: "B's answer equals A's although the two hold different amounts", kind: "leak" };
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
