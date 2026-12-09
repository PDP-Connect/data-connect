// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may change which connectors on an install with two people.
 *
 * One rule, decided on the server by what the act does, not by which page or
 * route asked. Putting in a connector that is missing (a first add, or
 * Reinstall when it is missing) is open to any signed-in person, for a release
 * the signed catalog offers to add. Changing or removing an installed version
 * is an admin's: update, choosing a version, uninstall, and a Reinstall that
 * would replace a different installed version. Local sources (unreviewed code
 * from a folder on the server) are an admin's. A caller with no session, and a
 * paused or removed admin, is refused everywhere.
 *
 * Add, update and install go through the real install service (a catalog with
 * two versions, a fake artifact); uninstall and local sources record. Runs on
 * SQLite, and on PostgreSQL when `PDPP_TEST_POSTGRES_URL` is set (the people
 * world picks the store).
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
	type ConnectorInstallOptions,
	type ConnectorInstallService,
	createConnectorInstallService,
	createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";
import { withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import type { LocalConnectorSourceRecord } from "../server/connector-install/local-source.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { startConsoleHarness } from "./helpers/people/console-harness.ts";
import { B_PASSWORD, type PeopleWorld, type PersonId, SIGN_IN_NAMES, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

/** An older signed version the catalog still lists, and the current approved one. */
const OLD_DIGEST = `sha256:${"a".repeat(64)}`;
const CURRENT_DIGEST = `sha256:${"d".repeat(64)}`;
const CONNECTOR = "people-install-fixture";
/** Published, but only as an experimental release: the catalog does not offer it to add. */
const EXPERIMENTAL = "people-install-experimental";

const calls: string[] = [];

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
/** The catalog's current approved release of CONNECTOR, as a test changes it (`null`: withdrawn). */
let currentRelease: { digest: string; version: string } | null = null;
/** Runs once, right after the next catalog read, to change the catalog between two reads. */
let afterNextCatalogRead: (() => void) | undefined;
let real: ConnectorInstallService;
let store: ReturnType<typeof createFileConnectorInstallStore>;
const installOptions: Array<ConnectorInstallOptions | undefined> = [];
const updateOptions: Array<ConnectorInstallOptions | undefined> = [];

function writeFixture(root: string, connectorId: string, version: string): void {
	mkdirSync(join(root, "profile"), { recursive: true });
	mkdirSync(join(root, "dist"), { recursive: true });
	writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify({ connector_id: connectorId, version }));
	writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
	writeFileSync(join(root, "provenance.json"), "{}\n");
}

/** Install, add and update and their answers are the real service's; the rest records. */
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
	update: (connectorId, options) => { calls.push("update"); updateOptions.push(options); return real.update(connectorId, options); },
};

let world: PeopleWorld;

