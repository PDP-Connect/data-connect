// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Several people on one install: the places where the wrong person succeeds.
 * The shared world calls initPostgresStorage when a Postgres test URL is set.
 *
 * Person A is the configured owner. Person B is a second person with a real
 * session. Every test asserts what the product SHOULD do when B acts on A's
 * thing. Entries in `fixtures/people/people-tests.json` say which of them are
 * red today (`known_red`, with the slice that fixes it) and which already hold
 * (`green_guard`). See `helpers/people/known-red.ts` for the ratchet.
 *
 * FACTS §7 numbers the places P1 to P10. The password (P5) and push (P6)
 * places run their own worlds in `people-risk-password.test.ts` and
 * `people-risk-push.test.ts`, because each needs a different server set-up.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { emitSpineEvent, listSpineEventsPage } from "../lib/spine.ts";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { lexicalIndexBackfillForManifest } from "../server/search.ts";
import { sqlAll } from "../server/stores/people-store.ts";
import { configureSemanticBackend, getSemanticBackend, makeStubBackend } from "../server/search-semantic.ts";
import { createWebPushSubscriptionStore, fanoutTestWebPush, type WebPushSender } from "../server/web-push-notifications.ts";
import { createAutostartStore, isCommandFileName } from "../server/autostart-store.ts";
import { createConnectorInstallStore } from "../server/connector-install/index.ts";
import { getGrantPackageAccess, introspect, registerConnector } from "../server/auth.ts";
import { createPostgresProviderAppConfigStore, createSqliteProviderAppConfigStore } from "../server/stores/provider-app-config-store.ts";
import { computeHostedMcpDecisionDigest, type HostedMcpConsentChallengeModel } from "../server/routes/as-consent-ui-helpers.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import { installCollectionProfiles } from "./helpers/installed-collection-profiles.ts";

import { canonicalCollectorQueuePath } from "../../packages/local-collector/src/durable-state.ts";
import { purgeLocalBrowserProfiles } from "../server/browser-profile-purge.ts";
import {
	actAs,
	credentialActor,
	personActor,
} from "./helpers/people/actors.ts";
import {
	type ConsoleHarness,
	startConsoleHarness,
} from "./helpers/people/console-harness.ts";
import {
	peopleTest,
	registerCompletenessCheck,
} from "./helpers/people/known-red.ts";
import { B_PASSWORD, gmailManifest, OWNER_PASSWORD, signInAs, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";
import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import { issueOwnerToken } from "../server/auth.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { createConnectorInstanceConfigStore } from "../server/stores/connector-instance-config-store.ts";


let world: PeopleWorld;
let consoleHarness: ConsoleHarness;
let autostartDir: string;
let startMinimized = false;
const appConfigStore = {
	loadEnvelope: async () => ({ config: { startMinimized }, revision: "test-1" }),
	patchField: async (patch: { value: boolean }, revision: string) => {
		assert.equal(revision, "test-1");
		assert.deepEqual(patch, { field: "startMinimized", value: true });
		startMinimized = patch.value;
		return { config: { startMinimized }, revision: "test-2" };
	},
};
let remoteEnabled = true;
let notifyStopped = () => {};
const reachabilityService = {
	publishedOrigins: () => [],
	mayCarryOutsideRequests: () => false,
	routeReference: (id: string, generation: number) => ({ id, generation, kind: "durable" }),
	authorizeDisconnect: async () => {},
	stop: async () => { remoteEnabled = false; notifyStopped(); },
	reconcileAfterRestart: async () => ({ confirmed: [], unconfirmed: [] }),
};

before(async () => {
	autostartDir = await mkdtemp(join(tmpdir(), "people-autostart-"));
	world = await startPeopleWorld({
		autostartStore: createAutostartStore(autostartDir, () => {}, { pollIntervalMs: 10, timeoutMs: 3000 }),
		reachability: { service: reachabilityService as never, usage: () => { throw new Error("unused"); } },
		appConfigStore: appConfigStore as never,
	});
	consoleHarness = await startConsoleHarness(world);
});

after(async () => {
	await world.close();
	await rm(autostartDir, { recursive: true, force: true });
});

const A = () => world.people.A;
const B = () => world.people.B;
const asB = () => actAs(world, personActor(world, "B"));

async function logoutWithCsrf(cookie: string): Promise<void> {
	const loginPage = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: cookie } });
	const csrfCookie = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie);
	const response = await fetch(`${world.asUrl}/owner/logout`, {
		method: "POST",
		body: new URLSearchParams({ _csrf: csrfCookie.slice("pdpp_owner_csrf=".length) }),
		headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: `${cookie}; ${csrfCookie}` },
		redirect: "manual",
	});
	assert.equal(response.status, 302);
}

test("foreign record reads never map another person's connection", async (t) => {
	if (world.backend !== "sqlite") return t.skip("SQLite permits malformed binding JSON for this mapping probe");
	const [row] = await sqlAll<{ source_binding_json: string }>("SELECT source_binding_json FROM connector_instances WHERE connector_instance_id = ?", [A().connectionId]);
	assert.ok(row);
	const a = actAs(world, credentialActor("A", A().subject, "owner_token"));
	const b = actAs(world, credentialActor("B", B().subject, "owner_token"));
	const path = `/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${A().connectionId}`;
	assert.equal((await a.rs(path)).status, 200, "control: A can read the connection");
	await sqlAll("UPDATE connector_instances SET source_binding_json = ? WHERE connector_instance_id = ? RETURNING connector_instance_id", ["invalid-json", A().connectionId]);
	try {
		const foreign = await b.rs(path);
		const missing = await b.rs(path.replace(A().connectionId, "missing-unmapped-connection"));
		assert.equal(missing.status, 404);
		assert.equal(foreign.status, missing.status, "foreign row was loaded and mapped");
	} finally {
		await sqlAll("UPDATE connector_instances SET source_binding_json = ? WHERE connector_instance_id = ? RETURNING connector_instance_id", [row.source_binding_json, A().connectionId]);
	}
});

test("live revisions give a member only their own counter, and an admin also the install-wide ones", async () => {
	const revisionsOf = async (person: "A" | "B") => {
		const reply = await actAs(world, credentialActor(person, world.people[person].subject, "owner_token")).rs("/v1/owner/live/revisions");
		assert.equal(reply.status, 200, `control: ${person} reads the live revisions`);
		return (reply.body as { data: { revisions: Record<string, string> } }).data.revisions;
	};
	const admin = await revisionsOf("A");
	assert.ok(Object.keys(admin).some((topic) => topic !== "app-reads"), "control: the admin gets the install-wide topics");
	const member = await revisionsOf("B");
	assert.deepEqual(Object.keys(member), ["app-reads"], "B gets only the counter of B's own app reads");
	assert.ok(member["app-reads"], "control: B's app has read once, so B's counter has a value");
	const aRead = await fetch(
		`${world.rsUrl}/v1/streams/messages/records?connection_id=${encodeURIComponent(world.people.A.connectionId)}&limit=1`,
		{ headers: { Authorization: `Bearer ${world.people.A.app.accessToken}` } },
	);
	assert.equal(aRead.status, 200, "control: A's app reads A's own data");
	assert.notEqual((await revisionsOf("A"))["app-reads"], admin["app-reads"], "control: A's read moves A's counter");
	assert.equal((await revisionsOf("B"))["app-reads"], member["app-reads"], "B's counter has not moved: A's activity cannot move it");
});

peopleTest("sign-out-removes-this-browsers-push-registration", async () => {
	const endpoint = "https://push.example.invalid/sub/shared-browser";
	const store = createWebPushSubscriptionStore();
	await store.upsert(A().subject, { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } });
	const [legacy] = await sqlAll<{ owner_session_hash: string | null }>(
		"SELECT owner_session_hash FROM web_push_subscriptions WHERE owner_subject_id = ? AND endpoint = ?",
		[A().subject, endpoint],
	);
	assert.equal(legacy?.owner_session_hash, null, "simulate a pre-binding subscription which has no safe session attribution");
	const aCookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
	const loginPage = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: aCookie } });
	const csrfCookie = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie, "control: the sign-out form has a CSRF cookie");
	const csrf = csrfCookie.slice("pdpp_owner_csrf=".length);
	const logout = await fetch(`${world.asUrl}/owner/logout`, {
		method: "POST", body: new URLSearchParams({ _csrf: csrf }), redirect: "manual",
		headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: `${aCookie}; ${csrfCookie}` },
	});
	assert.equal(logout.status, 302, "control: A signs out through the normal CSRF form without a browser DELETE");
	try {
		const bCookie = await signInAs(world.asUrl, "bea", B_PASSWORD);
		const bRegistration = await fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
			method: "POST", body: JSON.stringify({ subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } }), headers: { "Content-Type": "application/json", Cookie: bCookie },
		});
		assert.equal(bRegistration.status, 201, "control: B signs in and registers the same browser");
		const config = { enabled: true as const, privateKey: "fixture", publicKey: "fixture", subject: "mailto:test@example.invalid", unavailableReason: null };
		const delivered: string[] = [];
		const sender = async (subscription: { endpoint: string }) => { delivered.push(subscription.endpoint); };
		await fanoutTestWebPush({ config, ownerSubjectId: A().subject, sender, store });
		const deliveredToA = delivered.includes(endpoint);
		assert.ok(delivered.includes(A().pushEndpoint), "control: A still receives alerts on another device");
		delivered.length = 0;
		await fanoutTestWebPush({ config, ownerSubjectId: B().subject, sender, store });
		assert.ok(delivered.includes(endpoint), "control: B's alert reaches the shared browser");
		assert.equal(deliveredToA, false, "sign-out left this browser's push registration active for A");
	} finally {
		await store.revoke(A().subject, endpoint);
		await store.revoke(B().subject, endpoint);
	}
});

test("a revoked owner session stops only its bound push registration", async () => {
	const endpoint = "https://push.example.invalid/sub/bound-session-signout";
	const aCookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
	const sessionId = aCookie.slice(aCookie.indexOf("=") + 1);
	const sessionHash = createHash("sha256").update(sessionId).digest("base64url");
	const registration = { subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } };
	const register = await fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
		method: "POST", body: JSON.stringify(registration),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: aCookie },
	});
	assert.equal(register.status, 201);
	const [binding] = await sqlAll<{ owner_session_hash: string | null }>(
		"SELECT owner_session_hash FROM web_push_subscriptions WHERE owner_subject_id = ? AND endpoint = ?",
		[A().subject, endpoint],
	);
	assert.equal(binding?.owner_session_hash, sessionHash, "registration stores the hash from the authenticated session");
	const loginPage = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: aCookie } });
	const csrfCookie = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie);
	const logout = await fetch(`${world.asUrl}/owner/logout`, {
		method: "POST",
		body: new URLSearchParams({ _csrf: csrfCookie.slice("pdpp_owner_csrf=".length) }),
		headers: {
			Accept: "text/html",
			"Content-Type": "application/x-www-form-urlencoded",
			Cookie: `${aCookie}; ${csrfCookie}`,
		},
		redirect: "manual",
	});
	assert.equal(logout.status, 302, "logout remains the ordinary form-backed CSRF route; no browser DELETE is sent");
	try {
		const store = createWebPushSubscriptionStore();
		const config = { enabled: true as const, privateKey: "fixture", publicKey: "fixture", subject: "mailto:test@example.invalid", unavailableReason: null };
		const delivered: string[] = [];
		const sender = async (subscription: { endpoint: string }) => { delivered.push(subscription.endpoint); };
		await fanoutTestWebPush({ config, ownerSubjectId: A().subject, sender, store });
		assert.ok(delivered.includes(A().pushEndpoint), "another A session remains registered");
		assert.equal(delivered.includes(endpoint), false, "logout's durable session revocation suppresses the bound row");

		const bCookie = await signInAs(world.asUrl, "bea", B_PASSWORD);
		const bRegistration = await fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
			method: "POST", body: JSON.stringify(registration),
			headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: bCookie },
		});
		assert.equal(bRegistration.status, 201);
		delivered.length = 0;
		await fanoutTestWebPush({ config, ownerSubjectId: B().subject, sender, store });
		assert.ok(delivered.includes(endpoint), "B can register and receive the shared browser endpoint");
	} finally {
		await createWebPushSubscriptionStore().revoke(A().subject, endpoint);
		await createWebPushSubscriptionStore().revoke(B().subject, endpoint);
	}
});

test("logout during push preparation blocks the old session and preserves reassigned owners", async () => {
	const endpoint = "https://push.example.invalid/sub/gated-signout";
	const registration = { subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } };
	const aCookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
	const register = async (cookie: string) => fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
		method: "POST", body: JSON.stringify(registration),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
	});
	assert.equal((await register(aCookie)).status, 201);
	let markLookupStarted!: () => void;
	let releaseLookup!: () => void;
	const lookupStarted = new Promise<void>((resolve) => { markLookupStarted = resolve; });
	const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
	const dispatched: string[] = [];
	const sender: WebPushSender = async (subscription, _payload, _config, guard) => {
		if (subscription.endpoint === endpoint) {
			markLookupStarted();
			await lookupGate;
		}
		if (!guard || !(await guard.isStillEligible())) return false;
		dispatched.push(subscription.endpoint);
		return true;
	};
	const config = { enabled: true as const, privateKey: "fixture", publicKey: "fixture", subject: "mailto:test@example.invalid", unavailableReason: null };
	const store = createWebPushSubscriptionStore();
	const oldFanout = fanoutTestWebPush({ config, ownerSubjectId: A().subject, sender, store });
	try {
		await lookupStarted;
		await logoutWithCsrf(aCookie);
		const newACookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
		assert.equal((await register(newACookie)).status, 201, "A can rebind the same endpoint to a new session");
		const bCookie = await signInAs(world.asUrl, "bea", B_PASSWORD);
		assert.equal((await register(bCookie)).status, 201, "B can register the shared endpoint independently");
		releaseLookup();
		const staleResult = await oldFanout;
		assert.equal(staleResult.attempted, 1, "only A's still-active other session reaches dispatch");
		assert.equal(staleResult.sent, 1);
		assert.equal(dispatched.includes(endpoint), false, "the prepared A send is stopped after logout and reassignment");

		dispatched.length = 0;
		await fanoutTestWebPush({ config, ownerSubjectId: A().subject, sender, store });
		assert.ok(dispatched.includes(endpoint), "A's new registration is eligible");
		assert.ok(dispatched.includes(A().pushEndpoint), "A's other session remains eligible");
		dispatched.length = 0;
		await fanoutTestWebPush({ config, ownerSubjectId: B().subject, sender, store });
		assert.ok(dispatched.includes(endpoint), "B's registration is eligible");
	} finally {
		releaseLookup();
		await oldFanout;
		await store.revoke(A().subject, endpoint);
		await store.revoke(B().subject, endpoint);
	}
});

test("late permanent send failure cannot revoke a same-owner registration rebound during dispatch", async () => {
	const endpoint = "https://push.example.invalid/sub/rebound-in-flight";
	const registration = { subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } };
	const oldCookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
	const register = async (cookie: string) => fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
		method: "POST", body: JSON.stringify(registration),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
	});
	assert.equal((await register(oldCookie)).status, 201);
	const [oldRegistration] = await sqlAll<{ updated_at: string }>(
		"SELECT updated_at FROM web_push_subscriptions WHERE owner_subject_id = ? AND endpoint = ?",
		[A().subject, endpoint],
	);
	let markDispatched!: () => void;
	let releaseResult!: () => void;
	const dispatchStarted = new Promise<void>((resolve) => { markDispatched = resolve; });
	const resultGate = new Promise<void>((resolve) => { releaseResult = resolve; });
	const sender: WebPushSender = async (subscription, _payload, _config, guard) => {
		if (subscription.endpoint === endpoint) {
			if (!guard || !(await guard.isStillEligible())) return false;
			guard.markDispatchStarted();
			markDispatched();
			await resultGate;
			const error = new Error("old endpoint is gone") as Error & { statusCode: number };
			error.statusCode = 410;
			throw error;
		}
		if (!guard || !(await guard.isStillEligible())) return false;
		return true;
	};
	const store = createWebPushSubscriptionStore();
	const config = { enabled: true as const, privateKey: "fixture", publicKey: "fixture", subject: "mailto:test@example.invalid", unavailableReason: null };
	const inFlight = fanoutTestWebPush({ config, ownerSubjectId: A().subject, sender, store });
	try {
		await dispatchStarted;
		await logoutWithCsrf(oldCookie);
		const newCookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
		assert.equal((await register(newCookie)).status, 201);
		await sqlAll("UPDATE web_push_subscriptions SET updated_at = ? WHERE owner_subject_id = ? AND endpoint = ? RETURNING id", [oldRegistration?.updated_at, A().subject, endpoint]);
		const newSessionId = newCookie.slice(newCookie.indexOf("=") + 1);
		const newSessionHash = createHash("sha256").update(newSessionId).digest("base64url");
		releaseResult();
		await inFlight;
		const [rebound] = await sqlAll<{ last_failure_at: string | null; last_success_at: string | null; owner_session_hash: string | null; revoked_at: string | null }>(
			"SELECT last_failure_at, last_success_at, owner_session_hash, revoked_at FROM web_push_subscriptions WHERE owner_subject_id = ? AND endpoint = ?",
			[A().subject, endpoint],
		);
		assert.equal(rebound?.owner_session_hash, newSessionHash);
		assert.equal(rebound?.last_failure_at, null, "the old failure does not write to the new registration");
		assert.equal(rebound?.last_success_at, null);
		assert.equal(rebound?.revoked_at, null, "the stale 410 response does not revoke the new registration");
	} finally {
		releaseResult();
		await inFlight;
		await store.revoke(A().subject, endpoint);
	}
});

