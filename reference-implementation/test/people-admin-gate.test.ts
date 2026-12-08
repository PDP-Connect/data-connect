// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server pages on the resource server (remote access, app settings, launch at login, data source
 * folders and uninstall) belong to an admin. A member who holds a valid owner bearer, or a valid
 * sign-in, must be refused on every one of them, while an admin is not.
 *
 * `fixtures/people/access-manifest.json` marks each such route with `adminGate`:
 *   bearer   a read or write the console makes with the owner bearer. Gate: `requireInstallAdminBearer`.
 *   session  a change the console makes with the person's own sign-in and CSRF pair. Gate: `requireInstallAdmin`.
 * This file replays every marked route as the member (refused, 403 `not_admin`) and as the admin (the
 * control: not refused), so a route that loses its gate, or one marked here without one, fails.
 * Breaking either gate once fails every route that shares it.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { createConnectorInstallService, createFileConnectorInstallStore } from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { startPeopleWorld, type PeopleWorld } from "./helpers/people/world.ts";

type Gate = "bearer" | "session";
interface Entry { adminGate?: Gate; class?: string; result: string }
const manifest = JSON.parse(readFileSync(new URL("./fixtures/people/access-manifest.json", import.meta.url), "utf8")) as { entries: Record<string, Entry> };

const gated = Object.entries(manifest.entries)
	.filter(([key, entry]) => key.startsWith("RS ") && entry.adminGate !== undefined)
	.map(([key, entry]) => {
		const [, method, path] = key.split(" ") as [string, string, string];
		return { gate: entry.adminGate as Gate, key, method, path: path.replace(/:\w+/g, "probe-x") };
	});

/** Read by every member of this install, by design: people install connectors and their pages refresh from these. */
const MEMBER_READABLE = [
	"/v1/owner/connector-install/catalog",
	"/v1/owner/connector-install/readiness",
	"/v1/owner/connector-install/status",
	"/v1/owner/live/revisions",
];

const PUBLIC_CONNECTOR = "people-public-catalog-fixture";
let world: PeopleWorld;
let catalogDir: string | undefined;
before(async () => {
	catalogDir = await mkdtemp(join(tmpdir(), "people-admin-catalog-"));
	world = await startPeopleWorld({
		connectorInstallService: createConnectorInstallService({
			...installedConnectorManifestRegistration,
			dataDir: catalogDir,
			store: createFileConnectorInstallStore(catalogDir),
			catalogLoader: async () => [{
				connector_id: PUBLIC_CONNECTOR,
				connector_key: PUBLIC_CONNECTOR,
				digest: `sha256:${"a".repeat(64)}`,
				latest: true,
				version: "1.0.0",
			}],
		}),
	});
});
after(async () => {
	try {
		await world?.close();
	} finally {
		if (catalogDir) await rm(catalogDir, { recursive: true, force: true });
	}
});

async function csrfCookieOf(sessionCookie: string): Promise<string> {
	const page = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: sessionCookie } });
	await page.arrayBuffer();
	const cookie = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(cookie, "control: the sign-in page issues a CSRF cookie");
	return cookie.slice("pdpp_owner_csrf=".length);
}

async function call(who: "A" | "B", route: { gate: Gate; method: string; path: string }): Promise<{ status: number; code: string }> {
	const person = world.people[who];
	const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
	if (route.gate === "bearer") headers.Authorization = `Bearer ${person.ownerToken}`;
	else {
		const csrf = await csrfCookieOf(person.sessionCookie);
		headers.Cookie = `${person.sessionCookie}; pdpp_owner_csrf=${csrf}`;
		headers["x-pdpp-csrf"] = csrf;
	}
	const reply = await fetch(`${world.rsUrl}${route.path}`, { method: route.method, headers, ...(route.method === "GET" ? {} : { body: "{}" }) });
	const text = await reply.text();
	let code = "";
	try { code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? ""; } catch { /* not JSON */ }
	return { code, status: reply.status };
}

/** Admin exports with a gate of their own (the admin's session, then their password typed again); owner-recovery-kit-route.test.ts and owner-recovery-key-route.test.ts replay them. */
const OWN_GATE = ["RS POST /v1/owner/recovery-key/export", "RS POST /v1/owner/recovery-kit/export"];

