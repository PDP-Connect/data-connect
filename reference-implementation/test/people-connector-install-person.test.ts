// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may change which connectors on an install with two people.
 *
 * Any signed-in person may add a service whose connector is not installed yet,
 * from the signed catalog's current release: that adds an option and touches
 * nobody's data. Changing an installed connector is an admin's: updating it,
 * choosing a version (install), uninstalling it, and local sources (they run
 * unreviewed code from a folder on the server). An update changes what runs
 * for every person's accounts of that service. A caller with no session, and a
 * paused or removed admin, is refused everywhere.
 *
 * The service is a recorder for update and the routes that change nothing
 * real; install and its answer are the real service's. What the real service
 * accepts (only verified catalog artifacts) is tested in
 * connector-install.test.ts. Runs on SQLite, and on PostgreSQL when
 * `PDPP_TEST_POSTGRES_URL` is set (the people world picks the store).
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
	type ConnectorInstallOptions,
	type ConnectorInstallRecord,
	type ConnectorInstallService,
	createConnectorInstallService,
	createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";
import type { LocalConnectorSourceRecord } from "../server/connector-install/local-source.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { startConsoleHarness } from "./helpers/people/console-harness.ts";
import { B_PASSWORD, type PeopleWorld, type PersonId, SIGN_IN_NAMES, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

/** An older signed version the catalog still lists, and the current approved one. */
const OLD_DIGEST = `sha256:${"a".repeat(64)}`;
const CURRENT_DIGEST = `sha256:${"d".repeat(64)}`;
const DIGEST = CURRENT_DIGEST;
const CONNECTOR = "people-install-fixture";

const calls: string[] = [];

const installed = {
	activatedAt: "2026-01-01T00:00:00.000Z",
	bindings: {},
	configDigest: DIGEST,
	connectorId: CONNECTOR,
	digest: DIGEST,
	entrypointPath: "dist/collection-profile.mjs",
	entrypointSha256: DIGEST,
	manifest: { connector_id: CONNECTOR },
	manifestPath: "profile/collection-profile.json",
	manifestSha256: DIGEST,
	provenancePath: "provenance.json",
	provenanceSha256: DIGEST,
	registry: "ghcr.io",
	repository: `pdp-connect/connector/${CONNECTOR}`,
	tier: null,
	version: "1.0.0",
} as unknown as ConnectorInstallRecord;

const localSource = {
	connectorId: CONNECTOR,
	connectorKey: CONNECTOR,
	displayName: CONNECTOR,
	entrypointPath: "dist/collection-profile.mjs",
	manifestPath: "profile/collection-profile.json",
	root: "/srv/fixture",
	selected: false,
	sourceId: "source-fixture",
	trust: "developer-local-unsigned",
	updatedAt: "2026-01-01T00:00:00.000Z",
	version: "1.0.0",
} as unknown as LocalConnectorSourceRecord;

let dataDir = "";
let real: ConnectorInstallService;
const installOptions: Array<ConnectorInstallOptions | undefined> = [];
const updateOptions: Array<ConnectorInstallOptions | undefined> = [];

function writeFixture(root: string, version: string): void {
	mkdirSync(join(root, "profile"), { recursive: true });
	mkdirSync(join(root, "dist"), { recursive: true });
	writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify({ connector_id: CONNECTOR, version }));
	writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
	writeFileSync(join(root, "provenance.json"), "{}\n");
}

/** Install and its answer are the real service's (two catalog versions, a fake artifact); the rest records. */
const recorder: ConnectorInstallService = {
	addLocalSource: async () => { calls.push("local-add"); return localSource; },
	catalog: async () => [],
	inspectSelected: async () => { throw new Error("unused"); },
	install: async (connectorId, digest, mode, options) => {
		calls.push("install");
		installOptions.push(options);
		return real.install(connectorId, digest, mode, options);
	},
	listLocalSources: async () => { calls.push("local-list"); return []; },
	reloadLocalSource: async () => { calls.push("local-reload"); return localSource; },
	removeLocalSource: async () => { calls.push("local-remove"); },
	selectLocalSource: async () => { calls.push("local-select"); },
	status: async () => [],
	uninstall: async () => { calls.push("uninstall"); },
	update: (_connectorId, options) => { calls.push("update"); updateOptions.push(options); return Promise.resolve(installed); },
};