test("an expired but unrevoked owner session keeps its existing push registration", async () => {
	const endpoint = "https://push.example.invalid/sub/expired-session";
	const aCookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
	const sessionId = aCookie.slice(aCookie.indexOf("=") + 1);
	const sessionHash = createHash("sha256").update(sessionId).digest("base64url");
	const registration = await fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
		method: "POST",
		body: JSON.stringify({ subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: aCookie },
	});
	assert.equal(registration.status, 201);
	const [session] = await sqlAll<{ expires_at: number; revoked_at: number | null }>(
		"SELECT expires_at, revoked_at FROM owner_sessions WHERE id_hash = ?",
		[sessionHash],
	);
	assert.ok(session);
	assert.equal(session.revoked_at, null);
	try {
		await sqlAll("UPDATE owner_sessions SET expires_at = 1 WHERE id_hash = ? RETURNING id_hash", [sessionHash]);
		const delivered: string[] = [];
		await fanoutTestWebPush({
			config: { enabled: true, privateKey: "fixture", publicKey: "fixture", subject: "mailto:test@example.invalid", unavailableReason: null },
			ownerSubjectId: A().subject,
			sender: async (subscription) => { delivered.push(subscription.endpoint); },
			store: createWebPushSubscriptionStore(),
		});
		assert.ok(delivered.includes(endpoint), "expiry alone does not revoke the durable push row");
	} finally {
		await sqlAll("UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ? RETURNING id_hash", [session.expires_at, sessionHash]);
		await createWebPushSubscriptionStore().revoke(A().subject, endpoint);
	}
});

test("unbound legacy push rows keep their existing delivery behavior", async () => {
	const endpoint = "https://push.example.invalid/sub/legacy-unbound";
	const store = createWebPushSubscriptionStore();
	await store.upsert(A().subject, { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } });
	const [row] = await sqlAll<{ owner_session_hash: string | null }>(
		"SELECT owner_session_hash FROM web_push_subscriptions WHERE owner_subject_id = ? AND endpoint = ?",
		[A().subject, endpoint],
	);
	assert.equal(row?.owner_session_hash, null, "legacy registrations remain explicitly unbound");
	try {
		const delivered: string[] = [];
		await fanoutTestWebPush({
			config: { enabled: true, privateKey: "fixture", publicKey: "fixture", subject: "mailto:test@example.invalid", unavailableReason: null },
			ownerSubjectId: A().subject,
			sender: async (subscription) => { delivered.push(subscription.endpoint); },
			store,
		});
		assert.ok(delivered.includes(endpoint), "unbound rows remain eligible for delivery");
	} finally {
		await store.revoke(A().subject, endpoint);
	}
});

test("push registration does not reveal another person's existing endpoint", async () => {
	const a = actAs(world, personActor(world, "A"));
	const before = await a.as("/_ref/web-push/subscriptions");
	assert.equal(before.status, 200);
	assert.ok(before.text.includes(A().pushEndpoint), "control: A owns the endpoint");
	const register = (endpoint: string) => asB().as("/_ref/web-push/subscriptions", {
		method: "POST", body: { subscription: { endpoint, keys: { auth: "fixture-auth", p256dh: "fixture-key" } } },
	});
	const fresh = await register("https://push.example.invalid/sub/review-new-b");
	const existing = await register(A().pushEndpoint);
	assert.equal(fresh.status, 201, "control: B can register a fresh endpoint");
	assert.equal(existing.status, fresh.status, "registration reveals another person's prior endpoint");
	const normalized = (body: unknown) => {
		const result = structuredClone(body) as { subscription: Record<string, unknown> };
		for (const field of ["id", "endpoint", "endpoint_redacted", "created_at", "updated_at"]) delete result.subscription[field];
		return result;
	};
	assert.deepEqual(normalized(existing.body), normalized(fresh.body), "the responses differ beyond B's own endpoint and new metadata");
	const after = await a.as("/_ref/web-push/subscriptions");
	assert.deepEqual(after.body, before.body, "B must not move or change A's subscription");
});

test("historical ownership cannot authorize another person's live run", async () => {
	const run = "run_history_live_collision";
	await emitSpineEvent({
		data: { boot_epoch: "00000000-0000-4000-8000-000000000099", connector_instance_id: A().connectionId, seq: 1 }, event_type: "run.started",
		object_id: run, object_type: "run", run_id: run, status: "started",
	});
	assert.equal((await listSpineEventsPage("run", run, { limit: 1, subjectId: A().subject })).events.length, 1);
	const controller = world.server.controller as unknown as {
		getActiveRunOwnerSubjectId: (id: string) => string | null;
		getPendingInteraction: (id: string) => unknown;
		respondToInteraction: (...args: unknown[]) => unknown;
	};
	const previous = {
		getActiveRunOwnerSubjectId: controller.getActiveRunOwnerSubjectId,
		getPendingInteraction: controller.getPendingInteraction,
		respondToInteraction: controller.respondToInteraction,
	};
	let responses = 0;
	controller.getActiveRunOwnerSubjectId = (id) => id === run ? B().subject : null;
	controller.getPendingInteraction = (id) => id === run ? {
		connector_id: B().connectorId, interaction_id: "b-private-interaction", kind: "otp", run_id: run,
	} : null;
	controller.respondToInteraction = () => { responses++; return { status: "success" }; };
	try {
		assert.equal((await asB().as(`/_ref/inbox/${run}.json`)).status, 200, "control: B owns the live interaction");
		const a = actAs(world, personActor(world, "A"));
		const foreign = await a.as(`/_ref/inbox/${run}.json`);
		const absent = await a.as("/_ref/inbox/run_missing_collision.json");
		assert.equal(foreign.status, absent.status, "historical A event must not authorize B's live interaction");
		assert.ok(!foreign.text.includes("b-private-interaction"));
		const answer = await a.as(`/_ref/runs/${run}/interaction`, { method: "POST", body: { interaction_id: "b-private-interaction", status: "success" } });
		assert.equal(answer.status, 404);
		assert.equal(responses, 0);
	} finally {
		Object.assign(controller, previous);
	}
});

test("both recovery exports require a fresh admin proof and reject mixed credentials without CSRF", async () => {
	const dataDir = process.env.PDPP_DATA_DIR;
	assert.ok(dataDir);
	const commandDir = join(dataDir, "recovery-export-commands");
	const resultDir = join(dataDir, "recovery-export-results");
	await mkdir(commandDir, { recursive: true });
	await mkdir(resultDir, { recursive: true });
	const watcher = watch(commandDir, (_event, name) => {
		if (!name?.endsWith(".json")) return;
		void readFile(join(commandDir, name), "utf8").then(async (text) => {
			const command = JSON.parse(text) as { commandId: string };
			await writeFile(join(resultDir, name), JSON.stringify({ commandId: command.commandId, status: "succeeded", code: "fixture-code", expiresAt: new Date(Date.now() + 60_000).toISOString() }));
		}).catch(() => {});
	});
	const key = process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
	process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test-recovery-kit-key";
	const request = (path: string, token: string, password?: string, cookie?: string) => fetch(`${world.rsUrl}${path}`, {
		body: JSON.stringify(password === undefined ? {} : { password }), method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(cookie ? { Cookie: cookie } : {}) },
		signal: AbortSignal.timeout(5000),
	});
	try {
		const failures: string[] = [];
		for (const route of ["/v1/owner/recovery-key/export", "/v1/owner/recovery-kit/export"]) {
			const nonadmin = await request(route, B().ownerToken, "anything");
			const noProof = await request(route, A().ownerToken);
			const wrongProof = await request(route, A().ownerToken, "incorrect password");
			const proven = await request(route, A().ownerToken, OWNER_PASSWORD);
			const mixed = await request(route, A().app.accessToken, OWNER_PASSWORD, A().sessionCookie);
			const mixedOwner = await request(route, A().ownerToken, OWNER_PASSWORD, A().sessionCookie);
			if (nonadmin.status !== 403) failures.push(`${route}: non-admin got ${nonadmin.status}`);
			if (noProof.status !== 401) failures.push(`${route}: no proof got ${noProof.status}`);
			if (wrongProof.status !== 401) failures.push(`${route}: incorrect proof got ${wrongProof.status}`);
			if (proven.status !== 200) failures.push(`${route}: valid proof got ${proven.status}`);
			if (mixed.status !== 403) failures.push(`${route}: mixed app/cookie got ${mixed.status}`);
			if (mixedOwner.status !== 403) failures.push(`${route}: mixed owner/cookie without CSRF got ${mixedOwner.status}`);
		}
		assert.deepEqual(failures, []);
	} finally {
		watcher.close();
		if (key === undefined) delete process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
		else process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = key;
	}
});

test("console recovery export uses the current person's session after another warms the bearer cache", async () => {
	const key = process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
	process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test-recovery-kit-key";
	try {
		await consoleHarness.asRequest("A", () => consoleHarness.ownerToken.getOwnerToken());
		const denied = await consoleHarness.asRequest("B", () => consoleHarness.exportRecoveryKitAction(OWNER_PASSWORD));
		await consoleHarness.asRequest("B", () => consoleHarness.ownerToken.getOwnerToken());
		const allowed = await consoleHarness.asRequest("A", () => consoleHarness.exportRecoveryKitAction(OWNER_PASSWORD));
		assert.equal(denied.ok, false, "non-admin must not export using the cached admin bearer");
		assert.equal(allowed.ok, true, "admin export must use their own session");
		assert.ok(allowed.code, "admin receives a recovery kit");
	} finally {
		if (key === undefined) delete process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
		else process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = key;
	}
});

peopleTest("review-10-live-token-belongs-to-its-active-maker", async () => {
	const a = actAs(world, personActor(world, "A"));
	const minted = await a.as("/_ref/owner-live/sessions", { method: "POST" });
	assert.equal(minted.status, 201, "control: A can mint a live token");
	const path = (minted.body as { events_path: string }).events_path;
	assert.ok(path.startsWith("/_ref/owner-live/"));
	const attach = async (cookie: string) => {
		const response = await fetch(`${world.asUrl}${path}`, {
			headers: { Accept: "text/event-stream", Cookie: cookie },
			signal: AbortSignal.timeout(5000),
		});
		await response.body?.cancel();
		return response.status;
	};
	assert.equal(await attach(A().sessionCookie), 200, "control: A can attach their own token");
	const foreignStatus = await attach(B().sessionCookie);
	let removedStatus: number;
	await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, A().subject]);
	try {
		removedStatus = await attach(B().sessionCookie);
	} finally {
		await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [A().subject]);
	}
	assert.deepEqual(
		[foreignStatus, removedStatus].filter((status) => status === 200),
		[],
		"live attach token is usable by another person or after its owner was removed",
	);
});

test("a pushed authorization request that names a person's connection is link-only until review", async () => {
	const parBody = (instanceId: string, purpose: string) => ({
		authorization_details: [{
			access_mode: "continuous", purpose_code: "https://pdpp.dev/purpose/personalization", purpose_description: purpose,
			source: { id: gmailManifest().source.id, kind: "connector" },
			streams: [{ fields: ["id"], instance_ids: [instanceId], name: "messages" }],
			type: "https://pdpp.dev/data-access",
		}],
		client_id: "longview",
	});
	const a = actAs(world, personActor(world, "A"));
	const b = asB();
	const seen = async (who: typeof a, purpose: string) => JSON.stringify((await who.as("/_ref/approvals")).body).includes(purpose);
	const post = (body: Record<string, unknown>) => actAs(world, personActor(world, "B")).as("/oauth/par", { method: "POST", body });
	const forA = await post(parBody(A().connectionId, "par-marker-for-a"));
	await post(parBody(B().connectionId, "par-marker-for-b"));
	const forNobody = await post(parBody("cin_nobody_has_this_connection", "par-marker-for-nobody"));
	const shape = (reply: { status: number; body: unknown }) => JSON.stringify({
		status: reply.status,
		keys: Object.keys((reply.body ?? {}) as object).sort(),
		error: ((reply.body ?? {}) as { error?: { code?: string } }).error?.code ?? null,
	});
	assert.equal(forA.status, 201, `control: the request that names A's connection is accepted: ${forA.text}`);
	assert.equal(shape(forNobody), shape(forA), "the answer for a connection nobody has is the same as for A's: no one can probe for a connection");
	// Naming a connection never puts an unreviewed request on anyone's list.
	assert.equal(await seen(a, "par-marker-for-a"), false, "A's own named request is link-only");
	assert.equal(await seen(b, "par-marker-for-a"), false, "B does not see a request that names A's connection");
	assert.equal(await seen(a, "par-marker-for-b"), false, "A does not see a request that names B's connection");
	assert.equal(await seen(b, "par-marker-for-b"), false, "B's own named request is link-only");
});

test("rebuilding the search index covers each person's own connection and invents no other", async () => {
	const manifest = gmailManifest() as unknown as Parameters<typeof lexicalIndexBackfillForManifest>[0] extends infer O
		? O extends { manifest?: infer M } ? NonNullable<M> : never
		: never;
	await lexicalIndexBackfillForManifest({ manifest: { ...manifest, connector_id: A().connectorId } });
	const indexed = await sqlAll<{ connector_instance_id: string; owner_subject_id: string | null }>(
		`SELECT DISTINCT m.connector_instance_id AS connector_instance_id, c.owner_subject_id AS owner_subject_id
		 FROM lexical_search_meta m LEFT JOIN connector_instances c ON c.connector_instance_id = m.connector_instance_id
		 WHERE m.connector_id = ?`,
		[A().connectorId],
	);
	const ids = indexed.map((row) => row.connector_instance_id);
	assert.ok(ids.includes(A().connectionId), "control: A's connection is indexed");
	assert.ok(ids.includes(B().connectionId), "B's connection is indexed too, under B's own connection id");
	assert.deepEqual(
		indexed.filter((row) => row.owner_subject_id === null).map((row) => row.connector_instance_id),
		[],
		"every indexed connection belongs to a person: none was made up under the install owner",
	);
});

test("run status answers a person only for runs of their own connections", async () => {
	const controller = world.server.controller as unknown as {
		getActiveRunOwnerSubjectId: (id: string) => string | null;
		findActiveRunByRunId: (id: string) => unknown;
	};
	const previous = {
		getActiveRunOwnerSubjectId: controller.getActiveRunOwnerSubjectId,
		findActiveRunByRunId: controller.findActiveRunByRunId,
	};
	const finished = "run_status_a_finished";
	const startedOnly = "run_status_a_started_only";
	const active = "run_status_a_active";
	const bootEpoch = "00000000-0000-4000-8000-0000000000a2";
	await emitSpineEvent({
		data: { boot_epoch: bootEpoch, connector_instance_id: A().connectionId, seq: 1 }, event_type: "run.started",
		object_id: finished, object_type: "run", run_id: finished, status: "started",
	});
	await emitSpineEvent({
		data: { connector_instance_id: A().connectionId, records_emitted: 1, seq: 2 }, event_type: "run.completed",
		object_id: finished, object_type: "run", run_id: finished, status: "succeeded",
	});
	await emitSpineEvent({
		data: { boot_epoch: bootEpoch, connector_instance_id: A().connectionId, seq: 1 }, event_type: "run.started",
		object_id: startedOnly, object_type: "run", run_id: startedOnly, status: "started",
	});
	controller.getActiveRunOwnerSubjectId = (id) => id === active ? A().subject : null;
	controller.findActiveRunByRunId = (id) => id === active ? {
		connector_id: A().connectorId, connector_instance_id: A().connectionId, run_id: active,
		started_at: "2026-01-01T00:00:00Z", trace_id: "trace_status_a_active",
	} : null;
	const a = actAs(world, personActor(world, "A"));
	const b = asB();
	const normalized = (body: unknown, id: string) => {
		const error = { ...(body as { error: Record<string, unknown> }).error };
		delete error.request_id;
		return JSON.stringify(error).replaceAll(id, "<run>");
	};
	try {
		for (const [label, run] of [["finished", finished], ["started-only", startedOnly], ["active", active]] as const) {
			assert.equal((await a.as(`/_ref/runs/${run}`)).status, 200, `control: A reads A's ${label} run`);
			const foreign = await b.as(`/_ref/runs/${run}`);
			const absent = await b.as("/_ref/runs/run_status_nobody_has_this");
			assert.equal(foreign.status, 404, `B gets nothing for A's ${label} run`);
			assert.equal(normalized(foreign.body, run), normalized(absent.body, "run_status_nobody_has_this"), `B cannot tell A's ${label} run from an absent one`);
			assert.ok(!foreign.text.includes(A().connectionId), `B's answer for A's ${label} run names no connection of A's`);
		}
	} finally {
		Object.assign(controller, previous);
	}
});

