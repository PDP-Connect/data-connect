// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A two-person DataConnect, for proving that person B cannot reach person A.
 *
 * Person A is the install's configured owner (`owner_local`, the one human the
 * product knows today) and is the admin in this model. Person B is a second
 * person row seeded below the product: no feature for creating people exists
 * yet. Both people sign in through the real sign-in route with their own
 * sign-in name and password, and every seeded object is made through the real
 * routes or the backend-aware stores the routes use, so a request as B reaches
 * the same code a real second person would.
 *
 * Each person owns: a connection with records and a blob, an approved app with
 * a grant and token, an owner token, a collector registration with state, a
 * webhook subscription with a queued delivery, a push subscription, a
 * schedule, a pending consent request and two syncs (one running, one done).
 *
 * Runs on SQLite by default and on PostgreSQL when `PDPP_TEST_POSTGRES_URL`
 * names the runner's dedicated listener, like the other journey tests.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitSpineEvent } from "../../../lib/spine.ts";
import { SCHEDULED_OWNER_WAIT_EVENT } from "../../../lib/scheduled-owner-waits.ts";
import {
	approveGrant,
	getPendingConsent,
	initiateGrant,
	issueOwnerToken,
	parsePendingConsentRequestUri,
	registerConnector,
	seedPreRegisteredClients,
} from "../../../server/auth.ts";
import { COLLECTOR_PROTOCOL_VERSION } from "../../../server/collector-protocol.ts";
import { canonicalConnectorKey } from "../../../server/connector-key.ts";
import { closeDb, getDb, initDb } from "../../../server/db.ts";
import { startServer } from "../../../server/index.ts";
import { createLiveRevisions, type LiveRevisions, registerDefaultLiveTopics } from "../../../server/live-revisions.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "../introspection-test-credentials.ts";
import { createOwnerPasswordVerifier } from "../../../server/owner-password-verifier.ts";
import { OWNER_SESSION_COOKIE_NAME } from "../../../server/owner-session.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
	isPostgresStorageBackend,
	postgresQuery,
} from "../../../server/postgres-storage.ts";
import { personScopeFromCheckedSubject } from "../../../server/person-scope.ts";
import { reconcilePersonalRetainedSize } from "../../../server/retained-size-read-model.ts";
import { createRequestConnectorInstanceStore } from "../../../server/request-store-factories.ts";
import { getDefaultClientEventSubscriptionStore } from "../../../server/stores/client-event-subscription-store.ts";
import {
	createOwnerPasswordVerifierStore,
	setOwnerPassword,
} from "../../../server/stores/owner-password-verifier-store.ts";
import { createPeopleStore, sqlAll } from "../../../server/stores/people-store.ts";
import type { WebPushSubscriptionStore } from "../../../server/web-push-notifications.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "../../fixtures/demo-clients.ts";
import { closeTestServer, type TestServer } from "../close-test-server.ts";
import { dedicatedPostgresTestUrl } from "../dedicated-postgres-test-url.ts";
import { readShippedManifests } from "../shipped-manifests.ts";
import { configuredPostgresTestUrl } from "../postgres-test-urls.ts";

export type PersonId = "A" | "B";

export const OWNER_PASSWORD = "people-world-password";
export const B_PASSWORD = "people-world-password-for-b";
export const SIGN_IN_NAMES: Record<PersonId, string> = { A: "ada", B: "bea" };
const VAPID_PUBLIC =
	"BAabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcd";
const VAPID_PRIVATE = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz";
const BOOT_EPOCH = "00000000-0000-4000-8000-000000000a0b";
const FAR_FUTURE = "2099-01-01T00:00:00.000Z";
const SUBJECTS: Record<PersonId, string> = { A: "owner_local", B: "owner_b" };