let world: PeopleWorld;

before(async () => {
	dataDir = mkdtempSync(join(tmpdir(), "people-install-person-"));
	const entry = {
		bindings: {},
		config_digest: `sha256:${"c".repeat(64)}`,
		connector_id: CONNECTOR,
		connector_key: CONNECTOR,
		tier: "supported" as const,
	};
	real = createConnectorInstallService({
		catalogLoader: async () => [
			{ ...entry, digest: OLD_DIGEST, version: "1.0.0" },
			{ ...entry, digest: CURRENT_DIGEST, latest: true, version: "2.0.0" },
		],
		dataDir,
		installArtifact: (root, target) => writeFixture(root, target.version ?? "0.0.0"),
		registerManifest: () => Promise.resolve(),
		store: createFileConnectorInstallStore(dataDir),
	});
	world = await startPeopleWorld({ connectorInstallService: recorder });
});
after(async () => {
	await world.close();
	rmSync(dataDir, { force: true, recursive: true });
});

const BODIES: Record<string, Record<string, unknown>> = {
	install: { connector_id: CONNECTOR, digest: CURRENT_DIGEST },
	"install-for-add": { connector_id: CONNECTOR, digest: CURRENT_DIGEST },
	update: { connector_id: CONNECTOR },
	uninstall: { connector_key: CONNECTOR },
	"local-sources/add": { source_path: "/srv/fixture" },
	"local-sources/reload": { source_id: "source-fixture" },
	"local-sources/remove": { source_id: "source-fixture" },
	"local-sources/select": { connector_key: CONNECTOR, source_id: "source-fixture" },
};

/** The console's call: the person's own session and CSRF pair, as the console forwards them. */
async function sessionHeaders(cookie: string, csrf = true): Promise<Record<string, string>> {
	const page = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: cookie } });
	const csrfCookie = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie, "control: the sign-in page supplies a CSRF pair");
	return {
		Cookie: `${cookie}; ${csrfCookie}`,
		...(csrf ? { "x-pdpp-csrf": csrfCookie.slice("pdpp_owner_csrf=".length) } : {}),
	};
}

async function postAs(cookie: string | null, route: string, csrf = true, body: Record<string, unknown> = BODIES[route] ?? {}) {
	const headers: Record<string, string> = { "content-type": "application/json", ...(cookie ? await sessionHeaders(cookie, csrf) : {}) };
	const response = await fetch(`${world.rsUrl}/v1/owner/connector-install/${route}`, {
		body: JSON.stringify(body), headers, method: "POST",
	});
	return { status: response.status, text: await response.text() };
}

function post(person: PersonId | null, route: string, csrf = true, body?: Record<string, unknown>) {
	return postAs(person ? world.people[person].sessionCookie : null, route, csrf, body);
}

const activeDigest = async () => (await real.status()).find((record) => record.connectorId === CONNECTOR)?.digest;

/** Adding a service whose connector is not installed: any signed-in person. */
const PERSON_ROUTES = ["install-for-add"];
/** Changing an installed connector, or what code the server runs: an admin. */
const ADMIN_ROUTES = ["install", "update", "uninstall", "local-sources/add", "local-sources/reload", "local-sources/remove", "local-sources/select"];

test("a person who is not an admin cannot update a connector, choose its version, uninstall it or touch local sources", async () => {
	assert.ok(!world.people.B.admin, "control: B is not an admin");
	for (const route of ADMIN_ROUTES) {
		calls.length = 0;
		const response = await post("B", route);
		assert.equal(response.status, 403, `B ${route} answered ${response.status}: ${response.text}`);
		assert.match(response.text, /not_admin/, `B ${route} is refused as not an admin`);
		assert.deepEqual(calls, [], `B ${route} reached the service`);
	}
	assert.equal(await activeDigest(), undefined, "nothing was installed");
});

test("a person who is not an admin can add a service whose connector is not installed", async () => {
	assert.equal(await activeDigest(), undefined, "control: the connector is not installed");
	calls.length = 0;
	const added = await post("B", "install-for-add");
	assert.equal(added.status, 201, `B's add answered ${added.status}: ${added.text}`);
	assert.deepEqual(calls, ["install"]);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "B's add installed the current release");
});