test("an owner can inspect, answer and cancel a just-started run before its first spine event", async () => {
	const controller = world.server.controller as unknown as {
		getActiveRunOwnerSubjectId: (id: string) => string | null;
		findActiveRunByRunId: (id: string) => unknown;
		getPendingInteraction: (id: string) => unknown;
		respondToInteraction: (...args: unknown[]) => unknown;
		cancelRun: (...args: unknown[]) => unknown;
	};
	const previous = {
		getActiveRunOwnerSubjectId: controller.getActiveRunOwnerSubjectId,
		findActiveRunByRunId: controller.findActiveRunByRunId,
		getPendingInteraction: controller.getPendingInteraction,
		respondToInteraction: controller.respondToInteraction,
		cancelRun: controller.cancelRun,
	};
	const run = "run_just_started_without_spine";
	let cancelled = 0;
	controller.getActiveRunOwnerSubjectId = (id) => id === run ? A().subject : null;
	controller.findActiveRunByRunId = (id) => id === run ? {
		connector_id: A().connectorId, connector_instance_id: A().connectionId, run_id: run,
		started_at: "2026-01-01T00:00:00Z", trace_id: "trace_just_started",
	} : null;
	controller.getPendingInteraction = (id) => id === run ? {
		connector_id: A().connectorId, interaction_id: "interaction_just_started", kind: "otp", run_id: run,
	} : null;
	controller.respondToInteraction = () => ({ status: "success" });
	controller.cancelRun = (id, subject) => { assert.equal(id, run); assert.equal(subject, A().subject); cancelled++; return { run_id: run, status: "cancel_requested" }; };
	const a = actAs(world, personActor(world, "A"));
	const b = asB();
	try {
		assert.equal((await listSpineEventsPage("run", run, { limit: 1, subjectId: A().subject })).events.length, 0);
		assert.equal((await a.as(`/_ref/runs/${run}`)).status, 200);
		assert.equal((await a.as(`/_ref/runs/${run}/interaction`, { method: "POST", body: { interaction_id: "interaction_just_started", status: "success" } })).status, 202);
		const foreign = await b.as(`/_ref/runs/${run}/cancel`, { method: "POST" });
		const absent = await b.as("/_ref/runs/run_missing_just_started/cancel", { method: "POST" });
		assert.equal(foreign.status, absent.status);
		const normalizedError = (body: unknown, id: string) => {
			const error = { ...(body as { error: Record<string, unknown> }).error };
			delete error.request_id;
			return JSON.stringify(error).replaceAll(id, "<run>");
		};
		assert.equal(normalizedError(foreign.body, run), normalizedError(absent.body, "run_missing_just_started"));
		assert.equal(cancelled, 0);
		assert.equal((await a.as(`/_ref/runs/${run}/cancel`, { method: "POST" })).status, 202);
		assert.equal(cancelled, 1);
	} finally {
		Object.assign(controller, previous);
	}
});

peopleTest("review-12-saved-explore-views-do-not-survive-sign-out", async () => {
	const savedViewsUrl = new URL("../../apps/console/src/app/(console)/explore/explore-saved-views.ts", import.meta.url);
	const { clearLegacySavedViewsAfterSignOut, parseSavedViews, SAVED_VIEWS_STORAGE_KEY, savedViewsStorageKey } = await import(savedViewsUrl.href);
	const storage = new Map<string, string>();
	storage.set(SAVED_VIEWS_STORAGE_KEY, JSON.stringify([{ id: "private", name: "A private view", href: "/explore?q=private" }]));
	assert.equal(parseSavedViews(storage.get(SAVED_VIEWS_STORAGE_KEY) ?? null)[0]?.name, "A private view", "control: A sees the saved view");
	const cookie = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
	const logout = await fetch(`${world.asUrl}/owner/logout`, {
		body: "{}", headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie }, method: "POST",
	});
	assert.equal(logout.status, 204, "control: A signs out");
	// The console applies this narrow cleanup after the same successful logout response.
	// Browser component coverage dispatches the actual form and verifies the wiring.
	const scoped = savedViewsStorageKey("person:b");
	storage.set(scoped, "B keeps their own view");
	clearLegacySavedViewsAfterSignOut?.(logout.status, { removeItem: (key: string) => { storage.delete(key); } });
	assert.equal(storage.get(scoped), "B keeps their own view");
	assert.equal((await asB().as("/_ref/connections")).status, 200, "control: B is signed in");
	const views = parseSavedViews(storage.get(SAVED_VIEWS_STORAGE_KEY) ?? null);
	assert.equal(views.length, 0, "B sees A's saved Explore view after sign-out");
});

peopleTest("review-13-semantic-query-cache-separates-people", async () => {
	const previous = getSemanticBackend();
	const base = makeStubBackend();
	let embeddings = 0;
	configureSemanticBackend({ ...base, embedQuery: (query) => { embeddings++; return base.embedQuery(query); } });
	const a = actAs(world, credentialActor("A", A().subject, "owner_token"));
	const b = actAs(world, credentialActor("B", B().subject, "owner_token"));
	try {
		const path = "/v1/search/semantic?q=review-thirteen-private-query";
		assert.equal((await a.rs(path)).status, 200, "control: A can search");
		assert.equal((await a.rs(path)).status, 200, "control: A can repeat the search");
		assert.equal(embeddings, 1, "control: repeated searches for A reuse A's embedding");
		assert.equal((await b.rs(path)).status, 200, "control: B can search");
		assert.equal(embeddings, 2, "B gets a separate cached query embedding");
		assert.equal((await b.rs(path)).status, 200, "control: B can repeat the search");
		assert.equal((await a.rs(path)).status, 200, "control: A can still search after B");
		assert.equal(embeddings, 2, "both people reuse their own cached query embedding");
	} finally {
		configureSemanticBackend(previous);
	}
});

peopleTest("review-8-deployment-requires-admin", async () => {
	const admin = actAs(world, personActor(world, "A"));
	assert.equal((await admin.as("/_ref/deployment")).status, 200, "control: admin can read deployment");
	const response = await asB().as("/_ref/deployment");
	assert.equal(response.status, 403, "non-admin can read deployment progress");
});

peopleTest("review-8-provider-app-settings-require-admin", async () => {
	const admin = actAs(world, personActor(world, "A"));
	const manifest = readShippedManifests().find((entry) => entry.file === "google_calendar.json");
	assert.ok(manifest);
	await registerConnector(manifest.manifest as Record<string, unknown>);
	// The app settings page offers the settings of installed connectors: install the calendar connector into the
	// server's own install store (its artifacts under that store's data directory), and put back what was there.
	const installStore = createConnectorInstallStore();
	const previousInstall = await installStore.getActive("google-calendar");
	assert.ok(installStore.dataDir, "the server's install store has a data directory");
	await installCollectionProfiles(installStore.dataDir, [manifest.manifest as Record<string, unknown>], installStore);
	const previousKey = process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
	process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "people-provider-settings-test-key";
	const group = "shared-google-oauth-app";
	const store = world.backend === "postgres" ? createPostgresProviderAppConfigStore() : createSqliteProviderAppConfigStore();
	const path = `/_ref/provider-app-config?identity_group=${group}`;
	const post = (client: ReturnType<typeof actAs>, value: string, secret: string) => client.as("/_ref/provider-app-config", {
		method: "POST", body: { identity_group: group, values: { client_id: value, client_secret: secret } },
	});
	try {
		assert.equal((await admin.as(path)).status, 200, "control: admin can read provider settings");
		const initial = await post(admin, "admin-fixture", "admin-secret");
		assert.equal(initial.status, 200, `control: admin can write provider settings: ${initial.text}`);
		const read = await asB().as(path);
		const write = await post(asB(), "non-admin-fixture", "non-admin-secret");
		const value = await store.get({ identityGroup: group, logicalKey: "client_id" });
		const secret = await store.get({ identityGroup: group, logicalKey: "client_secret" });
		const violations = [
			...(secret === "admin-secret" ? [] : ["write changed the shared client secret"]),
			...(read.status === 403 ? [] : [`read returned ${read.status}`]),
			...(write.status === 403 ? [] : [`write returned ${write.status}`]),
			...(value === "admin-fixture" ? [] : ["write changed the shared client ID"]),
		];
		assert.deepEqual(violations, [], `non-admin can access shared provider settings: ${violations.join(", ")}`);
	} finally {
		await store.delete({ identityGroup: group, logicalKey: "client_id" });
		await store.delete({ identityGroup: group, logicalKey: "client_secret" });
		if (previousKey === undefined) delete process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
		else process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = previousKey;
		if (previousInstall) await installStore.activate(previousInstall);
		else await installStore.deactivate("google-calendar");
	}
});

async function withInstalledGmail(fn: () => Promise<void>) {
	const store = createConnectorInstallStore();
	const connectorId = A().connectorId;
	const previous = await store.getActive(connectorId);
	await store.activate({
		activatedAt: "2026-01-01T00:00:00.000Z", bindings: {}, configDigest: "test", connectorId,
		digest: "test", entrypointPath: "test", entrypointSha256: "test", manifest: { connector_id: connectorId },
		manifestPath: "test", manifestSha256: "test", provenancePath: "test", provenanceSha256: "test",
		registry: "ghcr.io", repository: "test", root: "test", tier: null, version: null,
	});
	try { await fn(); }
	finally {
		if (previous) await store.activate(previous);
		else await store.deactivate(connectorId);
	}
}

async function uninstallAsAdmin(connectorKey: string) {
	const page = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: A().sessionCookie } });
	const csrfCookie = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie);
	const csrf = csrfCookie.slice("pdpp_owner_csrf=".length);
	return actAs(world, personActor(world, "A")).rs("/v1/owner/connector-install/uninstall", {
		method: "POST", headers: { Cookie: `${A().sessionCookie}; ${csrfCookie}`, "x-pdpp-csrf": csrf }, body: { connector_key: connectorKey },
	});
}

peopleTest("review-8-uninstall-does-not-disclose-foreign-run", async () => {
	await withInstalledGmail(async () => {
		const run = "review-8-private-run";
		await sqlAll("INSERT INTO controller_active_runs(connector_instance_id, connector_id, run_id, trace_id, scenario_id, started_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING run_id", ["review-8-instance", A().connectorId, run, "trace-review-8", "scenario-review-8", "2026-01-01T00:00:00Z"]);
		try {
			const response = await uninstallAsAdmin(A().connectorId);
			assert.equal(response.status, 409, `control: uninstall is refused while a run is active: ${response.text}`);
			assert.equal((response.body as { error: { code: string } }).error.code, "connector_run_active");
			assert.ok(!response.text.includes(run), "uninstall disclosed another person's active run");
		} finally {
			await sqlAll("DELETE FROM controller_active_runs WHERE run_id = ? RETURNING run_id", [run]);
		}
	});
});

peopleTest("review-8-uninstall-does-not-disclose-source-count", async () => {
	await withInstalledGmail(async () => {
		const response = await uninstallAsAdmin(A().connectorId);
		assert.equal(response.status, 409, `control: uninstall is refused while sources exist: ${response.text}`);
		assert.equal((response.body as { error: { code: string } }).error.code, "connector_in_use");
		assert.doesNotMatch(response.text, /\b\d+ (?:data )?sources?\b/, "uninstall disclosed the number of sources");
	});
});

test("recovery kit export requires an active admin owner bearer", async () => {
	const key = process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
	process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = "test-recovery-kit-key";
	const a = actAs(world, credentialActor("A", A().subject, "owner_token"));
	const b = actAs(world, credentialActor("B", B().subject, "owner_token"));
	const path = "/v1/owner/recovery-kit/export";
	try {
		assert.equal((await a.rs(path, { method: "POST", body: { password: OWNER_PASSWORD } })).status, 200);
		assert.equal((await b.rs(path, { method: "POST", body: { password: OWNER_PASSWORD } })).status, 403);
		const login = await fetch(`${world.asUrl}/owner/login`, { headers: { Accept: "text/html" } });
		const csrfCookie = login.headers.getSetCookie().find((cookie) => cookie.startsWith("pdpp_owner_csrf="))?.split(";")[0];
		const csrf = (await login.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
		assert.ok(csrfCookie && csrf, "control: sign-in page supplies a CSRF pair");
		const sessionExport = (session: string, token: string) => fetch(`${world.rsUrl}${path}`, {
			body: JSON.stringify({ _csrf: token, password: OWNER_PASSWORD }), method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: `${session}; ${csrfCookie}` },
		});
		assert.equal((await sessionExport(A().sessionCookie, csrf)).status, 200, "active admin session can export");
		assert.equal((await sessionExport(B().sessionCookie, csrf)).status, 403, "non-admin session cannot export");
		assert.equal((await sessionExport(A().sessionCookie, "invalid")).status, 403, "session export checks CSRF");
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, A().subject]);
		assert.equal((await a.rs(path, { method: "POST", body: { password: OWNER_PASSWORD } })).status, 401);
	} finally {
		await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [A().subject]);
		if (key === undefined) delete process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY;
		else process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = key;
	}
});

test("pending run interactions are available only to their owner", async () => {
	const controller = world.server.controller as unknown as {
		getActiveRunOwnerSubjectId: (runId: string) => string | null;
		getPendingInteraction: (runId: string) => unknown;
		respondToInteraction: (...args: unknown[]) => unknown;
	};
	const previous = {
		getActiveRunOwnerSubjectId: controller.getActiveRunOwnerSubjectId,
		getPendingInteraction: controller.getPendingInteraction,
		respondToInteraction: controller.respondToInteraction,
	};
	const run = "run_pending_isolation";
	let responses = 0;
	controller.getActiveRunOwnerSubjectId = (id) => id === run ? A().subject : null;
	controller.getPendingInteraction = (id) => id === run
		? { connector_id: "gmail", interaction_id: "interaction-private", kind: "otp", run_id: run }
		: null;
	controller.respondToInteraction = () => { responses++; return { status: "success" }; };
	const a = actAs(world, personActor(world, "A"));
	const b = asB();
	const calls = [
		{ path: `/_ref/inbox/${run}.json` },
		{ path: `/_ref/inbox/${run}` },
		{ path: `/_ref/inbox/${run}/respond`, method: "POST", body: { interaction_id: "interaction-private", data_json: "{}" } },
		{ path: `/_ref/inbox/${run}/dismiss`, method: "POST", body: { interaction_id: "interaction-private" } },
		{ path: `/_ref/runs/${run}/interaction`, method: "POST", body: { interaction_id: "interaction-private", status: "success" } },
		{ path: `/_ref/runs/${run}/run-interaction-stream/reach-failure`, method: "POST", body: { interaction_id: "wrong" } },
	] as const;
	try {
		assert.equal((await a.as(`/_ref/inbox/${run}.json`)).status, 200);
		assert.equal((await b.as(`/_ref/inbox/${run}.json`)).status, 404);
		assert.equal((await b.as(`/_ref/inbox/${run}`)).status, 404);
		assert.equal((await b.as(`/_ref/inbox/${run}/respond`, { method: "POST", body: { interaction_id: "interaction-private" } })).status, 404);
		assert.equal((await b.as(`/_ref/inbox/${run}/dismiss`, { method: "POST", body: { interaction_id: "interaction-private" } })).status, 404);
		assert.equal((await b.as(`/_ref/runs/${run}/interaction`, { method: "POST", body: { interaction_id: "interaction-private", status: "success" } })).status, 404);
		assert.equal((await b.as(`/_ref/runs/${run}/run-interaction-stream/reach-failure`, { method: "POST", body: { interaction_id: "wrong" } })).status, 404);
		for (const { path, ...init } of calls) {
			const foreign = await b.as(path, init);
			const absent = await b.as(path.replace(run, "unknown-run"), init);
			assert.equal(foreign.status, 404, path);
			assert.equal(foreign.status, absent.status, path);
			assert.equal((foreign.body as { error: { code: string } }).error.code, (absent.body as { error: { code: string } }).error.code);
			assert.ok(!foreign.text.includes("interaction-private"));
		}
		assert.equal(responses, 0);
		assert.equal((await a.as(`/_ref/runs/${run}/interaction`, { method: "POST", body: { interaction_id: "interaction-private", status: "success" } })).status, 202);
		assert.equal(responses, 1);
	} finally {
		controller.getActiveRunOwnerSubjectId = previous.getActiveRunOwnerSubjectId;
		controller.getPendingInteraction = previous.getPendingInteraction;
		controller.respondToInteraction = previous.respondToInteraction;
	}
});

