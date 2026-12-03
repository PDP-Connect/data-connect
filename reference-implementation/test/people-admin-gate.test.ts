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