before(async () => {
	currentRelease = { digest: CURRENT_DIGEST, version: "2.0.0" };
	dataDir = mkdtempSync(join(tmpdir(), "people-install-person-"));
	const entry = {
		bindings: {},
		config_digest: `sha256:${"c".repeat(64)}`,
		connector_id: CONNECTOR,
		connector_key: CONNECTOR,
		tier: "supported" as const,
	};
	store = createFileConnectorInstallStore(dataDir);
	real = createConnectorInstallService({
		catalogLoader: async () => {
			const entries = [
				{ ...entry, digest: OLD_DIGEST, version: "1.0.0" },
				...(currentRelease ? [{ ...entry, ...currentRelease, latest: true }] : []),
				{ ...entry, connector_id: EXPERIMENTAL, connector_key: EXPERIMENTAL, digest: `sha256:${"e".repeat(64)}`, latest: true, tier: "experimental", version: "0.1.0" },
			];
			const changeAfter = afterNextCatalogRead;
			afterNextCatalogRead = undefined;
			changeAfter?.();
			return entries;
		},
		dataDir,
		installArtifact: (root, target) => writeFixture(root, target.connector_id, target.version ?? "0.0.0"),
		registerManifest: () => Promise.resolve(),
		store,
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

/** Putting in a missing connector: any signed-in person (the service refuses a change to an installed one). */
const PERSON_ROUTES = ["install-for-add", "update"];
/** Choosing a version, uninstalling, local sources: an admin. */
const ADMIN_ROUTES = ["install", "uninstall", "local-sources/add", "local-sources/reload", "local-sources/remove", "local-sources/select"];

test("a person who is not an admin cannot choose a version, uninstall or touch local sources", async () => {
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
	const added = await post("B", "install-for-add");
	assert.equal(added.status, 201, `B's add answered ${added.status}: ${added.text}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "B's add installed the current release");
	const again = await post("B", "install-for-add");
	assert.equal(again.status, 201, `B's add of the release already installed answered ${again.status}: ${again.text}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "adding the installed release changes nothing");
});

test("Reinstall of a missing connector is open to a person who is not an admin", async () => {
	await store.deactivate(CONNECTOR);
	assert.equal(await activeDigest(), undefined, "control: the connector is missing");
	// Reinstall names no version: it asks for the current one.
	const reinstalled = await post("B", "update", true, { connector_id: CONNECTOR });
	assert.equal(reinstalled.status, 200, `B's Reinstall answered ${reinstalled.status}: ${reinstalled.text}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "B put the current release back");
});

test("changing an installed version is an admin's, by update, Reinstall or add", async () => {
	installOptions.length = 0;
	const pinned = await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST });
	assert.equal(pinned.status, 201, `A's choice of the older version answered ${pinned.status}: ${pinned.text}`);
	assert.equal(await activeDigest(), OLD_DIGEST, "control: an admin may choose the older version");
	assert.deepEqual(installOptions, [undefined], "an admin's install carries no restriction");

	const asks: Array<[string, Record<string, unknown>]> = [
		["update", { connector_id: CONNECTOR, digest: CURRENT_DIGEST }],
		["update", { connector_id: CONNECTOR }],
		["install-for-add", { connector_id: CONNECTOR, digest: CURRENT_DIGEST }],
	];
	for (const [route, body] of asks) {
		const refused = await post("B", route, true, body);
		assert.equal(refused.status, 403, `B's ${route} ${JSON.stringify(body)} over the older version answered ${refused.status}: ${refused.text}`);
		assert.match(refused.text, /connector_update_not_admin/);
		assert.equal(await activeDigest(), OLD_DIGEST, "the installed version stayed");
	}

	updateOptions.length = 0;
	const updated = await post("A", "update", true, { connector_id: CONNECTOR, digest: CURRENT_DIGEST });
	assert.equal(updated.status, 200, `A's update answered ${updated.status}: ${updated.text}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "an admin updates");
	assert.deepEqual(updateOptions, [{ expectDigest: CURRENT_DIGEST }], "an admin's update carries no restriction");
});

/** The stored install record as it is, verified or not (status() lists only verified ones). */
async function stored(connectorId: string) {
	const record = await store.getActive(connectorId);
	return record ? { activatedAt: record.activatedAt, digest: record.digest, version: record.version } : null;
}

/** Files on disk that no longer match what was installed, as after a failed disk or a hand edit. */
async function damage(connectorId: string): Promise<void> {
	const record = await store.getActive(connectorId);
	assert.ok(record, `control: ${connectorId} is installed`);
	chmodSync(join(record.root, record.entrypointPath), 0o644);
	writeFileSync(join(record.root, record.entrypointPath), "export const changed = true;\n");
}

const EXPERIMENTAL_DIGEST = `sha256:${"e".repeat(64)}`;

// The "Experimental data sources" switch lives in each browser and any person can turn it on, so it only changes what
// the Add page lists. What a person who is not an admin can install is the server's catalog check, on every route.
test("a person who is not an admin cannot install an experimental release by add, Reinstall or repair", async () => {
	assert.equal(await stored(EXPERIMENTAL), null, "control: not installed");
	const add = await post("B", "install-for-add", true, { connector_id: EXPERIMENTAL, digest: EXPERIMENTAL_DIGEST });
	assert.equal(add.status, 409, `B's add answered ${add.status}: ${add.text}`);
	assert.match(add.text, /connector_add_not_offered/);
	assert.equal(await stored(EXPERIMENTAL), null, "the add installed nothing");

	const reinstall = await post("B", "update", true, { connector_id: EXPERIMENTAL });
	assert.equal(reinstall.status, 409, `B's Reinstall answered ${reinstall.status}: ${reinstall.text}`);
	assert.match(reinstall.text, /connector_add_not_offered/);
	assert.equal(await stored(EXPERIMENTAL), null, "the Reinstall installed nothing");

	const byAdmin = await post("A", "update", true, { connector_id: EXPERIMENTAL });
	assert.equal(byAdmin.status, 200, `control: A installs the experimental release (${byAdmin.status}: ${byAdmin.text})`);
	await damage(EXPERIMENTAL);
	const before = await stored(EXPERIMENTAL);
	const repair = await post("B", "update", true, { connector_id: EXPERIMENTAL });
	assert.equal(repair.status, 409, `B's repair answered ${repair.status}: ${repair.text}`);
	assert.match(repair.text, /connector_add_not_offered/);
	assert.deepEqual(await stored(EXPERIMENTAL), before, "the repair changed nothing");
	await store.deactivate(EXPERIMENTAL);
});

test("a person's repair never moves the version", async () => {
	assert.equal((await stored(CONNECTOR))?.digest, CURRENT_DIGEST, "control: the current release is installed");
	await damage(CONNECTOR);
	assert.equal((await real.status()).some((record) => record.connectorId === CONNECTOR), false, "control: its files no longer verify");
	const repaired = await post("B", "update", true, { connector_id: CONNECTOR });
	assert.equal(repaired.status, 200, `B's repair of the same release answered ${repaired.status}: ${repaired.text}`);
	assert.deepEqual(
		{ digest: (await stored(CONNECTOR))?.digest, version: (await stored(CONNECTOR))?.version },
		{ digest: CURRENT_DIGEST, version: "2.0.0" },
		"the repair put back the same version",
	);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "and its files verify again");

	assert.equal((await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST })).status, 201, "control: A pins the older version");
	await damage(CONNECTOR);
	const before = await stored(CONNECTOR);
	for (const [route, body] of [
		["update", { connector_id: CONNECTOR }],
		["install-for-add", { connector_id: CONNECTOR, digest: CURRENT_DIGEST }],
	] as const) {
		const refused = await post("B", route, true, body);
		assert.ok([403, 409].includes(refused.status), `B's repair by ${route} toward the newer version answered ${refused.status}: ${refused.text}`);
		assert.deepEqual(await stored(CONNECTOR), before, `B's ${route} changed nothing`);
	}
	assert.equal((await post("A", "update", true, { connector_id: CONNECTOR, digest: CURRENT_DIGEST })).status, 200, "control: A updates");
});

// Another lifecycle step for the same connector (a run, an uninstall) can hold its lock while a Reinstall waits. The
// Reinstall picked its release before the wait; what it installs is decided by the catalog after it.
test("a person's Reinstall that waits while the release is withdrawn or replaced installs nothing", async () => {
	const NEWER_DIGEST = `sha256:${"f".repeat(64)}`;
	const changes = [
		{ change: null, code: /connector_add_not_offered/, name: "withdrawn" },
		{ change: { digest: NEWER_DIGEST, version: "3.0.0" }, code: /connector_update_release_changed/, name: "replaced" },
	] as const;
	for (const { change, code, name } of changes) {
		await store.deactivate(CONNECTOR);
		assert.equal(await stored(CONNECTOR), null, "control: the connector is missing");
		let release = () => {};
		const released = new Promise<void>((resolve) => { release = resolve; });
		let holding = () => {};
		const held = new Promise<void>((resolve) => { holding = resolve; });
		const holder = withConnectorLifecycleLock(dataDir, CONNECTOR, async () => { holding(); await released; });
		await held;
		let picked = () => {};
		const pickedRelease = new Promise<void>((resolve) => { picked = resolve; });
		afterNextCatalogRead = () => { currentRelease = change; picked(); };
		const reinstall = post("B", "update", true, { connector_id: CONNECTOR });
		await pickedRelease;
		release();
		await holder;
		const answer = await reinstall;
		currentRelease = { digest: CURRENT_DIGEST, version: "2.0.0" };
		assert.equal(answer.status, 409, `B's Reinstall after the release was ${name} answered ${answer.status}: ${answer.text}`);
		assert.match(answer.text, code);
		assert.equal(await stored(CONNECTOR), null, `the Reinstall installed nothing after the release was ${name}`);
	}
	const control = await post("B", "update", true, { connector_id: CONNECTOR });
	assert.equal(control.status, 200, `control: with the catalog back, B's Reinstall works (${control.status}: ${control.text})`);
	assert.equal(await activeDigest(), CURRENT_DIGEST);
});

test("a malformed digest is refused before the service", async () => {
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
		for (const route of PERSON_ROUTES) {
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

test("the console's update, Reinstall and Add answer each person by what the act does", async () => {
	const harness = await startConsoleHarness(world);
	type Result = { ok: boolean; message?: string; reason?: string; notAllowed?: true };
	const { installConnectorAction, updateConnectorAction } = await import(new URL("sources/add/connector-install-actions.ts", CONSOLE).href) as {
		installConnectorAction: (connectorId: string, digest: string) => Promise<Result>;
		updateConnectorAction: (connectorId: string, expectDigest: string) => Promise<Result>;
	};
	const { installConnectorForSourceAction } = await import(new URL("sources/[connector]/install-connector-action.ts", CONSOLE).href) as {
		installConnectorForSourceAction: (connectorKey: string, routeId: string) => Promise<Result>;
	};
	const ASK = "Ask the person who runs this server to update it.";
	await harness.asRequest("A", () => harness.ownerToken.getOwnerToken());
	const pinOld = async () => {
		assert.equal((await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST })).status, 201, "control: A pins the older version");
	};

	await pinOld();
	const update = await harness.asRequest("B", () => updateConnectorAction(CONNECTOR, CURRENT_DIGEST));
	assert.deepEqual(update, { message: ASK, ok: false, reason: "not_allowed" }, "B's update offer answers with who can update");
	const reinstallOver = await harness.asRequest("B", () => installConnectorForSourceAction(CONNECTOR, "cin_fixture"));
	assert.deepEqual(reinstallOver, { message: ASK, notAllowed: true, ok: false }, "B's Reinstall over another version too");
	const addOver = await harness.asRequest("B", () => installConnectorAction(CONNECTOR, CURRENT_DIGEST));
	assert.deepEqual(addOver, { message: ASK, notAllowed: true, ok: false }, "B's Add from a page out of date too");
	assert.equal(await activeDigest(), OLD_DIGEST, "nothing changed");

	await store.deactivate(CONNECTOR);
	const reinstallMissing = await harness.asRequest("B", () => installConnectorForSourceAction(CONNECTOR, "cin_fixture"));
	assert.deepEqual(reinstallMissing, { ok: true }, "B's Reinstall of the missing connector works");
	assert.equal(await activeDigest(), CURRENT_DIGEST);

	await pinOld();
	const adminUpdate = await harness.asRequest("A", () => updateConnectorAction(CONNECTOR, CURRENT_DIGEST));
	assert.equal(adminUpdate.ok, true, `A's update from the console: ${JSON.stringify(adminUpdate)}`);
	assert.equal(await activeDigest(), CURRENT_DIGEST, "an admin's update from the console changes the version");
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