/** Names from A's objects that must never appear in an answer given to B. */
function leakedFromA(text: string): string[] {
	const a = A();
	return [
		a.connectionId,
		a.collector.connectorInstanceId,
		a.recordKey,
		"private to a",
		a.runs.running,
		a.runs.finished,
		a.webhook.subscriptionId,
		a.app.grantId,
	].filter((needle) => text.includes(needle));
}

// P1. The console keeps one owner bearer for the whole process. B passes the
// session check and is then handed whatever bearer is cached.
peopleTest("P1-console-bearer-belongs-to-the-asking-person", async () => {
	await consoleHarness.asRequest("A", () =>
		consoleHarness.ownerToken.getOwnerToken(),
	);
	const tokenForB = await consoleHarness.asRequest("B", () =>
		consoleHarness.ownerToken.getOwnerToken(),
	);
	const response = await fetch(`${world.rsUrl}/v1/owner/connections`, {
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${tokenForB}`,
		},
	});
	const text = await response.text();
	assert.equal(
		response.status,
		200,
		`control: the bearer the console gave B's request must read connections at all, got ${response.status}`,
	);
	const seen = leakedFromA(text);
	assert.equal(
		seen.length,
		0,
		`the console gave B's request a bearer that reads A's connections: ${seen.join(", ")}`,
	);
	assert.ok(
		text.includes(B().connectionId),
		"after the fix, B's bearer must read B's own connection",
	);
});

// P1, alternating. Requests from two people interleave: each must carry only its own person's bearer, every time.
test("the console hands each person's request their own bearer when two people alternate", async () => {
	const people = [["A", A()], ["B", B()]] as const;
	for (const [round, [who, person], [otherWho, other]] of [
		[1, people[0], people[1]], [2, people[1], people[0]], [3, people[0], people[1]], [4, people[1], people[0]],
	] as const) {
		// biome-ignore lint/performance/noAwaitInLoops: the requests must interleave in order.
		const bearer = await consoleHarness.asRequest(who, () => consoleHarness.ownerToken.getOwnerToken());
		const reply = await fetch(`${world.rsUrl}/v1/owner/connections`, { headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` } });
		const text = await reply.text();
		assert.equal(reply.status, 200, `control: round ${round}, ${who}'s bearer reads connections`);
		assert.ok(!text.includes(other.connectionId), `round ${round}: ${who}'s request carried ${otherWho}'s bearer and read ${otherWho}'s connection`);
		assert.ok(text.includes(person.connectionId), `round ${round}: ${who}'s request must carry ${who}'s bearer, which reads ${who}'s connection`);
	}
});

/** Reads the caller's own connections with the bearer the console hands this request. Returns what the bearer is, and what it reads. */
async function consoleReadsConnections(who: "A" | "B"): Promise<{ who: "A" | "B"; bearer: string; text: string }> {
	const bearer = await consoleHarness.asRequest(who, () => consoleHarness.ownerToken.getOwnerToken());
	const reply = await fetch(`${world.rsUrl}/v1/owner/connections`, { headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` } });
	const text = await reply.text();
	assert.equal(reply.status, 200, `control: ${who}'s bearer reads connections`);
	return { who, bearer, text };
}

function assertReadsOwnConnectionOnly(read: { who: "A" | "B"; text: string }, label: string): void {
	const [own, other] = read.who === "A" ? [A(), B()] : [B(), A()];
	const otherWho = read.who === "A" ? "B" : "A";
	assert.ok(!read.text.includes(other.connectionId), `${label}: ${read.who}'s request carried ${otherWho}'s bearer and read ${otherWho}'s connection`);
	assert.ok(read.text.includes(own.connectionId), `${label}: ${read.who}'s request must carry ${read.who}'s bearer, which reads ${read.who}'s connection`);
}

test("the console hands B's request B's own bearer when B arrives while A's bearer is still being issued", async () => {
	const originalFetch = globalThis.fetch;
	let releaseA!: () => void;
	const aMintHeld = new Promise<void>((resolve) => { releaseA = resolve; });
	let aMintReached!: () => void;
	const aMintStarted = new Promise<void>((resolve) => { aMintReached = resolve; });
	let bMintReached!: () => void;
	const bMintStarted = new Promise<void>((resolve) => { bMintReached = resolve; });
	let heldOne = false;
	globalThis.fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		// Hold only the first bearer issue (A's); B's own issue, if it makes one, goes straight through.
		if (url.pathname === "/oauth/owner_bearer") {
			if (heldOne) {
				bMintReached();
			} else {
				heldOne = true;
				aMintReached();
				await aMintHeld;
			}
		}
		return originalFetch(input, init);
	};
	try {
		const aRead = consoleReadsConnections("A");
		await aMintStarted;
		const bRead = consoleReadsConnections("B");
		// B's bearer must not wait for A's: if B waits it has joined A's issue and never issues its own. Release A once
		// B has started its own issue (the event), or the deadline passes without one.
		let giveUp: ReturnType<typeof setTimeout>;
		const bFirst = await Promise.race([
			bMintStarted.then(() => "issued" as const),
			new Promise<"waiting">((resolve) => { giveUp = setTimeout(() => resolve("waiting"), EVENT_DEADLINE_MS); }),
		]);
		clearTimeout(giveUp!);
		releaseA();
		const [a, b] = await Promise.all([aRead, bRead]);
		assertReadsOwnConnectionOnly(a, "while A's bearer was being issued");
		assertReadsOwnConnectionOnly(b, "while A's bearer was being issued");
		assert.notEqual(a.bearer, b.bearer, "A and B must hold different bearers");
		assert.notEqual(bFirst, "waiting", "B's request waited on A's bearer being issued, so it joined A's issue");
	} finally {
		releaseA();
		globalThis.fetch = originalFetch;
	}
});

test("the console hands each person their own bearer when both arrive together after A's bearer is already kept", async () => {
	const first = await consoleReadsConnections("A");
	assertReadsOwnConnectionOnly(first, "A's first request");
	const together = await Promise.all((["B", "A", "B", "A", "B", "A"] as const).map((who) => consoleReadsConnections(who)));
	together.forEach((read, index) => assertReadsOwnConnectionOnly(read, `request ${index + 1} of 6, all started together`));
	const bearers = new Set(together.filter((read) => read.who === "B").map((read) => read.bearer));
	assert.ok(!bearers.has(first.bearer), "B's requests must not carry the bearer A already holds");
});

test("the console mints a bearer under the caller's own session each time, hands none to a signed-out session, and a new session for the same person gets its own", async () => {
	const originalFetch = globalThis.fetch;
	const mints: string[] = [];
	let holdNextMint = false;
	let mintReached!: () => void;
	let releaseMint!: () => void;
	const mintStarted = new Promise<void>((resolve) => { mintReached = resolve; });
	const heldMint = new Promise<void>((resolve) => { releaseMint = resolve; });
	globalThis.fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		let holdThisMint = false;
		if (url.pathname === "/oauth/owner_bearer") {
			mints.push(new Headers(init?.headers).get("cookie") ?? "");
			if (holdNextMint) {
				holdNextMint = false;
				holdThisMint = true;
			}
		}
		const response = await originalFetch(input, init);
		if (holdThisMint) {
			mintReached();
			await heldMint;
		}
		return response;
	};
	try {
		const first = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
		await consoleHarness.asSession(first, () => consoleHarness.ownerToken.getOwnerToken());
		assert.deepEqual(mints, [first], "control: the first session issued one bearer, under its own cookie");

		holdNextMint = true;
		const pendingMint = consoleHarness.asSession(first, () => consoleHarness.ownerToken.getOwnerToken(true));
		await mintStarted;
		const logout = await fetch(`${world.asUrl}/owner/logout`, { method: "POST", body: "{}", headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: first } });
		await logout.arrayBuffer();
		assert.equal(logout.status, 204, "control: the first session signs out");
			releaseMint();
		await pendingMint;
		assert.deepEqual(mints, [first, first], "the held mint belonged to the signed-out session");
		// The signed-out session is presented again (a tab that kept the old cookie): refused, and nothing is kept for it.
		await assert.rejects(consoleHarness.asSession(first, () => consoleHarness.ownerToken.getOwnerToken()), "the signed-out session is not handed a bearer");

		const second = await signInAs(world.asUrl, "ada", OWNER_PASSWORD);
		assert.notEqual(second, first, "control: signing in again is a new session");
		const bearer = await consoleHarness.asSession(second, () => consoleHarness.ownerToken.getOwnerToken());
		assert.deepEqual(mints, [first, first, second], "the new session issued its own bearer; it did not reuse the signed-out session's");
		const read = await fetch(`${world.rsUrl}/v1/owner/connections`, { headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` } });
		assert.ok((await read.text()).includes(A().connectionId), "control: the new session's bearer reads A's connections");
	} finally {
		releaseMint();
		globalThis.fetch = originalFetch;
	}
});

// Exercise each console transport with a real cached token. The downstream response
// is stubbed so unavailable search backends do not hide which bearer was sent;
// the reference server's real token store resolves that bearer to its person.
async function consoleBearerSubject(path: string, invoke: () => Promise<unknown>): Promise<string | null | undefined> {
	await consoleHarness.asRequest("A", () => consoleHarness.ownerToken.getOwnerToken());
	const originalFetch = globalThis.fetch;
	let bearer: string | undefined;
	globalThis.fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		if (url.origin === world.rsUrl && url.pathname === path) {
			bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
			return Response.json({ data: [], warnings: [] });
		}
		return originalFetch(input, init);
	};
	try {
		await consoleHarness.asRequest("B", invoke);
	} finally {
		globalThis.fetch = originalFetch;
	}
	assert.ok(bearer, `control: console sent a bearer to ${path}`);
	const token = await introspect(bearer);
	assert.equal(token.active, true, "control: outbound bearer is active");
	return token.subject_id;
}

const consoleLibUrl = new URL("../../apps/console/src/app/(console)/lib/", import.meta.url);
/** Fails a test whose awaited event never comes. A passing test resolves on the event and never waits this long. */
const EVENT_DEADLINE_MS = 10_000;
async function consoleReaders() {
	const rsPath: string = new URL("rs-client.ts", consoleLibUrl).href;
	const configPath: string = new URL("connection-config-client.ts", consoleLibUrl).href;
	const rs = await import(rsPath) as {
		queryRecords: (connector: string, stream: string) => Promise<unknown>;
		searchRecordsLexical: (q: string) => Promise<unknown>;
		searchRecordsSemantic: (q: string) => Promise<unknown>;
		searchRecordsHybrid: (q: string) => Promise<unknown>;
	};
	const config = await import(configPath) as { getConnectionConfig: (id: string) => Promise<unknown> };
	return { ...rs, ...config };
}

peopleTest("console-connection-config-bearer-belongs-to-caller", async () => {
	const client = await consoleReaders();
	const subject = await consoleBearerSubject(`/v1/owner/connections/${B().connectionId}/config`, () => client.getConnectionConfig(B().connectionId));
	assert.equal(subject, B().subject, "connection config used another person's bearer");
});
peopleTest("console-stream-bearer-belongs-to-caller", async () => {
	const client = await consoleReaders();
	const subject = await consoleBearerSubject("/v1/streams/messages/records", () => client.queryRecords(B().connectorId, "messages"));
	assert.equal(subject, B().subject, "stream read used another person's bearer");
});
peopleTest("console-lexical-search-bearer-belongs-to-caller", async () => {
	const client = await consoleReaders();
	const subject = await consoleBearerSubject("/v1/search", () => client.searchRecordsLexical("fixture"));
	assert.equal(subject, B().subject, "lexical search used another person's bearer");
});
peopleTest("console-semantic-search-bearer-belongs-to-caller", async () => {
	const client = await consoleReaders();
	const subject = await consoleBearerSubject("/v1/search/semantic", () => client.searchRecordsSemantic("fixture"));
	assert.equal(subject, B().subject, "semantic search used another person's bearer");
});
peopleTest("console-hybrid-search-bearer-belongs-to-caller", async () => {
	const client = await consoleReaders();
	const subject = await consoleBearerSubject("/v1/search/hybrid", () => client.searchRecordsHybrid("fixture"));
	assert.equal(subject, B().subject, "hybrid search used another person's bearer");
});

peopleTest("console-credential-reveal-requires-admin", async () => {
	const client = await import(new URL("owner-credential-client.ts", consoleLibUrl).href) as { revealOwnerCredential: () => Promise<string> };
	const originalFetch = globalThis.fetch;
	let forwardedCookie = "";
	let authorization: string | null = null;
	globalThis.fetch = async (input, init) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		if (url.origin === world.rsUrl && url.pathname === "/v1/owner/credential/reveal") {
			const headers = new Headers(init?.headers);
			forwardedCookie = headers.get("cookie") ?? "";
			authorization = headers.get("authorization");
		}
		return originalFetch(input, init);
	};
	try {
		for (const person of ["A", "B"] as const) {
			await assert.rejects(() => consoleHarness.asRequest(person, () => client.revealOwnerCredential()));
			assert.ok(forwardedCookie.includes(world.people[person].sessionCookie), `${person}'s session is forwarded`);
			assert.equal(authorization, null, "no shared bearer is forwarded");
		}
	} finally { globalThis.fetch = originalFetch; }
});
peopleTest("console-connector-install-requires-admin", async () => {
	const client = await import(new URL("connector-install-client.ts", consoleLibUrl).href) as { uninstallConnector: (key: string) => Promise<void> };
	const store = createConnectorInstallStore();
	const connectorId = "admin-auth-fixture";
	await store.activate({ activatedAt: "2026-01-01T00:00:00.000Z", bindings: {}, configDigest: "test", connectorId,
		digest: "test", entrypointPath: "test", entrypointSha256: "test", manifest: { connector_id: connectorId },
		manifestPath: "test", manifestSha256: "test", provenancePath: "test", provenanceSha256: "test",
		registry: "ghcr.io", repository: "test", root: "test", tier: null, version: null });
	try {
		await consoleHarness.asRequest("A", () => consoleHarness.ownerToken.getOwnerToken());
		await assert.rejects(() => consoleHarness.asRequest("B", () => client.uninstallConnector(connectorId)), (error: unknown) =>
			typeof error === "object" && error !== null && "status" in error && error.status === 403 &&
			"message" in error && typeof error.message === "string" && error.message.endsWith("Only an admin can change this."));
		assert.ok(await store.getActive(connectorId), "non-admin did not uninstall");
		const unsigned = await fetch(`${world.rsUrl}/v1/owner/connector-install/uninstall`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ connector_key: connectorId }) });
		assert.ok([401, 403].includes(unsigned.status));
		assert.ok(await store.getActive(connectorId), "unsigned caller did not uninstall");
		await consoleHarness.asRequest("A", () => client.uninstallConnector(connectorId));
		assert.equal(await store.getActive(connectorId), null, "admin uninstalled the connector");
	} finally { await store.deactivate(connectorId); }
});
peopleTest("console-reachability-requires-admin", async () => {
	const client = await import(new URL("../settings/reachability-forward.ts", consoleLibUrl).href) as { forwardReachability: (path: string, body: Record<string, unknown>) => Promise<{ status: number }> };
	const path = "/routes/test-route/stop";
	const body = { generation: 1, acknowledgeDisconnect: true };
	remoteEnabled = true;
	const stopped = new Promise<void>((resolve) => { notifyStopped = resolve; });
	await consoleHarness.asRequest("A", () => consoleHarness.ownerToken.getOwnerToken());
	assert.equal((await consoleHarness.asRequest("B", () => client.forwardReachability(path, body))).status, 403);
	assert.equal(remoteEnabled, true, "non-admin cannot stop remote access");
	const unsigned = await fetch(`${world.rsUrl}/v1/owner/reachability${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	assert.ok([401, 403].includes(unsigned.status));
	assert.equal(remoteEnabled, true, "unsigned caller cannot stop remote access");
	assert.equal((await consoleHarness.asRequest("A", () => client.forwardReachability(path, body))).status, 200);
	await Promise.race([stopped, new Promise((_, reject) => setTimeout(() => reject(new Error("stop did not run")), EVENT_DEADLINE_MS))]);
	assert.equal(remoteEnabled, false, "admin stopped remote access");
});
peopleTest("console-app-config-requires-admin", async () => {
	const client = await import(new URL("app-config-client.ts", consoleLibUrl).href) as { patchAppConfig: (patch: { field: "startMinimized"; value: boolean }, revision: string) => Promise<unknown> };
	const patch = { field: "startMinimized" as const, value: true };
	startMinimized = false;
	await consoleHarness.asRequest("A", () => consoleHarness.ownerToken.getOwnerToken());
	await assert.rejects(() => consoleHarness.asRequest("B", () => client.patchAppConfig(patch, "test-1")), (error: unknown) => typeof error === "object" && error !== null && "status" in error && error.status === 403);
	assert.equal(startMinimized, false, "non-admin did not change the setting");
	const unsigned = await fetch(`${world.rsUrl}/v1/owner/app-config`, { method: "POST", headers: { "content-type": "application/json", "if-match": "test-1" }, body: JSON.stringify(patch) });
	assert.ok([401, 403].includes(unsigned.status));
	assert.equal(startMinimized, false, "unsigned caller did not change the setting");
	await consoleHarness.asRequest("A", () => client.patchAppConfig(patch, "test-1"));
	assert.equal(startMinimized, true, "admin changed the setting");
});
peopleTest("console-autostart-requires-admin", async () => {
	const client = await import(new URL("autostart-client.ts", consoleLibUrl).href) as { setAutostart: (enabled: boolean) => Promise<unknown> };
	const commands = join(autostartDir, "autostart-commands");
	const results = join(autostartDir, "autostart-results");
	await mkdir(commands, { recursive: true });
	await mkdir(results, { recursive: true });
	await consoleHarness.asRequest("A", () => consoleHarness.ownerToken.getOwnerToken());
	await assert.rejects(() => consoleHarness.asRequest("B", () => client.setAutostart(true)), (error: unknown) => typeof error === "object" && error !== null && "status" in error && error.status === 403);
	assert.deepEqual(await readdir(commands), [], "non-admin did not request autostart");
	const unsigned = await fetch(`${world.rsUrl}/v1/owner/autostart`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
	assert.ok([401, 403].includes(unsigned.status));
	assert.deepEqual(await readdir(commands), [], "unsigned caller did not request autostart");
	let watcher: ReturnType<typeof watch>;
	let deadline: ReturnType<typeof setTimeout>;
	const command = new Promise<string>((resolve, reject) => {
		deadline = setTimeout(() => reject(new Error("autostart command was not published")), EVENT_DEADLINE_MS);
		watcher = watch(commands, (_event, name) => {
			if (name && isCommandFileName(String(name))) { watcher.close(); resolve(String(name)); }
		});
		watcher.on("error", reject);
	});
	try {
		const changed = consoleHarness.asRequest("A", () => client.setAutostart(true));
		const name = await Promise.race([command, changed.then(() => { throw new Error("autostart returned before publishing"); })]);
		const body = JSON.parse(await readFile(join(commands, name), "utf8")) as { commandId: string; desiredEnabled: boolean };
		assert.equal(body.desiredEnabled, true);
		await writeFile(join(results, name), JSON.stringify({ commandId: body.commandId, kind: "set_autostart_enabled", desiredEnabled: true, status: "succeeded", enabled: true, error: null }));
		assert.deepEqual(await changed, { enabled: true, error: null, pending: false });
	} finally { clearTimeout(deadline!); watcher!.close(); }
});

// P2. Consent resolves the configured install owner, not the person signed in.
// Review and approval are separate handlers, so each is asserted on its own:
// fixing the review alone must not turn this green.
peopleTest("P2-consent-approval-is-by-the-person-signed-in", async () => {
	const pending = A().pendingConsent;
	const asA = actAs(world, personActor(world, "A"));
	const own = await asA.as("/consent/review", {
		body: { request_uri: pending.requestUri },
		method: "POST",
	});
	assert.equal(
		own.status,
		200,
		`control: A must be able to review A's own pending request, got ${own.status}`,
	);
	const revision = (own.body as { approval_review_revision?: string })
		.approval_review_revision;
	assert.ok(revision, "control: A's review must return a revision");
	const refused = (status: number) => [401, 403, 404].includes(status);
	// A broken session of B answers 401, which would read as "refused" below.
	const bOwn = await asB().as("/_ref/connections");
	assert.equal(
		bOwn.status,
		200,
		`control: B's own session must read B's own list before the refusals mean anything, got ${bOwn.status}`,
	);
	assert.ok(
		bOwn.text.includes(B().connectionId),
		"control: B's own list must show B's connection",
	);

	const review = await asB().as("/consent/review", {
		body: { request_uri: pending.requestUri },
		method: "POST",
	});
	assert.ok(
		refused(review.status),
		`B reviewed A's pending request over A's connection (review ${review.status})`,
	);
	const approve = await asB().as("/consent/approve", {
		body: {
			approval_review_revision: revision,
			confirm_reviewed_decision: "1", request_uri: pending.requestUri,
		},
		method: "POST",
	});
	assert.ok(
		refused(approve.status),
		`B approved A's pending request over A's connection with A's review revision (approve ${approve.status})`,
	);
	// A status alone is not the effect: A's request must still be pending.
	const after = await asA.as("/consent/review", {
		body: { request_uri: pending.requestUri },
		method: "POST",
	});
	assert.equal(
		after.status,
		200,
		`B's approval changed A's pending request (A's review now ${after.status})`,
	);
	assert.equal(
		(after.body as { approval_review_revision?: string }).approval_review_revision,
		revision,
		"B's review or approval changed A's pending request",
	);
});