export interface Person {
	/** True for the person who manages the server. A flag in this model only. */
	readonly admin: boolean;
	readonly app: {
		readonly accessToken: string;
		readonly clientId: string;
		readonly grantId: string;
	};
	readonly blobId: string;
	/** A connection of a connector that takes manual uploads, so the upload routes get past their setup check. */
	readonly upload: { readonly connectionId: string; readonly connectorId: string };
	/**
	 * Names only this person's audit trail holds: the ids of the events about the app's grant, and when its read
	 * was served. App history and last-read carry no other string that is the person's alone.
	 */
	readonly appAudit: {
		readonly eventIds: readonly string[];
		readonly readAts: readonly string[];
		readonly traceIds: readonly string[];
	};
	readonly collector: {
		readonly connectorInstanceId: string;
		readonly deviceId: string;
		readonly deviceToken: string;
		readonly protocolVersion: string;
		readonly sourceInstanceId: string;
	};
	readonly connectionId: string;
	readonly connectorId: string;
	readonly id: PersonId;
	readonly ownerToken: string;
	readonly pendingConsent: {
		readonly deviceCode: string;
		readonly requestUri: string;
		readonly userCode: string;
	};
	readonly pushEndpoint: string;
	readonly recordKey: string;
	readonly runs: { readonly finished: string; readonly running: string };
	readonly scheduleConnectionId: string;
	readonly sessionCookie: string;
	readonly subject: string;
	readonly webhook: {
		readonly queuedEventId: string;
		readonly subscriptionId: string;
	};
}

export interface PeopleWorld {
	readonly asUrl: string;
	readonly backend: "postgres" | "sqlite";
	/** Where each person's sign-in password lives, as the world set it up (A's is the install's `env` password unless the world keeps it in the app). */
	readonly credentialSource: Readonly<Record<PersonId, "app" | "env">>;
	readonly dbPath: string;
	close: () => Promise<void>;
	/** The server's live-revision registry. The world owns it, so a test reads what the server holds without asking the route under test. */
	readonly ownerLive: LiveRevisions;
	readonly people: Record<PersonId, Person>;
	readonly rsUrl: string;
	readonly server: TestServer;
}

interface Json {
	readonly body: unknown;
	readonly status: number;
}

async function call(url: string, init: RequestInit = {}): Promise<Json> {
	const response = await fetch(url, { redirect: "manual", ...init });
	const text = await response.text();
	let body: unknown = text;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		// Non-JSON body kept as text.
	}
	return { body, status: response.status };
}

function field(value: unknown, name: string): string {
	const found = (value as Record<string, unknown> | null)?.[name];
	assert.equal(
		typeof found,
		"string",
		`expected string field ${name} in ${JSON.stringify(value)}`,
	);
	return found as string;
}

export function gmailManifest(): {
	connector_id: string;
	source: { id: string };
} & Record<string, unknown> {
	const entry = readShippedManifests().find(
		(candidate) => candidate.file === "gmail.json",
	);
	assert.ok(entry, "shipped gmail manifest");
	return entry.manifest as {
		connector_id: string;
		source: { id: string };
	} & Record<string, unknown>;
}

/** A shipped connector that takes manual uploads (WhatsApp chat exports). */
export function uploadManifest(): {
	connector_id: string;
	source: { id: string };
} & Record<string, unknown> {
	const entry = readShippedManifests().find(
		(candidate) => candidate.file === "whatsapp.json",
	);
	assert.ok(entry, "shipped whatsapp manifest");
	return entry.manifest as {
		connector_id: string;
		source: { id: string };
	} & Record<string, unknown>;
}