/** Every route where the member is not refused 403 `not_admin`, or the admin (the control) is refused. */
async function sweep(routes: typeof gated): Promise<string[]> {
	const problems: string[] = [];
	for (const route of routes) {
		const member = await call("B", route);
		if (member.status !== 403 || member.code !== "not_admin") problems.push(`${route.key}: the member got ${member.status} ${member.code}, not 403 not_admin`);
		const admin = await call("A", route);
		if (admin.status === 401 || admin.status === 403) problems.push(`control ${route.key}: the admin was refused (${admin.status} ${admin.code})`);
	}
	return problems;
}

test("every resource-server route the manifest calls admin and refused names its gate", () => {
	const unnamed = Object.entries(manifest.entries)
		.filter(([key, entry]) => key.startsWith("RS ") && entry.class === "admin" && entry.result === "refused" && entry.adminGate === undefined && !OWN_GATE.includes(key))
		.map(([key]) => key);
	assert.deepEqual(unnamed, [], "name `adminGate` (bearer or session) so this file replays the route");
	assert.ok(gated.length >= 47, `the manifest marks ${gated.length} admin routes; expected at least 47`);
});

test("a member's owner bearer is refused on the admin pages the console reads with a bearer", async () => {
	const routes = gated.filter((route) => route.gate === "bearer");
	assert.ok(routes.length >= 16, "the sweep found too few bearer routes");
	assert.deepEqual(await sweep(routes), []);
});

test("a member's sign-in is refused on the admin changes the console makes with the person's own session", async () => {
	const routes = gated.filter((route) => route.gate === "session");
	assert.ok(routes.length >= 31, "the sweep found too few session routes");
	assert.deepEqual(await sweep(routes), []);
});