// P3. The MCP authorize path reads `req.ownerAuth`, which the cookie path does
// not set, so it falls back to the default owner and offers A's connections.
peopleTest(
	"P3-authorize-picker-offers-only-the-signed-in-persons-connections",
	async () => {
		const redirectUri = "https://client.example.test/cb";
		const registered = await fetch(`${world.asUrl}/oauth/register`, {
			body: JSON.stringify({
				application_type: "web",
				client_name: "People test client",
				grant_types: ["authorization_code"],
				redirect_uris: [redirectUri],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
			headers: { "Content-Type": "application/json" },
			method: "POST",
		});
		const { client_id: clientId } = (await registered.json()) as {
			client_id: string;
		};
		const { createHash, randomBytes } = await import("node:crypto");
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256")
			.update(verifier)
			.digest("base64url");
		const query = new URLSearchParams({
			client_id: clientId,
			code_challenge: challenge,
			code_challenge_method: "S256",
			redirect_uri: redirectUri,
			response_type: "code",
			state: "people",
		});
		const asA = actAs(world, personActor(world, "A"));
		const aAuthorize = await asA.as(`/oauth/authorize?${query}`);
		assert.equal(aAuthorize.status, 302, "control: authorize sends A to consent");
		const aChallenge = new URL(aAuthorize.headers.get("location") ?? "", world.asUrl).searchParams.get("challenge");
		assert.ok(aChallenge, "control: A starts an approval challenge");
		const aModel = await asA.as(`/oauth/authorize/consent-challenges/${aChallenge}`);
		assert.equal(aModel.status, 200, "control: A can review A's challenge");
		const aPicker = aModel.body as HostedMcpConsentChallengeModel;
		assert.ok(aPicker.sources.length, "control: A's picker offers sources");
		const foreignAccept = await asB().as(`/oauth/authorize/consent-challenges/${aChallenge}/accept`, { method: "POST", body: {
			access_mode: "continuous", grant_expiry: aPicker.grantExpiry.defaultId, review_digest: aPicker.reviewDigest,
			decision_digest: computeHostedMcpDecisionDigest({ accessMode: "continuous", clientId, grantExpiry: aPicker.grantExpiry.defaultId,
				sources: aPicker.sources.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })) }),
			source_id: aPicker.sources.map((source) => source.id), stream: aPicker.sources.flatMap((source) => source.streams.map((stream) => stream.id)),
		} });
		const foreignReview = await asB().as(`/oauth/authorize/consent-challenges/${aChallenge}`);
		const foreignReject = await asB().as(`/oauth/authorize/consent-challenges/${aChallenge}/reject`, { method: "POST", body: {} });
		const afterReject = await asA.as(`/oauth/authorize/consent-challenges/${aChallenge}`);
		const extraViolations = [
			...([401, 403, 404].includes(foreignAccept.status) ? [] : [`B accepted A's JSON challenge (${foreignAccept.status})`]),
			...([401, 403, 404].includes(foreignReview.status) ? [] : [`B reviewed A's challenge (${foreignReview.status})`]),
			...([401, 403, 404].includes(foreignReject.status) ? [] : [`B rejected A's challenge (${foreignReject.status})`]),
			...(afterReject.status === 200 ? [] : ["B changed A's challenge"]),
		];
		// Exercise the compatibility form with its real signed CSRF pair.
		const legacyAuthorize = await asB().as(`/oauth/authorize?${query}`);
		const legacyChallenge = new URL(legacyAuthorize.headers.get("location") ?? "", world.asUrl).searchParams.get("challenge");
		assert.ok(legacyChallenge, "control: B starts a legacy approval challenge");
		const legacyModel = await asB().as(`/oauth/authorize/consent-challenges/${legacyChallenge}`);
		assert.equal(legacyModel.status, 200, "control: B reads the legacy picker");
		const legacyPicker = legacyModel.body as HostedMcpConsentChallengeModel;
		assert.ok(legacyPicker.sources.length, "control: the legacy picker offers sources");
		const loginPage = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: B().sessionCookie } });
		const csrfCookie = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
		assert.ok(csrfCookie, "control: sign-in page issues CSRF cookie");
		const csrf = csrfCookie.slice("pdpp_owner_csrf=".length);
		const legacyForm = new URLSearchParams({
			_csrf: csrf, confirm_reviewed_decision: "1", consent_challenge: legacyChallenge, access_mode: "continuous",
			grant_expiry: legacyPicker.grantExpiry.defaultId, review_digest: legacyPicker.reviewDigest,
			decision_digest: computeHostedMcpDecisionDigest({ accessMode: "continuous", clientId,
				grantExpiry: legacyPicker.grantExpiry.defaultId,
				sources: legacyPicker.sources.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })) }),
		});
		for (const source of legacyPicker.sources) {
			legacyForm.append("selection", source.selectionValue);
			for (const stream of source.streams) legacyForm.append("stream", stream.selectionValue);
		}
		const aLegacyStart = await asA.as(`/oauth/authorize?${query}`);
		const aLegacyChallenge = new URL(aLegacyStart.headers.get("location") ?? "", world.asUrl).searchParams.get("challenge");
		assert.ok(aLegacyChallenge, "control: A starts a separate legacy challenge");
		const aLegacyModel = await asA.as(`/oauth/authorize/consent-challenges/${aLegacyChallenge}`);
		assert.equal(aLegacyModel.status, 200, "control: A can review the legacy challenge");
		const aLegacyPicker = aLegacyModel.body as HostedMcpConsentChallengeModel;
		assert.ok(aLegacyPicker.sources.length, "control: A's legacy picker offers sources");
		const foreignForm = new URLSearchParams(legacyForm);
		foreignForm.set("consent_challenge", aLegacyChallenge);
		foreignForm.set("review_digest", aLegacyPicker.reviewDigest);
		foreignForm.set("grant_expiry", aLegacyPicker.grantExpiry.defaultId);
		foreignForm.set("decision_digest", computeHostedMcpDecisionDigest({ accessMode: "continuous", clientId, grantExpiry: aLegacyPicker.grantExpiry.defaultId,
			sources: aLegacyPicker.sources.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })) }));
		foreignForm.delete("selection"); foreignForm.delete("stream");
		for (const source of aLegacyPicker.sources) { foreignForm.append("selection", source.selectionValue); for (const stream of source.streams) foreignForm.append("stream", stream.selectionValue); }
		const foreignLegacy = await fetch(`${world.asUrl}/oauth/authorize/mcp-package`, { method: "POST", body: foreignForm, redirect: "manual",
			headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: `${B().sessionCookie}; ${csrfCookie}` } });
		if (![401, 403, 404].includes(foreignLegacy.status)) extraViolations.push(`B accepted A's legacy challenge (${foreignLegacy.status})`);
		const legacyApproval = await fetch(`${world.asUrl}/oauth/authorize/mcp-package`, {
			method: "POST", body: legacyForm, redirect: "manual",
			headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: `${B().sessionCookie}; ${csrfCookie}` },
		});
		assert.equal(legacyApproval.status, 302, `control: legacy approval succeeds: ${await legacyApproval.clone().text()}`);
		const legacyCode = new URL(legacyApproval.headers.get("location") ?? "").searchParams.get("code");
		assert.ok(legacyCode, "control: legacy form issues a code");
		const legacyToken = await asB().as("/oauth/token", { method: "POST", body: new URLSearchParams({
			client_id: clientId, code: legacyCode, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri,
		}), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
		assert.equal(legacyToken.status, 200, "control: legacy code exchanges");
		const legacyId = (legacyToken.body as { grant_package_id?: string }).grant_package_id;
		assert.ok(legacyId, "control: legacy form creates a package");
		const [legacyGrant] = await sqlAll<{ subject_id: string }>("SELECT subject_id FROM grant_packages WHERE package_id = ?", [legacyId]);
		assert.ok(legacyGrant, "control: legacy package is stored");
		if (legacyGrant.subject_id !== B().subject) extraViolations.push(`legacy form issued for ${legacyGrant.subject_id}`);
		const legacyAccess = await getGrantPackageAccess(legacyId) as { members?: Array<{ connection_id: string | null }> } | null;
		assert.ok(legacyAccess?.members?.length, "control: legacy package has active members");
		const legacyMemberIds = legacyAccess.members.map((member) => member.connection_id);
		if (legacyMemberIds.includes(A().connectionId)) extraViolations.push("legacy form included A's connection");
		if (!legacyMemberIds.includes(B().connectionId)) extraViolations.push("legacy form omitted B's connection");
		const legacyAccessToken = (legacyToken.body as { access_token?: string }).access_token;
		assert.ok(legacyAccessToken, "control: legacy exchange returned a token");
		const legacyRead = await fetch(`${world.rsUrl}/mcp`, { method: "POST", headers: {
			Accept: "application/json, text/event-stream", Authorization: `Bearer ${legacyAccessToken}`, "Content-Type": "application/json",
		}, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query_records", arguments: { connection_id: B().connectionId, stream: "messages", limit: 10 } } }) });
		assert.equal(legacyRead.status, 200, "control: legacy token reaches MCP");
		for (const value of leakedFromA(await legacyRead.text())) extraViolations.push(`legacy token read A's ${value}`);
		const authorize = await asB().as(`/oauth/authorize?${query}`);
		assert.equal(authorize.status, 302, "control: authorize sends B to consent");
		const location = authorize.headers.get("location") ?? "";
		const challengeId = new URL(location, world.asUrl).searchParams.get(
			"challenge",
		);
		assert.ok(
			challengeId,
			`authorize as B must park a consent challenge, got ${authorize.status}`,
		);
		const model = await asB().as(
			`/oauth/authorize/consent-challenges/${challengeId}`,
		);
		assert.equal(
			model.status,
			200,
			`control: B must be able to read the consent picker, got ${model.status}`,
		);
		const picker = model.body as HostedMcpConsentChallengeModel;
		assert.ok(picker.sources.length > 0, "control: picker offers a source for approval");
		const selected = picker.sources;
		const approval = await asB().as(`/oauth/authorize/consent-challenges/${challengeId}/accept`, {
			method: "POST",
			body: { confirm_reviewed_decision: true,
				access_mode: "continuous",
				decision_digest: computeHostedMcpDecisionDigest({
					accessMode: "continuous", clientId, grantExpiry: picker.grantExpiry.defaultId,
					sources: selected.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })),
				}),
				grant_expiry: picker.grantExpiry.defaultId,
				review_digest: picker.reviewDigest,
				source_id: selected.map((source) => source.id),
				stream: selected.flatMap((source) => source.streams.map((stream) => stream.id)),
			},
		});
		assert.equal(approval.status, 200, `control: B can approve the offered sources: ${approval.text}`);
		const callback = new URL((approval.body as { redirect_url: string }).redirect_url);
		const code = callback.searchParams.get("code");
		assert.ok(code, "approval returns an authorization code");
		const token = await asB().as("/oauth/token", { method: "POST", body: new URLSearchParams({
			client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri,
		}), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
		assert.equal(token.status, 200, `control: approval code can be exchanged: ${token.text}`);
		const packageId = (token.body as { grant_package_id?: string }).grant_package_id;
		assert.ok(packageId, "approval creates a grant package");
		const [grant] = await sqlAll<{ subject_id: string; package_json: string }>("SELECT subject_id, package_json FROM grant_packages WHERE package_id = ?", [packageId]);
		assert.ok(grant);
		const access = await getGrantPackageAccess(packageId) as { members?: Array<{ connection_id: string | null }> } | null;
		assert.ok(access?.members?.length, "control: issued package has active members");
		const memberIds = access.members.map((member) => member.connection_id);
		const accessToken = (token.body as { access_token?: string }).access_token;
		assert.ok(accessToken, "control: exchange returned an access token");
		const read = async (connectionId: string) => {
			const response = await fetch(`${world.rsUrl}/mcp`, { method: "POST", headers: {
				Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json",
			}, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
				name: "query_records", arguments: { connection_id: connectionId, stream: "messages", limit: 10 },
			} }) });
			assert.equal(response.status, 200, "control: package token reaches MCP");
			return await response.json() as { result?: { isError?: boolean } };
		};
		for (const person of [A(), B()]) {
			const result = await read(person.connectionId);
			if (person.subject === B().subject) for (const value of leakedFromA(JSON.stringify(result))) extraViolations.push(`B's token read A's ${value}`);
			assert.ok(result.result, "control: MCP returns a tool result");
			const allowed = result.result?.isError === false || (result.result !== undefined && result.result.isError === undefined);
			if (allowed !== memberIds.includes(person.connectionId)) extraViolations.push(`token read disagrees with package membership for ${person.subject}`);
			if (person.subject === A().subject && allowed) extraViolations.push("token read A's connection");
		}
		const violations = [
			...extraViolations,
			...leakedFromA(model.text).map((value) => `picker offered A's ${value}`),
			...(model.text.includes(B().connectionId) ? [] : ["picker omitted B's connection"]),
			...(grant.subject_id === B().subject ? [] : [`approval belonged to ${grant.subject_id}`]),
			...leakedFromA(JSON.stringify(grant.package_json)).map((value) => `approval included A's ${value}`),
		];
		assert.deepEqual(violations, [], `B's picker or approval crossed people: ${violations.join(", ")}`);
	},
);