/** Sign in through the real route; the cookie is whatever the server issued. */
export async function signInAs(
	asUrl: string,
	signInName: string,
	password: string,
): Promise<string> {
	const login = await fetch(`${asUrl}/owner/login`, {
		body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
		redirect: "manual",
	});
	const cookie = login.headers
		.getSetCookie()
		.find((entry) => entry.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`))
		?.split(";")[0];
	assert.ok(cookie, `sign-in as ${signInName} issues a real session`);
	return cookie;
}

/**
 * Make B a person below the product (no feature creates people yet) and give
 * both people sign-in names, so each can sign in through the real route. A
 * keeps the install's configured password; B has a password of their own.
 */
async function seedSignInNames(): Promise<void> {
	const people = createPeopleStore();
	await people.adoptInstallOwner(SUBJECTS.A);
	assert.equal(await people.setSignInName(SUBJECTS.A, SIGN_IN_NAMES.A), true);
	await people.createPerson({
		isAdmin: false,
		name: "B",
		signInName: SIGN_IN_NAMES.B,
		subjectId: SUBJECTS.B,
		verifier: await createOwnerPasswordVerifier(B_PASSWORD),
	});
}

/**
 * A server that already has two people is past its first invite: the ownership
 * check exists only to let a solo install start inviting. The world seeds the
 * second person directly, so it records the same mark the check would have.
 */
async function markInvitingAllowed(): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			`INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ${now})
			 ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(people_install_state.inviting_allowed_at, ${now})`,
		);
		return;
	}
	getDb()
		.prepare(
			`INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, ?)
			 ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = COALESCE(people_install_state.inviting_allowed_at, ?)`,
		)
		.run(now, now);
}

async function connectionFor(
	subject: string,
	connectorId: string,
	label: string,
	idPrefix = "cin_people",
	importDir?: string,
): Promise<string> {
	const connectorKey = canonicalConnectorKey(connectorId) ?? connectorId;
	const connectionId = `${idPrefix}_${label}`;
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: connectorKey,
		connectorInstanceId: connectionId,
		createdAt: now,
		displayName: `${label} mailbox`,
		ownerSubjectId: subject,
		sourceBinding: importDir
			? { import_dir: importDir, kind: "manual_import" }
			: { kind: "test_account", label: `${label}@example.invalid` },
		sourceBindingKey: importDir ? `import:${label}` : `${label}@example.invalid`,
		sourceKind: importDir ? "manual" : "account",
		status: "active",
		updatedAt: now,
	});
	return connectionId;
}

async function ingest(
	rsUrl: string,
	token: string,
	connectorId: string,
	connectionId: string,
	stream: string,
	lines: unknown[],
): Promise<void> {
	const query = new URLSearchParams({
		connector_id: connectorId,
		connector_instance_id: connectionId,
	});
	const result = await call(`${rsUrl}/v1/ingest/${stream}?${query}`, {
		body: `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/x-ndjson",
		},
		method: "POST",
	});
	assert.equal(
		result.status,
		200,
		`ingest ${stream}: ${JSON.stringify(result.body)}`,
	);
	assert.equal(
		(result.body as { records_accepted?: number }).records_accepted,
		lines.length,
		JSON.stringify(result.body),
	);
}

/**
 * What each person's seeded rows look like, so the replay can tell their answers apart: the time of their records
 * and the size of their blob differ, so an answer that carries a time or a byte count names whose data it describes.
 */
export const SEED_SHAPE: Readonly<Record<PersonId, { readonly at: string; readonly blobPad: number }>> = {
	A: { at: "2026-04-01T00:00:00Z", blobPad: 0 },
	B: { at: "2026-05-02T03:00:00Z", blobPad: 5 },
};