test("the admin's bearer is not accepted where the admin's own sign-in is required", async () => {
	const route = gated.find((candidate) => candidate.gate === "session" && candidate.method === "POST");
	assert.ok(route);
	const reply = await fetch(`${world.rsUrl}${route.path}`, {
		method: route.method,
		headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${world.people.A.ownerToken}` },
		body: "{}",
	});
	await reply.arrayBuffer();
	assert.ok(reply.status === 401 || reply.status === 403, `a bearer alone must not change an install setting, got ${reply.status}`);
});

test("the install's status reads people use to add a source stay open to a member", async () => {
	for (const path of MEMBER_READABLE) {
		const reply = await fetch(`${world.rsUrl}${path}`, { headers: { Accept: "application/json", Authorization: `Bearer ${world.people.B.ownerToken}` } });
		await reply.arrayBuffer();
		assert.equal(reply.status, 200, `${path}: a member reads it (people install connectors from the verified catalog)`);
	}
});

test("all four member-readable install replies have public shape and no person's ids", async () => {
	const routeObjects: Record<(typeof MEMBER_READABLE)[number], string> = {
		"/v1/owner/connector-install/catalog": "connector_install_catalog",
		"/v1/owner/connector-install/readiness": "connector_browser_enrollment_readiness",
		"/v1/owner/connector-install/status": "connector_install_status",
		"/v1/owner/live/revisions": "owner_live_revisions",
	};
	const privateIds = Object.values(world.people).flatMap((person) => [
		person.subject,
		person.app.clientId,
		person.app.grantId,
		person.blobId,
		person.collector.connectorInstanceId,
		person.collector.deviceId,
		person.collector.sourceInstanceId,
		person.connectionId,
		person.pendingConsent.deviceCode,
		person.pendingConsent.requestUri,
		person.recordKey,
		person.runs.finished,
		person.runs.running,
		person.scheduleConnectionId,
		person.webhook.subscriptionId,
	]);
	for (const path of MEMBER_READABLE) {
		for (const who of ["A", "B"] as const) {
			const response = await fetch(`${world.rsUrl}${path}`, {
				headers: { Accept: "application/json", Authorization: `Bearer ${world.people[who].ownerToken}` },
			});
			const body = await response.text();
			assert.equal(response.status, 200, `${path}: ${who} can read this install-wide status`);
			const payload = JSON.parse(body) as { data?: { connector_id?: string }[]; object?: string };
			assert.equal(payload.object, routeObjects[path], `${path}: ${who} receives the public wire object`);
			if (path === "/v1/owner/connector-install/catalog") {
				assert.deepEqual(payload.data?.map((entry) => entry.connector_id), [PUBLIC_CONNECTOR]);
			}
			for (const id of privateIds) {
				assert.ok(!body.includes(id), `${path}: ${who}'s response includes a person's private id ${id}`);
			}
		}
	}
});

test("app reads revise only the grant owner's polling and live stream", async () => {
	const { A, B } = world.people;
	assert.ok(A.admin && !B.admin && A.app.grantId !== B.app.grantId);
	const abort = new AbortController();
	type Revisions = Record<string, string>;
	type LiveEvent = { topic?: string; revision?: string; revisions?: Revisions };

	async function poll(person: typeof A): Promise<Revisions> {
		const response = await fetch(`${world.rsUrl}/v1/owner/live/revisions`, {
			headers: { Authorization: `Bearer ${person.ownerToken}` },
		});
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("Cache-Control"), "private, no-store");
		const body = await response.json() as { data: { revisions: Revisions } };
		assert.equal(typeof body.data.revisions["app-reads"], "string");
		return body.data.revisions;
	}

	async function subscribe(person: typeof A) {
		const headers = { Cookie: person.sessionCookie };
		const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]);
		const mint = await fetch(`${world.asUrl}/_ref/owner-live/sessions`, { headers, method: "POST", signal });
		assert.equal(mint.status, 201);
		const { events_path } = await mint.json() as { events_path: string };
		const response = await fetch(`${world.asUrl}${events_path}`, { headers, signal });
		assert.equal(response.status, 200);
		assert.ok(response.body);
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		return async (event: string, topic?: string): Promise<LiveEvent> => {
			for (;;) {
				const end = buffer.indexOf("\n\n");
				if (end === -1) {
					const next = await reader.read();
					assert.ok(!next.done, `the live stream closed before ${event}`);
					buffer += decoder.decode(next.value, { stream: true });
					continue;
				}
				const frame = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (!frame.startsWith(`event: ${event}\ndata: `)) continue;
				const data = JSON.parse(frame.split("\ndata: ")[1] ?? "") as LiveEvent;
				if (!topic || data.topic === topic) return data;
			}
		};
	}

	async function readAsGrantedApp(person: typeof A) {
		const response = await fetch(`${world.rsUrl}/v1/streams/messages/records?connector_id=${person.connectorId}&connector_instance_id=${person.connectionId}`, {
			headers: { Authorization: `Bearer ${person.app.accessToken}` },
		});
		assert.equal(response.status, 200);
		const body = await response.text();
		assert.ok(body.includes(person.recordKey), "the granted read returns its owner's record");
	}

	try {
		const [a, b] = await Promise.all([subscribe(A), subscribe(B)]);
		let [aBefore, bBefore] = await Promise.all([poll(A), poll(B)]);
		assert.deepEqual((await a("hello")).revisions, aBefore);
		assert.deepEqual((await b("hello")).revisions, bBefore);

		for (const [person, peer, next] of [[A, B, a], [B, A, b], [A, B, a]] as const) {
			const [ownBefore, peerBefore] = person.admin ? [aBefore, bBefore] : [bBefore, aBefore];
			await readAsGrantedApp(person);
			const [ownAfter, peerAfter] = await Promise.all([poll(person), poll(peer)]);
			assert.notEqual(ownAfter["app-reads"], ownBefore["app-reads"], "the app read advances its owner's revision");
			assert.deepEqual(peerAfter, peerBefore, "the other person's revision map stays stable");
			assert.equal((await next("invalidate", "app-reads")).revision, ownAfter["app-reads"]);
			if (person.admin) aBefore = ownAfter;
			else bBefore = ownAfter;
		}
		const [reopenedA, reopenedB] = await Promise.all([subscribe(A), subscribe(B)]);
		assert.deepEqual((await reopenedA("hello")).revisions, aBefore);
		assert.deepEqual((await reopenedB("hello")).revisions, bBefore);
	} finally {
		abort.abort();
	}
});

test("the admin can read representative bearer and sign-in gated settings", async () => {
	const bearerReply = await fetch(`${world.rsUrl}/v1/owner/app-config`, {
		headers: { Accept: "application/json", Authorization: `Bearer ${world.people.A.ownerToken}` },
	});
	const bearerBody = await bearerReply.json() as { object?: string };
	assert.equal(bearerReply.status, 200);
	assert.equal(bearerBody.object, "app_config");

	const csrf = await csrfCookieOf(world.people.A.sessionCookie);
	const sessionReply = await fetch(`${world.rsUrl}/v1/owner/connector-install/local-sources`, {
		headers: {
			Accept: "application/json",
			Cookie: `${world.people.A.sessionCookie}; pdpp_owner_csrf=${csrf}`,
			"x-pdpp-csrf": csrf,
		},
	});
	await sessionReply.arrayBuffer();
	assert.equal(sessionReply.status, 200, "the admin's own session can read local sources");
});