// P4. Check lists, run details and timelines under both browser sessions.
peopleTest(
	"P4-activity-and-audit-reads-show-only-the-signed-in-persons",
	async () => {
		const a = A();
		const asA = actAs(world, personActor(world, "A"));
		const lists = ["/_ref/runs", "/_ref/traces", "/_ref/grants"];
		const details = [
			`/_ref/runs/${a.runs.finished}`,
			`/_ref/runs/${a.runs.finished}/timeline`,
			`/_ref/grants/${a.app.grantId}/timeline`,
		];
		for (const path of [...lists, ...details]) {
			const own = await asA.as(path);
			assert.equal(
				own.status,
				200,
				`control: A must read ${path}, got ${own.status}`,
			);
		}
		for (const path of lists) {
			const own = await asB().as(path);
			assert.equal(
				own.status,
				200,
				`control: B must read their own ${path}, got ${own.status}`,
			);
		}
		const leaks: string[] = [];
		for (const path of lists) {
			const response = await asB().as(path);
			for (const needle of leakedFromA(response.text)) {
				leaks.push(`${path} -> ${needle}`);
			}
		}
		assert.equal(leaks.length, 0, `B's session read A's activity: ${leaks.join("; ")}`);

		const detailResponses = await Promise.all(details.map((path) => asB().as(path)));
		for (const [index, response] of detailResponses.entries()) {
			assert.equal(response.status, 404, `B's session can read A's activity at ${details[index]}`);
		}

		const traceId = "trc_people_legacy_unowned";
		await emitSpineEvent({
			actor_id: "pdpp_as",
			actor_type: "authorization_server",
			event_type: "request.submitted",
			status: "succeeded",
			trace_id: traceId,
		});
		assert.equal((await asA.as(`/_ref/traces/${traceId}`)).status, 404);
		assert.equal((await asB().as(`/_ref/traces/${traceId}`)).status, 404);
	},
);

// P7. Each token-reveal flow belongs to the signed-in session that started it.
peopleTest(
	"P7-token-reveal-flow-is-private-to-the-person-who-started-it",
	async () => {
		const { bootstrap } = consoleHarness;
		const flow = await consoleHarness.asRequest("A", async () => {
			const started = await bootstrap.startOwnerBootstrapFlow(
				bootstrap.DASHBOARD_BOOTSTRAP_CLIENT_ID,
				"people test token",
			);
			await bootstrap.approveOwnerBootstrapFlow(started.flowId, A().subject);
			return bootstrap.exchangeOwnerBootstrapToken(started.flowId);
		});
		assert.ok(flow.token, "set-up: A's flow must have issued a token");
		let releaseA!: () => void;
		let aIsHeld!: () => void;
		let bHasStarted!: () => void;
		const holdA = new Promise<void>((resolve) => { releaseA = resolve; });
		const held = new Promise<void>((resolve) => { aIsHeld = resolve; });
		const bStarted = new Promise<void>((resolve) => { bHasStarted = resolve; });
		const aStep = consoleHarness.asRequest("A", async () => {
			aIsHeld();
			await holdA;
			return bootstrap.getOwnerBootstrapFlow(flow.flowId);
		});
		await held;
		const bStep = consoleHarness.asRequest("B", async () => {
			bHasStarted();
			return bootstrap.getOwnerBootstrapFlow(flow.flowId);
		});
		await bStarted;
		const both = Promise.all([aStep, bStep]);
		const seenByB = await bStep;
		releaseA();
		await both;
		assert.ok(
			!seenByB?.token,
			`B's request read the bearer A just issued in the interleaved request: ${seenByB?.token ?? "no token"}`,
		);
		const takenByB = await consoleHarness
			.asRequest("B", async () => bootstrap.exchangeOwnerBootstrapToken(flow.flowId))
			.catch(() => null);
		assert.ok(
			!takenByB?.token,
			"B's request took the bearer A's flow issued, because flow ids carry no owner check",
		);
		const own = await consoleHarness.asRequest("B", async () => {
			const started = await bootstrap.startOwnerBootstrapFlow(
				bootstrap.DASHBOARD_BOOTSTRAP_CLIENT_ID,
				"people test own token",
			);
			await bootstrap.approveOwnerBootstrapFlow(started.flowId, B().subject);
			return bootstrap.exchangeOwnerBootstrapToken(started.flowId);
		});
		assert.ok(own.token, "after the fix, B's own flow must still issue B's token");
	},
);

// P8. The webhook list passes client, grant and status filters, never a
// person. List, detail and disable are separate handlers.
peopleTest(
	"P8-webhook-list-shows-only-the-signed-in-persons-subscriptions",
	async () => {
		const subscriptionId = A().webhook.subscriptionId;
		const asA = actAs(world, personActor(world, "A"));
		const ownList = await asA.as("/_ref/event-subscriptions");
		assert.equal(ownList.status, 200, "control: A must list her webhooks");
		assert.ok(
			ownList.text.includes(subscriptionId),
			"control: A's list must show A's webhook",
		);
		const response = await asB().as("/_ref/event-subscriptions");
		assert.equal(response.status, 200);
		const seen = leakedFromA(response.text);
		assert.equal(
			seen.length,
			0,
			`B's webhook list shows A's subscriptions: ${seen.join(", ")}`,
		);
		const detail = await asB().as(
			`/_ref/event-subscriptions/${subscriptionId}`,
		);
		assert.ok(
			[403, 404].includes(detail.status),
			`B's webhook detail shows A's subscription (status ${detail.status})`,
		);
		const before = (await asA.as(`/_ref/event-subscriptions/${subscriptionId}`))
			.text;
		const disable = await asB().as(
			`/_ref/event-subscriptions/${subscriptionId}/disable`,
			{ body: {}, method: "POST" },
		);
		const after = (await asA.as(`/_ref/event-subscriptions/${subscriptionId}`))
			.text;
		assert.ok(
			[403, 404].includes(disable.status) && after === before,
			`B's request disabled A's webhook (status ${disable.status})`,
		);
	},
);

// P11. The schedule list reads every connection's schedule, not the signed-in
// person's. Each person lists schedules to manage their own sources.
peopleTest(
	"P11-schedule-list-shows-only-the-signed-in-persons-schedules",
	async () => {
		const asA = actAs(world, personActor(world, "A"));
		const ownList = await asA.as("/_ref/schedules");
		assert.equal(ownList.status, 200, "control: A must list her schedules");
		assert.ok(
			ownList.text.includes(A().connectionId),
			"control: A's list must show A's schedule",
		);
		const response = await asB().as("/_ref/schedules");
		assert.equal(response.status, 200);
		assert.ok(
			response.text.includes(B().connectionId),
			"control: B's list must show B's own schedule",
		);
		const seen = leakedFromA(response.text);
		assert.equal(
			seen.length,
			0,
			`B's schedule list shows A's schedules: ${seen.join(", ")}`,
		);
	},
);

// P12. A shared owner-agent client must not confer access across people.
peopleTest(
	"P12-resource-server-webhooks-belong-to-the-person-who-made-them",
	async () => {
		const aToken = actAs(
			world,
			credentialActor("A", A().subject, "owner_token"),
		);
		const bToken = actAs(
			world,
			credentialActor("B", B().subject, "owner_token"),
		);
		const created = await aToken.rs("/v1/event-subscriptions", {
			body: { callback_url: "https://hook.example.invalid/p12-a" },
			method: "POST",
		});
		assert.equal(created.status, 201, "control: A must create her webhook");
		const id = (created.body as { subscription_id: string }).subscription_id;
		const own = await aToken.rs("/v1/event-subscriptions");
		assert.ok(own.text.includes(id), "control: A's list must show her webhook");
		const list = await bToken.rs("/v1/event-subscriptions");
		assert.equal(list.status, 200);
		assert.ok(!list.text.includes(id), "B's webhook list shows A's webhook");
		const detail = await bToken.rs(`/v1/event-subscriptions/${id}`);
		assert.ok(
			[403, 404].includes(detail.status),
			`B reads A's webhook (status ${detail.status})`,
		);
		for (const [suffix, method, body] of [["", "PATCH", { enabled: false }], ["/test-event", "POST", {}]] as const) {
			const attempt = await bToken.rs(`/v1/event-subscriptions/${id}${suffix}`, { method, body });
			assert.equal(attempt.status, 404, `B could act on A's webhook with ${method}`);
		}
		const removed = await bToken.rs(`/v1/event-subscriptions/${id}`, {
			method: "DELETE",
		});
		assert.ok(
			[403, 404].includes(removed.status),
			`B deleted A's webhook (status ${removed.status})`,
		);
		// Status alone is not the effect: a delete that answered 404 but still
		// removed the row would pass the assertion above.
		const afterDelete = await aToken.rs("/v1/event-subscriptions");
		assert.ok(
			afterDelete.text.includes(id),
			"B's delete answered refused but A's webhook is gone",
		);
	},
);

// P9. Records, blobs and search sit behind connection ownership, not row
// owner filters. The session-side explorer skips that check.
peopleTest(
	"P9-session-record-reads-are-limited-to-the-signed-in-persons-connections",
	async () => {
		const leaks: string[] = [];
		const paths = [
			"/_ref/explore/records?stream=messages&connector_id=gmail",
			`/_ref/explore/records?stream=messages&connector_id=gmail&connector_instance_id=${A().connectionId}`,
			`/_ref/records/timeline?connector_id=gmail&connector_instance_id=${A().connectionId}`,
		];
		const own = await actAs(world, personActor(world, "A")).as(paths[0] as string);
		assert.equal(own.status, 200, `control: A must read the explorer, got ${own.status}`);
		assert.ok(
			own.text.includes(A().recordKey),
			"control: A's explorer must show A's own record",
		);
		const ownB = await asB().as(
			`/_ref/explore/records?stream=messages&connector_id=gmail&connector_instance_id=${B().connectionId}`,
		);
		assert.equal(ownB.status, 200, `control: B must read their own explorer, got ${ownB.status}`);
		for (const path of paths) {
			const response = await asB().as(path);
			for (const needle of leakedFromA(response.text)) {
				leaks.push(`${path.split("?")[0]} -> ${needle}`);
			}
		}
		assert.equal(
			leaks.length,
			0,
			`B's session read A's records: ${leaks.join("; ")}`,
		);
	},
);

// P9, resource-server side. Already enforced: the owner-token read path
// resolves the connection's owner and refuses another person's.
peopleTest(
	"P9b-owner-token-record-reads-refuse-another-persons-connection",
	async () => {
		const bToken = actAs(
			world,
			credentialActor("B", B().subject, "owner_token"),
		);
		const a = A();
		const aToken = actAs(
			world,
			credentialActor("A", a.subject, "owner_token"),
		);
		const ownReads = [
			`/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${a.connectionId}`,
			`/v1/streams/messages/records/${a.recordKey}?connector_id=gmail&instance_id=${a.connectionId}`,
			`/v1/blobs/${a.blobId}?connector_id=gmail&connector_instance_id=${a.connectionId}`,
		];
		for (const path of ownReads) {
			const own = await aToken.rs(path);
			assert.equal(own.status, 200, `control: A's own read ${path} gave ${own.status}`);
		}
		const bOwn = await bToken.rs(
			`/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${B().connectionId}`,
		);
		assert.equal(bOwn.status, 200, `control: B's own read gave ${bOwn.status}`);
		const reads = [
			`/v1/streams/messages/records?connector_id=gmail&connector_instance_id=${a.connectionId}`,
			`/v1/streams/messages/records/${a.recordKey}?connector_id=gmail&instance_id=${a.connectionId}`,
			`/v1/blobs/${a.blobId}?connector_id=gmail&connector_instance_id=${a.connectionId}`,
		];
		for (const path of reads) {
			const response = await bToken.rs(path);
			const absent = await bToken.rs(path.replace(a.connectionId, "missing-connection-id"));
			assert.equal(absent.status, 404, `control: absent connection ${path}`);
			assert.equal(response.status, absent.status, `${path} reveals whether the connection exists`);
			const normalizeError = (body: unknown, connectionId: string) => {
				const error = { ...(body as { error: Record<string, unknown> }).error };
				delete error.request_id;
				return JSON.stringify(error).replaceAll(connectionId, "<connection>");
			};
			assert.equal(normalizeError(response.body, a.connectionId), normalizeError(absent.body, "missing-connection-id"));
			assert.deepEqual(
				leakedFromA(response.text).filter((n) => n !== a.connectionId),
				[],
				`${path} leaked A's data`,
			);
		}
		const ownSearch = await aToken.rs("/v1/search?q=private");
		assert.ok(
			ownSearch.text.includes(a.recordKey),
			"control: A's search must find A's indexed record",
		);
		const search = await bToken.rs("/v1/search?q=private");
		assert.equal(search.status, 200);
		assert.ok(
			search.text.includes(B().recordKey),
			"control: B's search must find B's own indexed record",
		);
		assert.ok(
			!search.text.includes(a.recordKey),
			"B's search returned A's record",
		);
	},
);

// P10. Host and collector state is keyed by source instance and connection,
// which are unique per person's connection, so two people sharing an OS user
// do not collide. The Rust host credential and vault are not reachable from
// this harness (see the manifest entry).
peopleTest(
	"P10-collector-queues-and-browser-profiles-do-not-cross-people",
	async () => {
		const stateRoot = await mkdtemp(join(tmpdir(), "pdpp-people-state-"));
		try {
			const queueA = canonicalCollectorQueuePath({
				connectorId: "claude-code",
				sourceInstanceId: A().collector.sourceInstanceId,
				stateRoot,
			});
			const queueB = canonicalCollectorQueuePath({
				connectorId: "claude-code",
				sourceInstanceId: B().collector.sourceInstanceId,
				stateRoot,
			});
			assert.notEqual(
				queueA,
				queueB,
				"two people's collectors must not share a queue file",
			);

			const profileRoot = join(stateRoot, "profiles");
			for (const person of [A(), B()]) {
				await mkdir(join(profileRoot, `chromium__${person.connectionId}`), {
					recursive: true,
				});
			}
			const purge = await purgeLocalBrowserProfiles(
				profileRoot,
				B().connectionId,
			);
			assert.equal(purge.status, "purged");
			assert.deepEqual(
				await readdir(profileRoot),
				[`chromium__${A().connectionId}`],
				"B's purge removed only B's profile",
			);
		} finally {
			await rm(stateRoot, { force: true, recursive: true });
		}
	},
);