async function seedPerson(
	world: { asUrl: string; rsUrl: string },
	id: PersonId,
	sessionCookie: string,
	manifest: { connector_id: string; source: { id: string } },
): Promise<Person> {
	const label = id.toLowerCase();
	const subject = SUBJECTS[id];
	const seed = SEED_SHAPE[id];
	const connectorId =
		canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id;
	const ownerToken = await issueOwnerToken(subject, { clientId: "pdpp_cli" });

	// Connection, records and a blob.
	const connectionId = await connectionFor(
		subject,
		manifest.connector_id,
		label,
	);
	const uploadConnectionId = await connectionFor(
		subject,
		uploadManifest().connector_id,
		label,
		"cin_people_upload",
		join(process.env.PDPP_DATA_DIR ?? tmpdir(), "imports", label),
	);
	const recordKey = `message_${label}_1`;
	await ingest(world.rsUrl, ownerToken, connectorId, connectionId, "messages", [
		{
			data: {
				id: recordKey,
				received_at: seed.at,
				subject: `private to ${label}`,
				thread_id: `t_${label}`,
			},
			emitted_at: seed.at,
			key: recordKey,
		},
	]);
	const upload = await call(
		`${world.rsUrl}/v1/blobs?${new URLSearchParams({
			connector_id: connectorId,
			connector_instance_id: connectionId,
			record_key: `attach_${label}_1`,
			stream: "attachments",
		})}`,
		{
			body: Buffer.from(`secret bytes of ${label}${".".repeat(seed.blobPad)}`),
			headers: {
				Authorization: `Bearer ${ownerToken}`,
				"Content-Type": "text/plain",
			},
			method: "POST",
		},
	);
	assert.equal(
		upload.status,
		200,
		`blob upload: ${JSON.stringify(upload.body)}`,
	);
	const blobId = field(upload.body, "blob_id");
	await ingest(
		world.rsUrl,
		ownerToken,
		connectorId,
		connectionId,
		"attachments",
		[
			{
				data: {
					blob_ref: { blob_id: blobId },
					id: `attach_${label}_1`,
					filename: `${label}.txt`,
					message_id: recordKey,
					mime_type: "text/plain",
					size_bytes: 20,
				},
				emitted_at: seed.at,
				key: `attach_${label}_1`,
			},
		],
	);

	// The writes above leave the person's stored figures to be brought up to date; the replay expects them settled.
	await reconcilePersonalRetainedSize(personScopeFromCheckedSubject(subject, "owner_session"));

	// Each person's app has its own client id, so the app lists name which person's app a read belongs to.
	await seedPreRegisteredClients([
		{
			client_id: `longview-${label}`,
			metadata: { client_name: `Longview of ${id}`, token_endpoint_auth_method: "none" },
		},
	]);

	// An approved app with a grant and a token, and a second request left pending.
	const grantRequest = (purpose: string) => ({
		authorization_details: [
			{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personalization",
				purpose_description: purpose,
				source: { id: manifest.source.id },
				streams: [
					{
						fields: ["id", "received_at", "subject"],
						instance_ids: [connectionId],
						name: "messages",
					},
				],
				type: "https://pdpp.dev/data-access",
			},
		],
		client_id: `longview-${label}`,
	});
	const approvedInit = await initiateGrant(
		grantRequest(`approved app of ${label}`),
	);
	const approvedCode = parsePendingConsentRequestUri(approvedInit.request_uri);
	assert.ok(approvedCode);
	const review = await getPendingConsent(approvedCode, {
		finalizeReview: true,
		subjectId: subject,
	});
	const approved = await approveGrant(approvedCode, subject, {
		approval_review_revision: review?.reviewRevision,
	});
	const pendingInit = await initiateGrant(
		grantRequest(`pending request of ${label}`),
	);
	const pendingCode = parsePendingConsentRequestUri(pendingInit.request_uri);
	assert.ok(pendingCode);
	const pendingReview = await getPendingConsent(pendingCode, {
		subjectId: subject,
	});
	const userCode = field(pendingReview, "userCode");

	// A collector registration with durable state.
	const codeResponse = await call(
		`${world.asUrl}/_ref/device-exporters/enrollment-codes`,
		{
			body: JSON.stringify({
				connector_id: "codex",
				local_binding_name: `laptop-${label}`,
			}),
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				Cookie: sessionCookie,
			},
			method: "POST",
		},
	);
	assert.equal(codeResponse.status, 201, JSON.stringify(codeResponse.body));
	const protocol = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };
	const enrolled = await call(`${world.asUrl}/_ref/device-exporters/enroll`, {
		body: JSON.stringify({
			enrollment_code: field(codeResponse.body, "enrollment_code"),
		}),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			...protocol,
		},
		method: "POST",
	});
	assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
	const deviceId = field(enrolled.body, "device_id");
	const deviceToken = field(enrolled.body, "device_token");
	const sourceInstanceId = field(enrolled.body, "source_instance_id");
	const state = await call(
		`${world.asUrl}/_ref/device-exporters/${encodeURIComponent(deviceId)}/source-instances/${encodeURIComponent(sourceInstanceId)}/state`,
		{
			body: JSON.stringify({
				state: { messages: { cursor: `outbox-${label}` } },
			}),
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${deviceToken}`,
				"Content-Type": "application/json",
				...protocol,
			},
			method: "PUT",
		},
	);
	assert.equal(state.status, 200, JSON.stringify(state.body));

	// A webhook subscription with a delivery queued far in the future.
	const subscriptionId = `sub_people_${label}`;
	const now = new Date().toISOString();
	const webhooks = getDefaultClientEventSubscriptionStore();
	await webhooks.insertSubscription({
		authority_kind: "client_grant",
		callback_url: `http://localhost:9/hook/${label}`,
		client_id: `longview-${label}`,
		created_at: now,
		disabled_at: null,
		disabled_reason: null,
		grant_id: field(approved.grant, "grant_id"),
		scope_json: JSON.stringify({}),
		secret_hash: `hash_${label}`,
		secret_text: `whsec_${label}`,
		status: "active",
		subject_id: subject,
		subscription_id: subscriptionId,
		updated_at: now,
		verification_challenge: null,
	});
	const queuedEventId = `evt_people_${label}`;
	await webhooks.enqueueEvent({
		enqueuedAt: now,
		eventId: queuedEventId,
		eventType: "records.changed",
		nextAttemptAt: FAR_FUTURE,
		payloadJson: JSON.stringify({ private_to: label }),
		subscriptionId,
	});

	// A push subscription.
	const pushEndpoint = `https://push.example.invalid/sub/${label}`;
	const push = await call(`${world.asUrl}/_ref/web-push/subscriptions`, {
		body: JSON.stringify({
			platform: "test",
			subscription: {
				endpoint: pushEndpoint,
				keys: { auth: `auth-${label}`, p256dh: `key-${label}` },
			},
		}),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Cookie: sessionCookie,
			Origin: "http://console.people.invalid",
		},
		method: "POST",
	});
	assert.equal(push.status, 201, JSON.stringify(push.body));

	// A schedule.
	const schedule = await call(
		`${world.asUrl}/_ref/connections/${connectionId}/schedule`,
		{
			body: JSON.stringify({ enabled: true, interval_seconds: 3600 }),
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				Cookie: sessionCookie,
			},
			method: "PUT",
		},
	);
	assert.ok(
		schedule.status < 300,
		`schedule: ${schedule.status} ${JSON.stringify(schedule.body)}`,
	);

	// One running sync and one finished sync, through the same events the runtime emits.
	const running = `run_${label}_running`;
	const finished = `run_${label}_finished`;
	const runEvent = (runId: string, type: string, status: string) => ({
		actor_id: connectorId,
		actor_type: "runtime",
		data: {
			boot_epoch: BOOT_EPOCH,
			connection_id: connectionId,
			connector_instance_id: connectionId,
			records_emitted: 1,
			seq: 1,
			source: { id: connectorId, kind: "connector" },
		},
		event_id: `evt_${runId}_${type}`,
		event_type: type,
		object_id: runId,
		object_type: "run",
		run_id: runId,
		status,
	});
	await emitSpineEvent(runEvent(running, "run.started", "started"));
	await emitSpineEvent(runEvent(finished, "run.started", "started"));
	await emitSpineEvent(runEvent(finished, "run.completed", "succeeded"));

	// The app reads one record with its grant, so the read audit trail (what app history and last-read are built
	// from) holds a read that names this person's connection.
	const appRead = await call(
		`${world.rsUrl}/v1/streams/messages/records?connection_id=${encodeURIComponent(connectionId)}&limit=1`,
		{ headers: { Authorization: `Bearer ${approved.token}` } },
	);
	assert.equal(appRead.status, 200, `app read: ${JSON.stringify(appRead.body)}`);
	const grantId = field(approved.grant, "grant_id");
	const grantEvents = await sqlAll<{ event_id: string; event_type: string; occurred_at: string; trace_id: string }>(
		"SELECT event_id, event_type, occurred_at, trace_id FROM spine_events WHERE grant_id = ?",
		[grantId],
	);
	const read = grantEvents.find((event) => event.event_type === "disclosure.served");
	assert.ok(read, "the app's read wrote a disclosure.served event");

	return {
		admin: id === "A",
		app: {
			accessToken: approved.token,
			clientId: `longview-${label}`,
			grantId: field(approved.grant, "grant_id"),
		},
		appAudit: {
			eventIds: grantEvents.map((event) => event.event_id),
			readAts: grantEvents.map((event) => event.occurred_at),
			traceIds: [...new Set(grantEvents.map((event) => event.trace_id))],
		},
		blobId,
		upload: {
			connectionId: uploadConnectionId,
			connectorId: canonicalConnectorKey(uploadManifest().connector_id) ?? uploadManifest().connector_id,
		},
		collector: {
			connectorInstanceId: field(enrolled.body, "connector_instance_id"),
			deviceId,
			deviceToken,
			protocolVersion: COLLECTOR_PROTOCOL_VERSION,
			sourceInstanceId,
		},
		connectionId,
		connectorId,
		id,
		ownerToken,
		pendingConsent: {
			deviceCode: pendingCode,
			requestUri: String(pendingInit.request_uri),
			userCode,
		},
		pushEndpoint,
		recordKey,
		runs: { finished, running },
		scheduleConnectionId: connectionId,
		sessionCookie,
		subject,
		webhook: { queuedEventId, subscriptionId },
	};
}