test("adding cannot replace the installed release unless the caller is an admin", async () => {
	installOptions.length = 0;
	const rollback = await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST });
	assert.equal(rollback.status, 201, `A's choice of the older version answered ${rollback.status}: ${rollback.text}`);
	assert.equal(await activeDigest(), OLD_DIGEST, "control: an admin may choose the older version");
	assert.deepEqual(installOptions, [undefined], "an admin's install carries no restriction");

	installOptions.length = 0;
	const refused = await post("B", "install-for-add");
	assert.equal(refused.status, 403, `B's add over the installed release answered ${refused.status}: ${refused.text}`);
	assert.match(refused.text, /connector_update_not_admin/);
	assert.equal(await activeDigest(), OLD_DIGEST, "the installed release stayed");

	const allowed = await post("A", "install-for-add");
	assert.equal(allowed.status, 201, `A's add over the installed release answered ${allowed.status}: ${allowed.text}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "an admin's add updates the installed release");

	const again = await post("B", "install-for-add");
	assert.equal(again.status, 201, `B's add of the release already installed answered ${again.status}: ${again.text}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "adding the installed release changes nothing");
});

test("an admin's update carries no restriction and the release the admin saw; a malformed digest is refused", async () => {
	updateOptions.length = 0;
	assert.equal((await post("A", "update")).status, 200);
	assert.equal((await post("A", "update", true, { connector_id: CONNECTOR, digest: CURRENT_DIGEST })).status, 200);
	assert.deepEqual(updateOptions, [undefined, { expectDigest: CURRENT_DIGEST }]);
	updateOptions.length = 0;
	const malformed = await post("A", "update", true, { connector_id: CONNECTOR, digest: "latest" });
	assert.equal(malformed.status, 400);
	assert.deepEqual(updateOptions, [], "a malformed digest never reaches the service");
});

test("an admin can do all of them", async () => {
	for (const route of [...PERSON_ROUTES, ...ADMIN_ROUTES]) {
		calls.length = 0;
		const response = await post("A", route);
		assert.ok(response.status === 200 || response.status === 201, `A ${route} answered ${response.status}: ${response.text}`);
		assert.equal(calls.length, 1, `A ${route} reached the service`);
	}
});

test("a caller with no session is refused everywhere", async () => {
	for (const route of [...PERSON_ROUTES, ...ADMIN_ROUTES]) {
		calls.length = 0;
		const response = await post(null, route);
		assert.ok([401, 403].includes(response.status), `unsigned ${route} answered ${response.status}: ${response.text}`);
		assert.deepEqual(calls, [], `unsigned ${route} reached the service`);
	}
});

test("a person's owner token without a session is refused everywhere", async () => {
	for (const route of [...PERSON_ROUTES, ...ADMIN_ROUTES]) {
		calls.length = 0;
		const response = await fetch(`${world.rsUrl}/v1/owner/connector-install/${route}`, {
			body: JSON.stringify(BODIES[route]),
			headers: { Authorization: `Bearer ${world.people.B.ownerToken}`, "content-type": "application/json" },
			method: "POST",
		});
		assert.ok([401, 403].includes(response.status), `B's token alone on ${route} answered ${response.status}`);
		assert.deepEqual(calls, [], `B's token alone on ${route} reached the service`);
	}
});

test("a session without its CSRF header is refused, an admin's too", async () => {
	for (const person of ["A", "B"] as const) {
		for (const route of [...PERSON_ROUTES, "update"]) {
			calls.length = 0;
			const response = await post(person, route, false);
			assert.equal(response.status, 403, `${person} ${route} without CSRF answered ${response.status}: ${response.text}`);
			assert.deepEqual(calls, [], `${person} ${route} without CSRF reached the service`);
		}
	}
});

/** The listing names server folders and artifact paths, so it is for an admin's own session (with its CSRF pair, as the console sends it). */
async function listLocalSources(headers: Record<string, string>) {
	const response = await fetch(`${world.rsUrl}/v1/owner/connector-install/local-sources`, { headers });
	return { status: response.status, text: await response.text() };
}