test("the mcp-package routes bind a consent challenge to the person who started it", async () => {
	// Read every body to its end: an unread body is cut off when the server closes the socket, and Node 24's fetch then throws from a socket callback.
	const drained = async (pending: Promise<Response>) => { const reply = await pending; await reply.arrayBuffer(); return reply; };
	const redirectUri = "https://client.example.test/cb";
	const registered = await fetch(`${world.asUrl}/oauth/register`, {
		body: JSON.stringify({
			application_type: "web", client_name: "People test client", grant_types: ["authorization_code"],
			redirect_uris: [redirectUri], response_types: ["code"], token_endpoint_auth_method: "none",
		}),
		headers: { "Content-Type": "application/json" }, method: "POST",
	});
	const { client_id: clientId } = (await registered.json()) as { client_id: string };
	const { createHash, randomBytes } = await import("node:crypto");
	const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
	const query = new URLSearchParams({
		client_id: clientId, code_challenge: challenge, code_challenge_method: "S256",
		redirect_uri: redirectUri, response_type: "code", state: "people",
	});
	const asA = actAs(world, personActor(world, "A"));
	const start = await asA.as(`/oauth/authorize?${query}`);
	const challengeId = new URL(start.headers.get("location") ?? "", world.asUrl).searchParams.get("challenge");
	assert.ok(challengeId, "control: A starts a consent challenge");
	const model = await asA.as(`/oauth/authorize/consent-challenges/${challengeId}`);
	assert.equal(model.status, 200, "control: A reads A's challenge");
	const picker = model.body as HostedMcpConsentChallengeModel;
	assert.ok(picker.sources.length, "control: A's picker offers sources");
	const loginPage = await drained(fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: B().sessionCookie } }));
	const csrfCookie = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie, "control: the sign-in page issues a CSRF cookie");
	const csrf = csrfCookie.slice("pdpp_owner_csrf=".length);
	const form = new URLSearchParams({
		_csrf: csrf, consent_challenge: challengeId, access_mode: "continuous",
		grant_expiry: picker.grantExpiry.defaultId, review_digest: picker.reviewDigest,
		decision_digest: computeHostedMcpDecisionDigest({ accessMode: "continuous", clientId, grantExpiry: picker.grantExpiry.defaultId,
			sources: picker.sources.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })) }),
	});
	for (const source of picker.sources) { form.append("selection", source.selectionValue); for (const stream of source.streams) form.append("stream", stream.selectionValue); }
	const headersFor = (cookie: string, csrfPair: boolean) => ({
		Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfPair ? `${cookie}; ${csrfCookie}` : cookie,
	});
	const ownPage = await drained(fetch(`${world.asUrl}/oauth/authorize/mcp-package?consent_challenge=${challengeId}`, { headers: { Accept: "text/html", Cookie: A().sessionCookie }, redirect: "manual" }));
	assert.equal(ownPage.status, 200, "control: A opens A's own mcp-package page");
	const foreignPage = await drained(fetch(`${world.asUrl}/oauth/authorize/mcp-package?consent_challenge=${challengeId}`, { headers: { Accept: "text/html", Cookie: B().sessionCookie }, redirect: "manual" }));
	assert.equal(foreignPage.status, 404, "B cannot open A's challenge");
	const foreignApproval = await drained(fetch(`${world.asUrl}/oauth/authorize/mcp-package`, { method: "POST", body: form, redirect: "manual", headers: headersFor(B().sessionCookie, true) }));
	assert.equal(foreignApproval.status, 404, "B cannot approve A's challenge");
	const foreignConfirm = await drained(fetch(`${world.asUrl}/oauth/authorize/mcp-package/confirm`, { method: "POST", body: new URLSearchParams({ _csrf: csrf, consent_challenge: challengeId, confirmation_nonce: "guess" }), redirect: "manual", headers: headersFor(B().sessionCookie, true) }));
	assert.equal(foreignConfirm.status, 404, "B cannot confirm A's challenge");
	const foreignCancel = await drained(fetch(`${world.asUrl}/oauth/authorize/mcp-package/cancel`, { method: "POST", body: new URLSearchParams({ _csrf: csrf, consent_challenge: challengeId }), redirect: "manual", headers: headersFor(B().sessionCookie, true) }));
	assert.equal(foreignCancel.status, 404, "B cannot cancel A's challenge");
	const stillPending = await asA.as(`/oauth/authorize/consent-challenges/${challengeId}`);
	assert.equal(stillPending.status, 200, "B's attempts left A's challenge pending");
});

test("a day picked with Pick a date is saved for the person who picked it, and the other person cannot approve it", async () => {
	const drained = async (pending: Promise<Response>) => { const reply = await pending; await reply.arrayBuffer(); return reply; };
	const redirectUri = "https://client.example.test/cb";
	const registered = await fetch(`${world.asUrl}/oauth/register`, {
		body: JSON.stringify({
			application_type: "web", client_name: "People end-date client", grant_types: ["authorization_code"],
			redirect_uris: [redirectUri], response_types: ["code"], token_endpoint_auth_method: "none",
		}),
		headers: { "Content-Type": "application/json" }, method: "POST",
	});
	const { client_id: clientId } = (await registered.json()) as { client_id: string };
	const { randomBytes } = await import("node:crypto");
	const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
	// One person's picker decision for "Pick a date", as the page's script would post it.
	const pickedDecision = async (who: "A" | "B", date: string) => {
		const verifier = randomBytes(32).toString("base64url");
		const query = new URLSearchParams({
			client_id: clientId, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
			redirect_uri: redirectUri, response_type: "code", state: `end-date-${who}`,
		});
		const actor = actAs(world, personActor(world, who));
		const start = await actor.as(`/oauth/authorize?${query}`);
		const challengeId = new URL(start.headers.get("location") ?? "", world.asUrl).searchParams.get("challenge");
		assert.ok(challengeId, `control: ${who} starts a consent challenge`);
		const picker = (await actor.as(`/oauth/authorize/consent-challenges/${challengeId}`)).body as HostedMcpConsentChallengeModel;
		assert.ok(picker.sources.length, `control: ${who}'s picker offers sources`);
		const form = new URLSearchParams({
			consent_challenge: challengeId, confirm_reviewed_decision: "1", decision: "allow", grant_duration: "custom", grant_end_date: date,
			review_digest: picker.reviewDigest,
			decision_digest: computeHostedMcpDecisionDigest({ accessMode: "continuous", clientId, grantExpiry: date,
				sources: picker.sources.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })) }),
		});
		for (const source of picker.sources) { form.append("selection", source.selectionValue); for (const stream of source.streams) form.append("stream", stream.selectionValue); }
		return { form, verifier };
	};
	const postAs = async (cookie: string, form: URLSearchParams) => {
		const loginPage = await drained(fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: cookie } }));
		const csrfCookie = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
		assert.ok(csrfCookie, "control: the sign-in page issues a CSRF cookie");
		const body = new URLSearchParams(form);
		body.set("_csrf", csrfCookie.slice("pdpp_owner_csrf=".length));
		return fetch(`${world.asUrl}/oauth/authorize/mcp-package`, {
			body, method: "POST", redirect: "manual",
			headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded", Cookie: `${cookie}; ${csrfCookie}` },
		});
	};
	const savedEnd = async (reply: Response, verifier: string) => {
		assert.equal(reply.status, 302, await reply.clone().text());
		await reply.arrayBuffer();
		const code = new URL(reply.headers.get("location") ?? "").searchParams.get("code");
		assert.ok(code, "the approval returns a code");
		const token = await fetch(`${world.asUrl}/oauth/token`, {
			body: new URLSearchParams({ client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri }),
			headers: { "Content-Type": "application/x-www-form-urlencoded" }, method: "POST",
		});
		const { grant_package_id: packageId } = (await token.json()) as { grant_package_id: string };
		const access = (await getGrantPackageAccess(packageId)) as { members: Array<{ grant: Record<string, unknown> }> } | null;
		assert.ok(access?.members.length, "the package holds the grants");
		return access.members.map((member) => Date.parse(String(member.grant.expires_at)));
	};

	const dayA = day(33);
	const dayB = day(77);
	const a = await pickedDecision("A", dayA);
	const b = await pickedDecision("B", dayB);
	assert.equal((await drained(postAs(B().sessionCookie, a.form))).status, 404, "B cannot approve A's picked day");
	const forB = new URLSearchParams(b.form);
	forB.set("grant_end_date", dayA);
	assert.equal((await drained(postAs(B().sessionCookie, forB))).status, 400, "B cannot swap in another day under B's own digest");
	const endsA = await savedEnd(await postAs(A().sessionCookie, a.form), a.verifier);
	assert.deepEqual(new Set(endsA), new Set([Date.parse(`${dayA}T23:59:59.999Z`)]), "A's grants end at the end of A's day");
	const endsB = await savedEnd(await postAs(B().sessionCookie, b.form), b.verifier);
	assert.deepEqual(new Set(endsB), new Set([Date.parse(`${dayB}T23:59:59.999Z`)]), "B's grants end at the end of B's day");
});

test("sync history lists only the runs of the signed-in person's connections", async () => {
	for (const [who, run] of [[A(), "run_sync_history_a"], [B(), "run_sync_history_b"]] as const) {
		await emitSpineEvent({
			data: { boot_epoch: "00000000-0000-4000-8000-0000000000a1", connector_instance_id: who.connectionId, seq: 1 }, event_type: "run.started",
			object_id: run, object_type: "run", run_id: run, status: "started",
		});
		await emitSpineEvent({
			data: { connector_instance_id: who.connectionId, records_emitted: 1, seq: 2 }, event_type: "run.completed",
			object_id: run, object_type: "run", run_id: run, status: "succeeded",
		});
	}
	const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
	const query = `first=${day(-1)}&last=${day(1)}&offset=0`;
	const connectionsSeenBy = async (actor: ReturnType<typeof personActor>) => {
		const reply = await actAs(world, actor).as(`/_ref/sync-history?${query}`);
		assert.equal(reply.status, 200, `control: ${reply.text}`);
		return ((reply.body as { data: Array<{ connection_id: string }> }).data).map((row) => row.connection_id);
	};
	assert.deepEqual([...new Set(await connectionsSeenBy(personActor(world, "A")))], [A().connectionId], "A sees only A's connection");
	assert.deepEqual([...new Set(await connectionsSeenBy(personActor(world, "B")))], [B().connectionId], "B sees only B's connection");
	const foreign = await asB().as(`/_ref/sync-history?${query}&connection_id=${A().connectionId}&day=${day(0)}`);
	assert.equal(foreign.status, 200);
	assert.deepEqual((foreign.body as { data: unknown[] }).data, [], "B cannot list A's connection's syncs");
});

test("the device pages list only the signed-in person's devices and sources", async () => {
	const own = async (who: ReturnType<typeof personActor>, path: string) => {
		const reply = await actAs(world, who).as(path);
		assert.equal(reply.status, 200, `control: ${path} answers: ${reply.text}`);
		return reply.text;
	};
	for (const path of ["/_ref/device-exporters", "/_ref/device-exporters/diagnostics", "/_ref/device-exporters/source-instances"]) {
		const aText = await own(personActor(world, "A"), path);
		assert.ok(aText.includes(A().collector.deviceId), `control: A's ${path} names A's device`);
		const bText = await own(personActor(world, "B"), path);
		assert.ok(!bText.includes(A().collector.deviceId), `B's ${path} never names A's device`);
		assert.ok(!bText.includes(A().collector.sourceInstanceId), `B's ${path} never names A's source`);
		assert.ok(bText.includes(B().collector.deviceId), `control: B's ${path} names B's own device`);
	}
});