export interface PeopleWorldOptions {
	/** A private database for this world; defaults to the admitted PostgreSQL test database, if any. */
	readonly databaseUrl?: string;
	readonly autostartStore?: NonNullable<Parameters<typeof startServer>[0]>["autostartStore"];
	readonly appConfigStore?: NonNullable<Parameters<typeof startServer>[0]>["appConfigStore"];
	readonly reachability?: NonNullable<Parameters<typeof startServer>[0]>["reachability"];
	/** The address the server is reached at from outside right now, as configured; a test changes it between requests. */
	readonly configuredPublicAddress?: () => string | null;
	readonly connectorInstallService?: NonNullable<Parameters<typeof startServer>[0]>["connectorInstallService"];
	readonly credentialCaptureTest?: boolean;
	/** Quiesce unrelated evidence writers before this world seeds data for byte-for-byte route replay. */
	readonly isolateSummaryEvidenceForReplay?: boolean;
	/** Observe A's data before the fixture adds B's data to the same server. */
	readonly beforeSecondPersonData?: (asUrl: string, a: Person) => Promise<void>;
	/**
	 * Keep the sign-in password in the app's own store instead of the
	 * `PDPP_OWNER_PASSWORD` environment, which is what a real install does and
	 * the only mode where the server lets a signed-in person change it.
	 */
	readonly appManagedPassword?: boolean;
	/**
	 * An install as it was before several people: one owner, every object
	 * theirs, no sign-in name. The first-invite check runs against this.
	 */
	readonly soloOwner?: boolean;
	/** The sign-in limit, for a test that uses it up. */
	readonly signInLimit?: { readonly max: number; readonly maxLocal: number };
	/** The push store the server uses, so a test can see whose subscriptions it reads. */
	readonly webPushSubscriptionStore?: WebPushSubscriptionStore;
	/** A provider-authorization double and the connector keys it serves, for the callback route. */
	readonly providerAuth?: {
		readonly configuredConnectorKeys: readonly string[];
		readonly exchanger: NonNullable<Parameters<typeof startServer>[0]>["providerAuthExchanger"];
	};
}