test("the local sources listing is for an admin's session only", async () => {
	const person = world.people.B;
	const admin = world.people.A;
	calls.length = 0;
	const byToken = await listLocalSources({ Authorization: `Bearer ${person.ownerToken}` });
	assert.ok([401, 403].includes(byToken.status), `B's owner token answered ${byToken.status}: ${byToken.text}`);
	const bySession = await listLocalSources(await sessionHeaders(person.sessionCookie));
	assert.equal(bySession.status, 403, `B's session answered ${bySession.status}: ${bySession.text}`);
	const unsigned = await listLocalSources({});
	assert.ok([401, 403].includes(unsigned.status), `unsigned answered ${unsigned.status}`);
	const adminToken = await listLocalSources({ Authorization: `Bearer ${admin.ownerToken}` });
	assert.ok([401, 403].includes(adminToken.status), `an admin's owner token alone answered ${adminToken.status}`);
	assert.deepEqual(calls, [], "none of those reached the service");
	const adminSession = await listLocalSources(await sessionHeaders(admin.sessionCookie));
	assert.equal(adminSession.status, 200, `A's session answered ${adminSession.status}: ${adminSession.text}`);
	assert.deepEqual(calls, ["local-list"]);
});

const CONSOLE = new URL("../../apps/console/src/app/(console)/", import.meta.url);

test("the console offers update and Reinstall to exactly whom the server lets change connectors", async () => {
	const harness = await startConsoleHarness(world);
	const { loadOwnerSessionInventory } = await import(new URL("settings/owner-sessions-data.ts", CONSOLE).href) as {
		loadOwnerSessionInventory: () => Promise<{ enabled: boolean; isAdmin: boolean }>;
	};
	const { isInvitedPerson } = await import(new URL("settings/invited-person.ts", CONSOLE).href) as {
		isInvitedPerson: (inventory: { enabled: boolean; isAdmin: boolean }) => boolean;
	};
	const { updateConnector } = await import(new URL("lib/connector-install-client.ts", CONSOLE).href) as {
		updateConnector: (connectorId: string, expectDigest?: string) => Promise<unknown>;
	};
	await harness.asRequest("A", () => harness.ownerToken.getOwnerToken());
	for (const person of ["A", "B"] as const) {
		// What the source page reads to decide whether to offer the buttons, and what the button then sends.
		const offered = !isInvitedPerson(await harness.asRequest(person, () => loadOwnerSessionInventory()));
		calls.length = 0;
		const sent = await harness.asRequest(person, () => updateConnector(CONNECTOR, CURRENT_DIGEST)).then(
			() => 200,
			(error: unknown) => (error as { status?: number }).status ?? -1,
		);
		assert.equal(offered, person === "A", `${person} is offered the buttons only as an admin`);
		assert.equal(sent, offered ? 200 : 403, `${person}'s update from the console is answered as the page offered it`);
		assert.deepEqual(calls, offered ? ["update"] : [], `${person}'s update reached the service only when offered`);
	}
});

/** A's own call to a people route, as the People page sends it. */
async function asA(path: string, body: Record<string, unknown>): Promise<number> {
	const response = await fetch(`${world.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: world.people.A.sessionCookie },
		method: "POST",
		redirect: "manual",
	});
	return response.status;
}

// Last in the file: it ends B's sessions.
test("an admin who is paused or removed can no longer update", async () => {
	const b = await createPeopleStore().findBySubject(world.people.B.subject);
	assert.ok(b, "control: B is a person");
	assert.equal(await asA(`/owner/people/${b.personId}/role`, { role: "admin" }), 204, "control: A makes B an admin");
	let cookie = world.people.B.sessionCookie;
	calls.length = 0;
	assert.equal((await postAs(cookie, "update")).status, 200, "control: B, now an admin, updates");
	assert.deepEqual(calls, ["update"]);

	for (const action of ["pause", "remove"] as const) {
		assert.equal(await asA(`/owner/people/${b.personId}/access`, { action }), 204, `control: A ends B's access (${action})`);
		calls.length = 0;
		const refused = await postAs(cookie, "update");
		assert.ok([401, 403].includes(refused.status), `B ${action}d answered ${refused.status}: ${refused.text}`);
		assert.deepEqual(calls, [], `B ${action}d reached the service`);
		assert.equal(await asA(`/owner/people/${b.personId}/access`, { action: "restore" }), 204, "control: A brings B back");
		cookie = await signInAs(world.asUrl, SIGN_IN_NAMES.B, B_PASSWORD);
		calls.length = 0;
		assert.equal((await postAs(cookie, "update")).status, 200, `control: B, brought back as an admin after ${action}, updates`);
	}
});