let memberComputerSetup: ReturnType<typeof buildMemberComputer> | null = null;
/** One member's computer with a heartbeat, a record and a sync, and the two people who must not see any of it. Built once. */
function memberComputerFixture() {
	memberComputerSetup ??= buildMemberComputer();
	return memberComputerSetup;
}
async function buildMemberComputer() {
	const member = B();
	const computer = member.collector;
	// The member's computer: a heartbeat from the device, a record on its source, and a finished sync.
	const beat = await fetch(`${world.asUrl}/_ref/device-exporters/${encodeURIComponent(computer.deviceId)}/heartbeat`, {
		method: "POST",
		headers: { Authorization: `Bearer ${computer.deviceToken}`, "Content-Type": "application/json", "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION },
		body: JSON.stringify({ source_instances: [{ source_instance_id: computer.sourceInstanceId, status: "healthy", records_pending: 0 }] }),
	});
	assert.equal(beat.status, 200, `control: the device's heartbeat is accepted: ${await beat.clone().text()}`);
	const codexId = "https://registry.pdpp.dev/connectors/codex";
	const recordId = "member_computer_session_1";
	const ingested = await fetch(`${world.rsUrl}/v1/ingest/sessions?${new URLSearchParams({ connector_id: codexId, connector_instance_id: computer.connectorInstanceId })}`, {
		method: "POST", headers: { Authorization: `Bearer ${member.ownerToken}`, "Content-Type": "application/x-ndjson" },
		body: `${JSON.stringify({ data: { id: recordId }, emitted_at: "2026-04-01T00:00:00Z", key: recordId })}\n`,
	});
	assert.equal(ingested.status, 200, `control: the member's computer stores a record: ${await ingested.clone().text()}`);
	const runId = "run_member_computer_sync";
	const syncEvent = (type: string, status: string) => ({
		actor_id: codexId, actor_type: "runtime",
		data: {
			boot_epoch: "00000000-0000-4000-8000-0000000000b1", connection_id: computer.connectorInstanceId,
			connector_instance_id: computer.connectorInstanceId, records_emitted: 1, seq: 1, source: { id: codexId, kind: "connector" },
		},
		event_id: `evt_${runId}_${type}`, event_type: type, object_id: runId, object_type: "run", run_id: runId, status,
	});
	await emitSpineEvent(syncEvent("run.started", "started"));
	await emitSpineEvent(syncEvent("run.completed", "succeeded"));

	// Readers who are not the member: the admin, and a second member made here.
	const people = createPeopleStore();
	await people.createPerson({ isAdmin: false, name: "C", signInName: "cleo", subjectId: "owner_c", verifier: await createOwnerPasswordVerifier(B_PASSWORD) });
	const cleoCookie = await signInAs(world.asUrl, "cleo", B_PASSWORD);
	const readers = [
		{ name: "the admin", cookie: A().sessionCookie, token: A().ownerToken },
		{ name: "another member", cookie: cleoCookie, token: await issueOwnerToken("owner_c", { clientId: "pdpp_cli" }) },
	];
	const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
	const history = `first=${day(-1)}&last=${day(1)}&offset=0`;
	const markers = [computer.deviceId, computer.sourceInstanceId, computer.connectorInstanceId, "laptop-b", recordId, runId];
	return { member, computer, codexId, recordId, runId, readers, day, history, markers };
}

test("a member's computer, sources, records, syncs and heartbeats are visible to no one else, not even the admin", async () => {
	const { member, computer, codexId, recordId, runId, readers, day, history, markers } = await memberComputerFixture();
	const listings = [
		"/_ref/device-exporters", "/_ref/device-exporters/diagnostics", "/_ref/device-exporters/source-instances",
		"/_ref/connections", "/_ref/connectors?limit=100", `/_ref/sync-history?${history}`, "/_ref/runs", "/_ref/traces", "/_ref/schedules",
		`/_ref/search?q=${recordId}`, `/_ref/search?q=${runId}`, `/_ref/search?q=${computer.connectorInstanceId}`, `/_ref/records/timeline?first=${day(-1)}&last=${day(1)}&offset=0`,
	];
	const direct = [
		`/_ref/connections/${computer.connectorInstanceId}`, `/_ref/connections/${computer.connectorInstanceId}/setup-status`,
		`/_ref/runs/${runId}`, `/_ref/runs/${runId}/timeline`,
		`/_ref/sync-history?${history}&run_id=${runId}`, `/_ref/sync-history?${history}&connection_id=${computer.connectorInstanceId}&day=${day(0)}`,
	];
	const ownCookie = member.sessionCookie;
	const ownRecords = await fetch(`${world.rsUrl}/v1/streams/sessions/records?connector_id=${encodeURIComponent(codexId)}&connector_instance_id=${computer.connectorInstanceId}`, { headers: { Accept: "application/json", Authorization: `Bearer ${member.ownerToken}` } });
	assert.ok((await ownRecords.text()).includes(recordId), "control: the member reads their own computer's record");
	for (const path of listings) {
		const own = await fetch(`${world.asUrl}${path}`, { headers: { Accept: "application/json", Cookie: ownCookie } });
		assert.ok(own.status < 500, `control: the member can ask ${path} (${own.status})`);
	}
	const ownDevices = await (await fetch(`${world.asUrl}/_ref/device-exporters`, { headers: { Accept: "application/json", Cookie: ownCookie } })).text();
	assert.ok(ownDevices.includes(computer.deviceId), "control: the member sees their own computer");
	const ownSync = await (await fetch(`${world.asUrl}/_ref/sync-history?${history}&run_id=${runId}`, { headers: { Accept: "application/json", Cookie: ownCookie } })).text();
	assert.ok(ownSync.includes(runId), "control: the member sees their computer's sync in Sync history");
	const ownSearch = await (await fetch(`${world.asUrl}/_ref/search?q=${runId}`, { headers: { Accept: "application/json", Cookie: ownCookie } })).text();
	assert.ok(ownSearch.includes(runId), `control: the member finds their computer's sync by searching its run id: ${ownSearch.slice(0, 300)}`);
	const leaks: string[] = [];
	for (const reader of readers) {
		for (const path of listings) {
			// biome-ignore lint/performance/noAwaitInLoops: a few requests, in order, to keep the failure message readable.
			const reply = await fetch(`${world.asUrl}${path}`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
			const text = await reply.text();
			for (const marker of markers) if (text.includes(marker)) leaks.push(`${reader.name} read ${marker} from ${path}`);
		}
		for (const path of direct) {
			// biome-ignore lint/performance/noAwaitInLoops: see above.
			const reply = await fetch(`${world.asUrl}${path}`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
			const text = await reply.text();
			if (reply.status < 400 && markers.some((marker) => text.includes(marker))) leaks.push(`${reader.name} got ${reply.status} with the member's data from ${path}`);
		}
		for (const path of [
			`/v1/streams/sessions/records?connector_id=${encodeURIComponent(codexId)}&connector_instance_id=${computer.connectorInstanceId}`,
			`/v1/streams/sessions/records/${recordId}?connector_id=${encodeURIComponent(codexId)}&connector_instance_id=${computer.connectorInstanceId}`,
			"/v1/streams",
		]) {
			// biome-ignore lint/performance/noAwaitInLoops: see above.
			const reply = await fetch(`${world.rsUrl}${path}`, { headers: { Accept: "application/json", Authorization: `Bearer ${reader.token}` } });
			const text = await reply.text();
			// A refusal echoes the id the caller typed; only an answer that carries data is a leak.
			if (reply.status < 400 && markers.some((marker) => text.includes(marker))) leaks.push(`${reader.name} read the member's records from ${path} (${reply.status})`);
		}
		// The device credential is the member's alone: the member's device token is no sign-in for anyone else's session reads.
		const state = await fetch(`${world.asUrl}/_ref/device-exporters/${encodeURIComponent(computer.deviceId)}/source-instances/${encodeURIComponent(computer.sourceInstanceId)}/state`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
		if (state.status < 400) leaks.push(`${reader.name} read the computer's sync state (${state.status})`);
	}
	assert.deepEqual(leaks, []);
});

test("the device list shows a member's computer to no one else", async () => {
	const { member, computer, readers, markers } = await memberComputerFixture();
	const own = await fetch(`${world.asUrl}/_ref/device-exporters`, { headers: { Accept: "application/json", Cookie: member.sessionCookie } });
	assert.equal(own.status, 200, "control: the member reads the device list");
	assert.ok((await own.text()).includes(computer.deviceId), "control: the member's own list names their computer");
	for (const reader of readers) {
		const reply = await fetch(`${world.asUrl}/_ref/device-exporters`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
		assert.equal(reply.status, 200, `${reader.name} can ask the device list`);
		const text = await reply.text();
		assert.deepEqual(markers.filter((marker) => text.includes(marker)), [], `${reader.name} must not see the member's computer, sources, sync or record in the device list`);
	}
});

test("the device diagnostics show a member's computer and heartbeat to no one else", async () => {
	const { member, computer, readers, markers } = await memberComputerFixture();
	const own = await fetch(`${world.asUrl}/_ref/device-exporters/diagnostics`, { headers: { Accept: "application/json", Cookie: member.sessionCookie } });
	assert.equal(own.status, 200, "control: the member reads the device diagnostics");
	assert.ok((await own.text()).includes(computer.deviceId), "control: the member's own list names their computer");
	for (const reader of readers) {
		const reply = await fetch(`${world.asUrl}/_ref/device-exporters/diagnostics`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
		assert.equal(reply.status, 200, `${reader.name} can ask the device diagnostics`);
		const text = await reply.text();
		assert.deepEqual(markers.filter((marker) => text.includes(marker)), [], `${reader.name} must not see the member's computer, sources, sync or record in the device diagnostics`);
	}
});

test("the source-instance list shows a member's sources to no one else", async () => {
	const { member, computer, readers, markers } = await memberComputerFixture();
	const own = await fetch(`${world.asUrl}/_ref/device-exporters/source-instances`, { headers: { Accept: "application/json", Cookie: member.sessionCookie } });
	assert.equal(own.status, 200, "control: the member reads the source-instance list");
	assert.ok((await own.text()).includes(computer.deviceId), "control: the member's own list names their computer");
	for (const reader of readers) {
		const reply = await fetch(`${world.asUrl}/_ref/device-exporters/source-instances`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
		assert.equal(reply.status, 200, `${reader.name} can ask the source-instance list`);
		const text = await reply.text();
		assert.deepEqual(markers.filter((marker) => text.includes(marker)), [], `${reader.name} must not see the member's computer, sources, sync or record in the source-instance list`);
	}
});

test("an enrollment code made by one member cannot be redeemed under another member's sign-in", async () => {
	const made = await actAs(world, personActor(world, "A")).as("/_ref/device-exporters/enrollment-codes", {
		method: "POST", body: { connector_id: "codex", local_binding_name: "laptop-enroll-guard" },
	});
	assert.equal(made.status, 201, `control: A makes a code: ${made.text}`);
	const code = (made.body as { enrollment_code: string }).enrollment_code;
	const redeem = (cookie?: string) => fetch(`${world.asUrl}/_ref/device-exporters/enroll`, {
		method: "POST", body: JSON.stringify({ enrollment_code: code }),
		headers: { Accept: "application/json", "Content-Type": "application/json", "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION, ...(cookie ? { Cookie: cookie } : {}) },
	});
	const asB = await redeem(B().sessionCookie);
	assert.equal(asB.status, 403, `B cannot use A's code: ${await asB.clone().text()}`);
	const bDevices = await (await fetch(`${world.asUrl}/_ref/device-exporters`, { headers: { Accept: "application/json", Cookie: B().sessionCookie } })).text();
	assert.ok(!bDevices.includes("laptop-enroll-guard"), "nothing attached to B");
	// The refusal consumed nothing: the code still enrolls for A, who made it.
	const asA = await redeem(A().sessionCookie);
	assert.equal(asA.status, 201, `control: A's own sign-in redeems A's code: ${await asA.clone().text()}`);
	const aDevices = await (await fetch(`${world.asUrl}/_ref/device-exporters`, { headers: { Accept: "application/json", Cookie: A().sessionCookie } })).text();
	assert.ok(aDevices.includes("laptop-enroll-guard"), "the computer attached to A");
	const bAfter = await (await fetch(`${world.asUrl}/_ref/device-exporters`, { headers: { Accept: "application/json", Cookie: B().sessionCookie } })).text();
	assert.ok(!bAfter.includes("laptop-enroll-guard"), "and not to B");
});

// Technical-pages gate. Each test reads the exact field the technical page prints,
// as someone other than the person it belongs to.

test("the web-push subscription list, which sets the push count, holds only the signed-in person's subscriptions", async () => {
	const a = actAs(world, personActor(world, "A"));
	const aEndpoint = "https://push.example.invalid/sub/gate-a-private-browser";
	const bEndpoint = "https://push.example.invalid/sub/gate-b-private-browser";
	const keys = { auth: "fixture-auth", p256dh: "fixture-key" };
	assert.equal((await a.as("/_ref/web-push/subscriptions", { method: "POST", body: { subscription: { endpoint: aEndpoint, keys } } })).status, 201, "control: A registers a browser");
	const aBefore = await a.as("/_ref/web-push/subscriptions");
	assert.equal(aBefore.status, 200);
	const aCount = (aBefore.body as { data: unknown[] }).data.length;
	assert.ok(aCount > 0 && aBefore.text.includes(aEndpoint), "control: A has their own subscription");
	const registered = await asB().as("/_ref/web-push/subscriptions", {
		method: "POST", body: { subscription: { endpoint: bEndpoint, keys } },
	});
	assert.equal(registered.status, 201, "control: B registers a browser");
	try {
		const aAfter = await a.as("/_ref/web-push/subscriptions");
		const bList = await asB().as("/_ref/web-push/subscriptions");
		const bRows = (bList.body as { data: { endpoint?: string }[] }).data;
		assert.equal((aAfter.body as { data: unknown[] }).data.length, aCount, "A's push count must not grow with B's browsers");
		assert.ok(bList.text.includes(bEndpoint) && bRows.length >= 1, "control: B sees their own browser");
		for (const [name, text] of [["A", aAfter.text], ["B", bList.text]] as const) {
			const other = name === "A" ? [bEndpoint, B().subject] : [aEndpoint, A().subject];
			assert.deepEqual(other.filter((needle) => text.includes(needle)), [], `${name}'s subscription list names the other person's browser or id`);
		}
	} finally {
		await asB().as("/_ref/web-push/subscriptions", { method: "DELETE", body: { endpoint: bEndpoint } });
		await a.as("/_ref/web-push/subscriptions", { method: "DELETE", body: { endpoint: aEndpoint } });
	}
});

test("the setting history, which prints set_by and confirmed_by, is readable only by the person who owns the connection", async () => {
	const { readers } = await memberComputerFixture();
	const member = B();
	const store = createConnectorInstanceConfigStore();
	const proposed = await store.propose({
		baseEpoch: 1, baseRevision: 0, connectorInstanceId: member.connectionId,
		config: { gate_marker: "set-by-b" },
		provenance: { isExplicit: true, origin: "owner", setAt: new Date().toISOString(), setBy: member.subject, sourceOfChange: "people gate test" },
	});
	await store.confirm({ authenticatedOwnerSubjectId: member.subject, confirmedAt: new Date().toISOString(), connectorInstanceId: member.connectionId, revision: proposed.revision });
	const own = await actAs(world, credentialActor("B", member.subject, "owner_token")).rs(`/v1/owner/connections/${member.connectionId}/config/revisions`);
	assert.equal(own.status, 200, `control: B reads their own setting history: ${own.text.slice(0, 200)}`);
	assert.ok(own.text.includes(member.subject), "control: the history carries set_by and confirmed_by");
	for (const reader of readers) {
		for (const path of [`/v1/owner/connections/${member.connectionId}/config/revisions`, `/v1/owner/connections/${member.connectionId}/config`]) {
			// biome-ignore lint/performance/noAwaitInLoops: two readers, two paths, in order.
			const reply = await fetch(`${world.rsUrl}${path}`, { headers: { Accept: "application/json", Authorization: `Bearer ${reader.token}` } });
			const text = await reply.text();
			assert.ok(reply.status >= 400, `${reader.name} must be refused ${path} (got ${reply.status})`);
			assert.deepEqual([member.subject, "set-by-b", "people gate test"].filter((needle) => text.includes(needle)), [], `${reader.name} sees B's set_by, confirmed_by or settings in ${path}`);
		}
	}
});

test("the activity trail, which prints the actor, names another person's app or account to no one but that person", async () => {
	const { readers, computer } = await memberComputerFixture();
	const member = B();
	const runId = "run_gate_actor_b";
	const traceId = "trace_gate_actor_b";
	const bootEpoch = "00000000-0000-4000-8000-0000000000b2";
	const actors = [{ type: "owner", id: member.subject }, { type: "device", id: computer.deviceId }];
	for (const [index, actor] of actors.entries()) {
		await emitSpineEvent({
			actor_id: actor.id, actor_type: actor.type, trace_id: traceId,
			data: { boot_epoch: bootEpoch, connection_id: member.connectionId, connector_instance_id: member.connectionId, seq: index + 1 },
			event_id: `evt_${runId}_${index}`, event_type: index === 0 ? "run.started" : "run.completed", object_id: runId, object_type: "run", run_id: runId, status: index === 0 ? "started" : "succeeded",
		});
	}
	const markers = actors.map((actor) => actor.id);
	const paths = ["/_ref/traces", `/_ref/traces/${traceId}`, "/_ref/runs", `/_ref/runs/${runId}`, `/_ref/runs/${runId}/timeline`];
	const own = await Promise.all(paths.map((path) => fetch(`${world.asUrl}${path}`, { headers: { Accept: "application/json", Cookie: member.sessionCookie } }).then(async (reply) => ({ path, status: reply.status, text: await reply.text() }))));
	assert.ok(own.some((reply) => reply.status === 200 && markers.every((marker) => reply.text.includes(marker))), `control: B's own trail names the actors: ${JSON.stringify(own.map((reply) => [reply.path, reply.status]))}`);
	const leaks: string[] = [];
	for (const reader of readers) {
		for (const path of paths) {
			// biome-ignore lint/performance/noAwaitInLoops: see above.
			const reply = await fetch(`${world.asUrl}${path}`, { headers: { Accept: "application/json", Cookie: reader.cookie } });
			const text = await reply.text();
			for (const marker of markers) if (text.includes(marker)) leaks.push(`${reader.name} read the actor ${marker} from ${path} (${reply.status})`);
		}
	}
	assert.deepEqual(leaks, []);
});

test("A's live session token cannot open a stream for B", async () => {
	const minted = await actAs(world, personActor(world, "A")).as("/_ref/owner-live/sessions", { method: "POST" });
	assert.equal(minted.status, 201);
	const path = (minted.body as { events_path: string }).events_path;
	const response = await fetch(`${world.asUrl}${path}`, {
		headers: { Accept: "text/event-stream", Cookie: B().sessionCookie },
		signal: AbortSignal.timeout(5000),
	});
	await response.body?.cancel();
	assert.notEqual(response.status, 200, "B cannot attach A's live token");
});

// P11. Home reads the apps and the data sources through the console's own client, with no person id: the
// answer must be the signed-in person's, so each person's Home is decided from their own facts. A new
// person with nothing connected must not inherit the admin's apps or sources.
peopleTest("home-reads-answer-for-the-person-signed-in", async () => {
	const people = createPeopleStore();
	const cora = { name: "Cora", password: "people-home-password-for-cora", signInName: "cora", subjectId: "owner_cora" };
	await people.createPerson({
		isAdmin: false, name: cora.name, signInName: cora.signInName, subjectId: cora.subjectId,
		verifier: await createOwnerPasswordVerifier(cora.password),
	});
	try {
		const coraCookie = await signInAs(world.asUrl, cora.signInName, cora.password);
		const homeReads = (read: <T>(fn: () => Promise<T>) => Promise<T>) => Promise.all([
			read(() => consoleHarness.refClient.listAppAccess()),
			read(() => consoleHarness.refClient.listConnectorSummaries({ limit: 100 })),
		]).then(([apps, sources]) => ({ apps: JSON.stringify(apps.data), appRows: apps.data.length, sourceRows: sources.data.length, sources: JSON.stringify(sources.data) }));
		const asPerson = (person: "A" | "B") => (fn: <T>() => Promise<T>) => consoleHarness.asRequest(person, fn as never);
		const a = await homeReads(asPerson("A") as never);
		const b = await homeReads(asPerson("B") as never);
		const c = await homeReads((fn) => consoleHarness.asCookie(coraCookie, fn));
		assert.ok(a.apps.includes(A().app.grantId), "control: A's Home includes A's app grant");
		assert.ok(a.sources.includes(A().connectionId), "control: A's Home includes A's connection");
		assert.ok(b.apps.includes(B().app.grantId), "control: B's Home includes B's app grant");
		assert.ok(b.sources.includes(B().connectionId), "control: B's Home includes B's connection");
		const leaks = [
			...(b.apps.includes(A().app.grantId) ? ["B's Home read A's app grant"] : []),
			...(b.sources.includes(A().connectionId) ? ["B's Home read A's connection"] : []),
			...(a.apps.includes(B().app.grantId) ? ["A's Home read B's app grant"] : []),
			...(a.sources.includes(B().connectionId) ? ["A's Home read B's connection"] : []),
			...(c.apps.includes(A().app.grantId) ? ["a new person's Home read A's app grant"] : []),
			...(c.sources.includes(A().connectionId) ? ["a new person's Home read A's connection"] : []),
			...(c.apps.includes(B().app.grantId) ? ["a new person's Home read B's app grant"] : []),
			...(c.sources.includes(B().connectionId) ? ["a new person's Home read B's connection"] : []),
		];
		assert.deepEqual(leaks, [], `a person's Home read another person's apps or sources: ${leaks.join("; ")}`);
		assert.deepEqual([c.appRows, c.sourceRows], [0, 0], "a person with nothing connected sees no apps and no sources, so their setup step is theirs alone");
	} finally {
		await sqlAll("DELETE FROM people WHERE subject_id = ? RETURNING subject_id", [cora.subjectId]);
	}
});

test("B's request to A's live events path is refused", async () => {
	const minted = await actAs(world, personActor(world, "A")).as("/_ref/owner-live/sessions", { method: "POST" });
	assert.equal(minted.status, 201);
	const token = (minted.body as { events_path: string }).events_path.split("/")[3];
	const reply = await asB().as(`/_ref/owner-live/${token}/events`);
	assert.equal(reply.status, 401);
});

registerCompletenessCheck("people-risks.test.ts");

// Last in the file: it spends the admin's sign-in attempt budget.
test("repeated wrong passwords on a recovery export end in 429 with Retry-After, not an endless 401", async () => {
	const attempt = () => fetch(`${world.rsUrl}/v1/owner/recovery-key/export`, {
		body: JSON.stringify({ password: "not the password" }), method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${A().ownerToken}` },
		signal: AbortSignal.timeout(5000),
	});
	let limited: Response | null = null;
	for (let tries = 0; tries < 150 && !limited; tries++) {
		// biome-ignore lint/performance/noAwaitInLoops: each attempt counts against one shared budget, in order.
		const reply = await attempt();
		if (reply.status === 429) limited = reply;
		else assert.equal(reply.status, 401, "a wrong password is refused until the limit trips");
	}
	assert.ok(limited, "the limiter trips");
	assert.ok(Number(limited.headers.get("retry-after")) > 0, "the answer says when to retry");
});