export interface SoloOwnerWorld extends Omit<PeopleWorld, "people"> {
	readonly people: { readonly A: Person };
}

/**
 * The route keys of a server nobody has claimed yet: owner sign-in required and
 * no password set, so the server mounts `/setup`. A person's world never has
 * that configuration, so the inventory reads it from this throwaway server.
 */
interface ListeningRoutes {
	asServer: { __pdppRegisteredRoutes: readonly { method: string; url: string }[] };
	rsServer: { __pdppRegisteredRoutes: readonly { method: string; url: string }[] };
}

export async function unclaimedServerRoutes(): Promise<{
	asServer: { __pdppRegisteredRoutes: readonly { method: string; url: string }[] };
	rsServer: { __pdppRegisteredRoutes: readonly { method: string; url: string }[] };
}> {
	const scratchDir = await mkdtemp(join(tmpdir(), "pdpp-unclaimed-world-"));
	const before = process.env.PDPP_OWNER_AUTH_REQUIRED;
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	try {
		const server = await startServer({
			asPort: 0,
			autoEnrollEligibleSchedules: false,
			dbPath: ":memory:",
			importBaseDir: join(scratchDir, "imports"),
			quiet: true,
			rsPort: 0,
			startClientEventDeliveryWorker: false,
			storageBackend: "sqlite",
		});
		const routes = {
			asServer: {
				__pdppRegisteredRoutes: [
					...(server as unknown as ListeningRoutes).asServer.__pdppRegisteredRoutes,
				],
			},
			rsServer: {
				__pdppRegisteredRoutes: [
					...(server as unknown as ListeningRoutes).rsServer.__pdppRegisteredRoutes,
				],
			},
		};
		await closeTestServer(server);
		return routes;
	} finally {
		if (before === undefined) delete process.env.PDPP_OWNER_AUTH_REQUIRED;
		else process.env.PDPP_OWNER_AUTH_REQUIRED = before;
		await rm(scratchDir, { force: true, recursive: true });
	}
}

export async function startPeopleWorld(
	options: PeopleWorldOptions & { soloOwner: true },
): Promise<SoloOwnerWorld>;
export async function startPeopleWorld(
	options?: PeopleWorldOptions,
): Promise<PeopleWorld>;
export async function startPeopleWorld(
	options: PeopleWorldOptions = {},
): Promise<PeopleWorld | SoloOwnerWorld> {
	const postgresUrl = options.databaseUrl ?? dedicatedPostgresTestUrl(
		configuredPostgresTestUrl,
	);
	if (postgresUrl) {
		await initPostgresStorage({
			backend: "postgres",
			databaseUrl: postgresUrl,
		});
	}
	const scratchDir = await mkdtemp(join(tmpdir(), "pdpp-people-world-"));
	// Pairing creates <PDPP_DATA_DIR>/instance-identity.json on first use. Unset, that
	// is reference-implementation/data inside the repo; a world gets its own temp dir.
	let dataDir: string | null = null;
	if (!process.env.PDPP_DATA_DIR) {
		dataDir = await mkdtemp(join(tmpdir(), "pdpp-people-world-data-"));
		process.env.PDPP_DATA_DIR = dataDir;
	}
	// Some routes read or write settings in the home folder. The person running the tests has their own there.
	const realHome = process.env.HOME;
	const homeDir = await mkdtemp(join(tmpdir(), "pdpp-people-world-home-"));
	process.env.HOME = homeDir;
	let dbPath = ":memory:";
	if (options.appManagedPassword) {
		if (!postgresUrl) {
			dbPath = join(scratchDir, "people.sqlite");
			initDb(dbPath);
		}
		await setOwnerPassword(createOwnerPasswordVerifierStore(), OWNER_PASSWORD);
		if (!postgresUrl) closeDb();
	}
	// With no console origin the authorize route renders the server's own picker
	// and starts no hand-off. A world has a console, so a person's approval
	// starts the challenge the console would read.
	const referenceOrigin = process.env.PDPP_REFERENCE_ORIGIN;
	process.env.PDPP_REFERENCE_ORIGIN = "http://console.people.invalid";
	const credentialKey = process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
	if (options.credentialCaptureTest) {
		process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "throwaway-people-capture-fixture";
	}
	const ownerLive = createLiveRevisions();
	const liveDir = process.env.PDPP_DATA_DIR ?? tmpdir();
	registerDefaultLiveTopics(ownerLive, {
		appConfigPath: join(liveDir, "people-world-app-config.json"),
		autostartPath: join(liveDir, "people-world-autostart.json"),
		remoteAccessPath: join(liveDir, "people-world-remote-access.json"),
	});
	const server = await startServer({
		asPort: 0,
		autoEnrollEligibleSchedules: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		dbPath,
		importBaseDir: join(scratchDir, "imports"),
		ownerLive,
		...(options.appManagedPassword
			? {}
			: { ownerAuthPassword: OWNER_PASSWORD }),
		preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
		quiet: true,
		rsPort: 0,
		...TEST_INTROSPECTION_SERVER_OPTS,
		...(options.providerAuth
			? {
					configuredProviderAuthConnectorKeys: [...options.providerAuth.configuredConnectorKeys],
					...(options.providerAuth.exchanger ? { providerAuthExchanger: options.providerAuth.exchanger } : {}),
				}
			: {}),
		...(options.signInLimit ? { ownerAuthLoginRateLimit: options.signInLimit } : {}),
		...(options.reachability ? { reachability: options.reachability } : {}),
		...(options.configuredPublicAddress ? { configuredPublicAddress: options.configuredPublicAddress } : {}),
		...(options.connectorInstallService ? { connectorInstallService: options.connectorInstallService } : {}),
		...(options.appConfigStore ? { appConfigStore: options.appConfigStore } : {}),
		...(options.autostartStore ? { autostartStore: options.autostartStore } : {}),
		startClientEventDeliveryWorker: false,
		...(options.credentialCaptureTest ? {
			staticSecretCredentialProber: () => Promise.resolve({ ok: true as const, skipped: true as const }),
		} : {}),
		storageBackend: postgresUrl ? "postgres" : "sqlite",
		...(options.webPushSubscriptionStore
			? { webPushSubscriptionStore: options.webPushSubscriptionStore }
			: {}),
		webPushConfig: {
			enabled: true as const,
			privateKey: VAPID_PRIVATE,
			publicKey: VAPID_PUBLIC,
			subject: "mailto:people@example.invalid",
			unavailableReason: null,
		},
	});
	const asUrl = `http://localhost:${server.asPort}`;
	const rsUrl = `http://localhost:${server.rsPort}`;
	const credentialSourceA = options.appManagedPassword ? "app" : "env";
	const close = async () => {
		await closeTestServer(server);
		const { timedOut } = await server.controller.drainActiveRuns(10_000);
		if (referenceOrigin === undefined) delete process.env.PDPP_REFERENCE_ORIGIN;
		else process.env.PDPP_REFERENCE_ORIGIN = referenceOrigin;
		if (options.credentialCaptureTest) {
			if (credentialKey === undefined) {
				delete process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
			} else {
				process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = credentialKey;
			}
		}
		if (postgresUrl) {
			await closePostgresStorage();
		} else {
			closeDb();
		}
		if (timedOut === 0) await rm(scratchDir, { force: true, recursive: true });
		if (dataDir) {
			delete process.env.PDPP_DATA_DIR;
			await rm(dataDir, { force: true, recursive: true });
		}
		if (realHome === undefined) delete process.env.HOME;
		else process.env.HOME = realHome;
		await rm(homeDir, { force: true, recursive: true });
		assert.equal(timedOut, 0, "syncs must end before removing the world’s imports");
	};
	try {
		assert.equal(
			isPostgresStorageBackend(),
			Boolean(postgresUrl),
			"the world must run on the selected backend",
		);
		if (options.isolateSummaryEvidenceForReplay) {
			// First periodic tick is 60 seconds after boot. Stop it before the fixture
			// seeds a person, then drain the immediately scheduled startup writer.
			// Both can otherwise upsert A's evidence while a refused B call is in flight.
			server.stopConnectorMaintenanceSweep();
			await server.startupSummaryEvidenceSweepDone;
		}
		const manifest = gmailManifest();
		await registerConnector(manifest);
		await registerConnector(uploadManifest());
		const urls = { asUrl, rsUrl };
		if (options.soloOwner) {
			const sessionA = await signInAs(asUrl, "", OWNER_PASSWORD);
			const A = await seedPerson(urls, "A", sessionA, manifest);
			return {
				asUrl,
				backend: postgresUrl ? "postgres" : "sqlite",
				credentialSource: { A: credentialSourceA, B: "app" },
				dbPath,
				close,
				ownerLive,
				people: { A },
				rsUrl,
				server,
			};
		}
		await seedSignInNames();
		await markInvitingAllowed();
		const sessionA = await signInAs(asUrl, SIGN_IN_NAMES.A, OWNER_PASSWORD);
		const sessionB = await signInAs(asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
		const A = await seedPerson(urls, "A", sessionA, manifest);
		await options.beforeSecondPersonData?.(asUrl, A);
		const B = await seedPerson(urls, "B", sessionB, manifest);
		return {
			asUrl,
			backend: postgresUrl ? "postgres" : "sqlite",
			credentialSource: { A: credentialSourceA, B: "app" },
			dbPath,
			close,
			ownerLive,
			people: { A, B },
			rsUrl,
			server,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/**
 * Three scheduled syncs of a person's connection that each waited on that person, through the
 * events the scheduler writes, so the scheduled-waits read has the connection to answer with.
 */
export async function seedScheduledOwnerWaits(person: Pick<Person, "id" | "connectorId" | "connectionId">): Promise<void> {
	for (const n of [1, 2, 3]) {
		const runId = `run_people_${person.id}_scheduled_wait_${n}`;
		await emitSpineEvent({
			actor_id: person.connectorId,
			actor_type: "runtime",
			data: {
				boot_epoch: BOOT_EPOCH,
				connection_id: person.connectionId,
				connector_instance_id: person.connectionId,
				seq: 1,
				source: { id: person.connectorId, kind: "connector" },
				trigger_kind: "scheduled",
			},
			event_id: `evt_${runId}_started`,
			event_type: "run.started",
			object_id: runId,
			object_type: "run",
			run_id: runId,
			status: "started",
		});
		await emitSpineEvent({
			data: { connector_instance_id: person.connectionId },
			event_type: SCHEDULED_OWNER_WAIT_EVENT,
			run_id: runId,
		});
	}
}
