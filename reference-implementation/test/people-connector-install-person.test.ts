// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may change which connectors on an install with two people.
 *
 * Any signed-in person may install a connector from the signed catalog at its
 * current version: the catalog is one signed, pinned list, so the trust comes
 * from the publisher and the signature check, and adding an option touches
 * nobody's data. Updating (it replaces the package for every person), update
 * batches, the automatic-update setting, uninstall (it breaks other people's
 * connections) and local sources (they run unreviewed code from a folder on
 * the server) are for an admin. A caller with no session is refused everywhere.
 *
 * The service is a recorder: this file tests who is let through to it. What the
 * real service accepts (only verified catalog artifacts) is tested in
 * connector-install.test.ts.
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
import { UPDATE_RULE } from "../server/connector-install/update-classifier.ts";
import type { LocalConnectorSourceRecord } from "../server/connector-install/local-source.ts";
import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { listConnectorDefinitionFacts, listConnectorDefinitionRemovals, removeConnectorDefinition } from "../server/connector-definition-store.ts";
import { getDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { postgresQuery } from "../server/postgres-storage.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import { resolveReadAuthority } from "../server/read-authority.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { changePersonAccess, createPeopleStore, setPersonAdmin } from "../server/stores/people-store.ts";
import { createPostgresProviderAppConfigStore, createSqliteProviderAppConfigStore } from "../server/stores/provider-app-config-store.ts";
import { withFixtureSourceDeclaration, withReauthoredFixtureDeclaration } from "./helpers/fixture-source-declaration.ts";
import { type PeopleWorld, type PersonId, startPeopleWorld } from "./helpers/people/world.ts";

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
	// Exercise the upgrade state while no optional startup reconcile can repair an origin.
	const previousReconcile = process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS;
	process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS = "0";
	try {
		world = await startPeopleWorld({ connectorInstallService: recorder });
	} finally {
		if (previousReconcile === undefined) delete process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS;
		else process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS = previousReconcile;
	}
});
after(async () => {
	await world.close();
	rmSync(dataDir, { force: true, recursive: true });
});

const BODIES: Record<string, Record<string, unknown>> = {
	install: { connector_id: CONNECTOR, digest: CURRENT_DIGEST },
	update: { connector_id: CONNECTOR },
	uninstall: { connector_key: CONNECTOR },
	"local-sources/add": { source_path: "/srv/fixture" },
	"local-sources/reload": { source_id: "source-fixture" },
	"local-sources/remove": { source_id: "source-fixture" },
	"local-sources/select": { connector_key: CONNECTOR, source_id: "source-fixture" },
};

/** The console's call: the person's own session and CSRF pair, as the console forwards them. */
async function sessionHeaders(person: PersonId, csrf = true): Promise<Record<string, string>> {
	const cookie = world.people[person].sessionCookie;
	const page = await fetch(`${world.asUrl}/owner/login`, { headers: { Cookie: cookie } });
	const csrfCookie = page.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="))?.split(";")[0];
	assert.ok(csrfCookie, "control: the sign-in page supplies a CSRF pair");
	return {
		Cookie: `${cookie}; ${csrfCookie}`,
		...(csrf ? { "x-pdpp-csrf": csrfCookie.slice("pdpp_owner_csrf=".length) } : {}),
	};
}

async function post(person: PersonId | null, route: string, csrf = true, body: Record<string, unknown> = BODIES[route] ?? {}) {
	const headers: Record<string, string> = { "content-type": "application/json", ...(person ? await sessionHeaders(person, csrf) : {}) };
	const response = await fetch(`${world.rsUrl}/v1/owner/connector-install/${route}`, {
		body: JSON.stringify(body), headers, method: "POST",
	});
	return { status: response.status, text: await response.text() };
}

const PERSON_ROUTES = ["install"];
const ADMIN_ROUTES = ["update", "uninstall", "local-sources/add", "local-sources/reload", "local-sources/remove", "local-sources/select"];

test("a non-admin person can install a connector from the catalog", async () => {
	assert.ok(!world.people.B.admin, "control: B is not an admin");
	for (const route of PERSON_ROUTES) {
		calls.length = 0;
		const response = await post("B", route);
		assert.ok(response.status === 200 || response.status === 201, `B ${route} answered ${response.status}: ${response.text}`);
		assert.deepEqual(calls, [route], `B ${route} reached the service`);
	}
});

test("a non-admin person cannot roll the shared connector back to an older catalog version; an admin can", async () => {
	const active = async () => (await real.status()).find((record) => record.connectorId === CONNECTOR)?.digest;
	assert.equal((await post("B", "install")).status, 201, "control: B installs the current version");
	assert.equal(await active(), CURRENT_DIGEST);
	calls.length = 0;
	installOptions.length = 0;
	const refused = await post("B", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST });
	assert.equal(refused.status, 403, `B's rollback answered ${refused.status}: ${refused.text}`);
	assert.match(refused.text, /connector_version_not_current/);
	assert.equal(await active(), CURRENT_DIGEST, "the active version stayed on the current one");
	assert.deepEqual(installOptions, [{ currentVersionOnly: true, keepActiveVersion: true }], "the route told the service this caller is not an admin");

	installOptions.length = 0;
	const allowed = await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST });
	assert.equal(allowed.status, 201, `A's rollback answered ${allowed.status}: ${allowed.text}`);
	assert.equal(await active(), OLD_DIGEST, "an admin may choose the older version");
	assert.deepEqual(installOptions, [undefined], "an admin's install carries no restriction");
});

test("a member's Add never replaces the package everyone uses; first and same-version installs stay open", async () => {
	const active = async () => (await real.status()).find((record) => record.connectorId === CONNECTOR)?.digest;
	// A member's first install is open: the first test above ran it with nothing installed.
	assert.equal((await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST })).status, 201, "control: an admin may choose another version");
	assert.equal(await active(), OLD_DIGEST);
	// The member asks for the current version while the shared package is an older one: that is an update.
	const refused = await post("B", "install");
	assert.equal(refused.status, 403, `B's replacing install answered ${refused.status}: ${refused.text}`);
	assert.match(refused.text, /connector_replace_needs_admin/);
	assert.equal(await active(), OLD_DIGEST, "the shared package stayed on the older version");
	assert.equal((await post("A", "install")).status, 201);
	assert.equal(await active(), CURRENT_DIGEST);
	const blocked = { at: "2026-12-01T00:00:00.000Z", reason: "admin_hold" };
	await real.autoUpdateState?.mutate(CONNECTOR, (state) => ({ ...state, blocked }));
	assert.equal((await post("B", "install")).status, 201, "a member's same-version install is idempotent and open");
	assert.equal(await active(), CURRENT_DIGEST);
	assert.deepEqual((await real.autoUpdateState?.connector(CONNECTOR))?.blocked, blocked, "and it leaves the admin's hold on automatic updates alone");
});

// The add route takes the same restriction as install: a member's Add over an installed older version would replace
// the package everyone uses, which is an admin's.
test("a member's Add through install-for-add never replaces the installed version either", async () => {
	const active = async () => (await real.status()).find((record) => record.connectorId === CONNECTOR)?.digest;
	assert.equal((await post("A", "install", true, { connector_id: CONNECTOR, digest: OLD_DIGEST })).status, 201, "control: an admin puts in the older version");
	assert.equal(await active(), OLD_DIGEST);
	installOptions.length = 0;
	const refused = await post("B", "install-for-add", true, { connector_id: CONNECTOR, digest: CURRENT_DIGEST });
	assert.equal(refused.status, 403, `B's add over the older version answered ${refused.status}: ${refused.text}`);
	assert.match(refused.text, /connector_replace_needs_admin/);
	assert.equal(await active(), OLD_DIGEST, "the installed version stayed");
	assert.deepEqual(installOptions, [{ currentVersionOnly: true, keepActiveVersion: true }], "the add route told the service this caller is not an admin");
	assert.equal((await post("A", "install")).status, 201, "control: an admin puts the current version back");
	assert.equal(await active(), CURRENT_DIGEST);
});

test("an admin's update carries no version restriction, and a member's never reaches the service", async () => {
	updateOptions.length = 0;
	assert.equal((await post("B", "update")).status, 403);
	assert.equal((await post("A", "update")).status, 200);
	assert.deepEqual(updateOptions, [{ reviewFirst: true }], "an update that names no release is classified on the staged files");
	updateOptions.length = 0;
	assert.equal((await post("A", "update", true, { connector_id: CONNECTOR, digest: CURRENT_DIGEST })).status, 200);
	assert.deepEqual(updateOptions, [{ expectDigest: CURRENT_DIGEST }], "one that names a release is the admin's own review of it");
});

/** The batch routes go through the real route authorization; a member is refused before any batch is read or started. */
test("a non-admin person cannot start, read or learn of an update batch", async () => {
	assert.ok(!world.people.B.admin, "control: B is not an admin");
	const url = `${world.rsUrl}/v1/owner/connector-install/update-batch`;
	calls.length = 0;
	const started = await fetch(url, {
		body: JSON.stringify({ connectors: [{ connector_id: CONNECTOR }] }),
		headers: { "content-type": "application/json", ...(await sessionHeaders("B")) },
		method: "POST",
	});
	assert.equal(started.status, 403, `B's batch start answered ${started.status}`);
	const read = await fetch(url, { headers: await sessionHeaders("B") });
	assert.equal(read.status, 403, `B's batch read answered ${read.status}`);
	for (const response of [started, read]) {
		assert.doesNotMatch(await response.text(), /connector_update_batch_busy|Another update batch/, "a member is never told a batch exists");
	}
	assert.deepEqual(calls, [], "no batch call reached the service");
	const unsigned = await fetch(url);
	assert.ok([401, 403].includes(unsigned.status), `no session answered ${unsigned.status}`);
});

test("a non-admin person cannot change the automatic-update setting; an admin's session can reach it", async () => {
	const url = `${world.rsUrl}/v1/owner/connector-install/auto-update/settings`;
	const change = async (person: PersonId) => (await fetch(url, {
		body: JSON.stringify({ enabled: false }),
		headers: { "content-type": "application/json", ...(await sessionHeaders(person)) },
		method: "POST",
	})).status;
	assert.equal(await change("B"), 403);
	assert.notEqual(await change("A"), 403, "control: the admin passes the gate (the recorder has no update state, so it answers 501)");
});

/** Whose sync stopped is a fact about one person; the shared update answer says it only to that person. */
test("a stopped sync is reported only to the person whose sync it was, an admin included, and never names a person", async () => {
	const AT = "2026-12-05T09:00:00.000Z";
	const B_SUBJECT = "owner_b"; // person B in the people world (world.ts SUBJECTS)
	const read = async (person: PersonId) => {
		const response = await fetch(`${world.rsUrl}/v1/owner/connector-install/auto-update`, {
			headers: { Authorization: `Bearer ${world.people[person].ownerToken}` },
		});
		const text = await response.text();
		assert.equal(response.status, 200, `${person} read answered ${response.status}: ${text}`);
		const row = (JSON.parse(text) as { data: { connectors: Record<string, { may_be_cause: { affects_you: boolean } | null; skipped: { affects_you: boolean } | null }> } }).data.connectors[CONNECTOR];
		return { row, text };
	};
	// Only this test gives the recorder the real update state; the others run against a recorder with none.
	const withState = recorder as { autoUpdateState?: ConnectorInstallService["autoUpdateState"] };
	withState.autoUpdateState = real.autoUpdateState;
	try {
		assert.ok(!world.people.B.admin && world.people.A.admin, "control: A is the admin, B a member");
		await real.autoUpdateState?.mutate(CONNECTOR, (state) => ({
			...state,
			maybeCause: { at: AT, digest: CURRENT_DIGEST, ownerSubjectIds: [B_SUBJECT] },
			skipped: [{ at: AT, cause: "stopped_sync", digest: OLD_DIGEST, ownerSubjectIds: [B_SUBJECT], version: "1.0.0" }],
		}));
		const member = await read("B");
		assert.equal(member.row?.skipped?.affects_you, true, "B's own sync stopped");
		assert.equal(member.row?.may_be_cause?.affects_you, true);
		const admin = await read("A");
		assert.equal(admin.row?.skipped?.affects_you, false, "an admin is not told another person's sync stopped");
		assert.equal(admin.row?.may_be_cause?.affects_you, false);
		for (const answer of [member, admin]) assert.doesNotMatch(answer.text, /owner_b|owner_local|owner_subject/, "no person is named");
		// Through the real boundary: the console reads the server's own answer, so a field the server drops fails here.
		const consoleLib = ["..", "..", "apps", "console", "src", "app", "(console)", "lib"].join("/");
		const contract: {
			autoUpdateFor: (view: unknown, key: string) => { mayBeCause: { affectsYou: boolean } | null; skipped: { affectsYou: boolean } | null } | null;
			parseConnectorAutoUpdate: (body: unknown) => unknown;
		} = await import(`${consoleLib}/connector-auto-update-contract.ts`);
		const seen = (answer: { text: string }) => contract.autoUpdateFor(contract.parseConnectorAutoUpdate(JSON.parse(answer.text)), CONNECTOR);
		assert.equal(seen(member)?.skipped?.affectsYou, true, "the console reads B's own stopped sync as B's");
		assert.equal(seen(member)?.mayBeCause?.affectsYou, true);
		assert.equal(seen(admin)?.skipped?.affectsYou, false, "the console reads another person's stopped sync as not the admin's");
		assert.equal(seen(admin)?.mayBeCause?.affectsYou, false);
		// A record from before owners were kept says it to nobody.
		await real.autoUpdateState?.mutate(CONNECTOR, (state) => ({
			...state,
			maybeCause: { at: AT, digest: CURRENT_DIGEST },
			skipped: [{ at: AT, cause: "stopped_sync", digest: OLD_DIGEST, version: "1.0.0" }],
		}));
		assert.equal((await read("B")).row?.skipped?.affects_you, false);
		assert.equal((await read("B")).row?.may_be_cause?.affects_you, false);
	} finally {
		await real.autoUpdateState?.mutate(CONNECTOR, (state) => ({ ...state, maybeCause: undefined, skipped: undefined }));
		delete withState.autoUpdateState;
	}
});

/** The pages decide "waits for the person" from the stored state through the server's answer; this is that whole path. */
test("a hold and a skipped release the server stored are read by the console's shared rules the way the pages read them", async () => {
	const AT = "2026-12-05T09:00:00.000Z";
	const withState = recorder as { autoUpdateState?: ConnectorInstallService["autoUpdateState"] };
	withState.autoUpdateState = real.autoUpdateState;
	const before = await real.autoUpdateState?.connector(CONNECTOR);
	try {
		await real.autoUpdateState?.mutate(CONNECTOR, (state) => ({
			...state,
			blocked: undefined,
			held: { at: AT, digest: CURRENT_DIGEST, fromDigest: OLD_DIGEST, kinds: [], reason: "sign_in", rule: UPDATE_RULE, version: "2.0.0" },
			skipped: [{ at: AT, cause: "stopped_sync", digest: OLD_DIGEST, version: "1.0.0" }],
		}));
		const response = await fetch(`${world.rsUrl}/v1/owner/connector-install/auto-update`, {
			headers: { Authorization: `Bearer ${world.people.A.ownerToken}` },
		});
		assert.equal(response.status, 200);
		const body = await response.json();
		const consoleLib = ["..", "..", "apps", "console", "src", "app", "(console)", "lib"].join("/");
		const contract: {
			autoUpdateFor: (view: unknown, key: string) => unknown;
			isSkippedRelease: (auto: unknown, digest: string) => boolean;
			parseConnectorAutoUpdate: (body: unknown) => { enabled: boolean } | null;
			updateWaitsForPerson: (view: unknown, auto: unknown, digest: string) => { held: unknown; waits: boolean };
		} = await import(`${consoleLib}/connector-auto-update-contract.ts`);
		const view = contract.parseConnectorAutoUpdate(body);
		assert.equal(view?.enabled, true, "the switch is on by default");
		const auto = contract.autoUpdateFor(view, CONNECTOR);
		assert.ok(contract.updateWaitsForPerson(view, auto, CURRENT_DIGEST).held, "the held release waits for the person");
		assert.equal(contract.updateWaitsForPerson(view, auto, CURRENT_DIGEST).waits, true);
		const newer = `sha256:${"9".repeat(64)}`;
		assert.equal(contract.updateWaitsForPerson(view, auto, newer).held, null, "a newer release is not held by the older hold");
		assert.equal(contract.updateWaitsForPerson(view, auto, newer).waits, false, "and with the switch on it installs on its own");
		assert.equal(contract.isSkippedRelease(auto, OLD_DIGEST), true);
		assert.equal(contract.isSkippedRelease(auto, newer), false);
	} finally {
		await real.autoUpdateState?.mutate(CONNECTOR, (state) => ({ ...state, blocked: before?.blocked, held: before?.held, skipped: before?.skipped }));
		delete withState.autoUpdateState;
	}
});

test("an update that names the release the admin saw passes it to the service; a member is refused; a malformed digest is refused", async () => {
	updateOptions.length = 0;
	const named = { connector_id: CONNECTOR, digest: CURRENT_DIGEST };
	assert.equal((await post("B", "update", true, named)).status, 403, "updating is for an admin: a member's named release is refused too");
	assert.equal((await post("A", "update", true, named)).status, 200);
	assert.deepEqual(updateOptions, [{ expectDigest: CURRENT_DIGEST }]);
	updateOptions.length = 0;
	const malformed = await post("A", "update", true, { connector_id: CONNECTOR, digest: "latest" });
	assert.equal(malformed.status, 400);
	assert.deepEqual(updateOptions, [], "a malformed digest never reaches the service");
});

test("a non-admin person cannot uninstall a connector or touch local sources", async () => {
	for (const route of ADMIN_ROUTES) {
		calls.length = 0;
		const response = await post("B", route);
		assert.equal(response.status, 403, `B ${route} answered ${response.status}: ${response.text}`);
		assert.deepEqual(calls, [], `B ${route} reached the service`);
	}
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

test("a person's session without its CSRF header is refused, even for install", async () => {
	for (const route of PERSON_ROUTES) {
		calls.length = 0;
		const response = await post("B", route, false);
		assert.equal(response.status, 403, `B ${route} without CSRF answered ${response.status}: ${response.text}`);
		assert.deepEqual(calls, [], `B ${route} without CSRF reached the service`);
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
	const bySession = await listLocalSources(await sessionHeaders("B"));
	assert.equal(bySession.status, 403, `B's session answered ${bySession.status}: ${bySession.text}`);
	const unsigned = await listLocalSources({});
	assert.ok([401, 403].includes(unsigned.status), `unsigned answered ${unsigned.status}`);
	const adminToken = await listLocalSources({ Authorization: `Bearer ${admin.ownerToken}` });
	assert.ok([401, 403].includes(adminToken.status), `an admin's owner token alone answered ${adminToken.status}`);
	assert.deepEqual(calls, [], "none of those reached the service");
	const adminSession = await listLocalSources(await sessionHeaders("A"));
	assert.equal(adminSession.status, 200, `A's session answered ${adminSession.status}: ${adminSession.text}`);
	assert.deepEqual(calls, ["local-list"]);
});

// These tests run on both selected backends with the real routes and ordinary
// signed-in test people. No provider traffic or real connector package is needed.
const REMOVE_DEFINITION = "definitions/remove";
const ORIGIN = "/v1/owner/connector-templates";
type DefinitionTemplate = { connector_id: string; definition_origin?: string; definition_removal?: string; definition_revision?: string; display_name?: string };

/** `group` null: the definition declares no group, so its settings are kept under its own key. */
function definitionManifest(id: string, group: string | null = id) {
  return withFixtureSourceDeclaration({
    connector_id: id,
    connector_key: id,
    display_name: id,
    manifest_uri: `https://sources.example/${id}`,
    protocol_version: "0.1.0",
    capabilities: { auth: { kind: "oauth", ...(group === null ? {} : { provider_identity_group: group }), deployment_config: ["fixture_client"] } },
    runtime_requirements: { bindings: { network: { required: true } } },
    setup: { modality: "provider_authorization" },
    streams: [{
      name: "items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    }],
    version: "1.0.0",
  });
}

async function added(id: string, group?: string | null) {
  const manifest = definitionManifest(id, group);
  await registerConnector(manifest, { skipDerivedRepair: true });
  return manifest;
}

async function definitionTemplate(person: PersonId, id: string): Promise<DefinitionTemplate | undefined> {
  const result = await fetch(world.rsUrl + ORIGIN, { headers: { Authorization: `Bearer ${world.people[person].ownerToken}` } });
  assert.equal(result.status, 200);
  const { data } = await result.json() as { data: DefinitionTemplate[] };
  return data.find((item) => item.connector_id === id);
}

async function removalForm(id: string) {
  const revision = (await definitionTemplate("A", id))?.definition_revision;
  assert.match(revision ?? "", /^sha256:[0-9a-f]{64}$/u);
  return { connector_id: id, definition_revision: revision };
}

async function population() {
  const sql = `SELECT (SELECT COUNT(*) FROM records) AS records,
    (SELECT COUNT(*) FROM connector_instances) AS connections,
    (SELECT COUNT(*) FROM connector_instance_credentials) AS sign_ins`;
  return world.backend === "postgres" ? (await postgresQuery(sql)).rows[0] : getDb().prepare(sql).get();
}

function providerSettings() {
  const opts = { env: { PDPP_CREDENTIAL_ENCRYPTION_KEY: "5a".repeat(32) } };
  return world.backend === "postgres" ? createPostgresProviderAppConfigStore(opts) : createSqliteProviderAppConfigStore(opts);
}

async function settingsFor(group: string) {
  await providerSettings().setMany({ identityGroup: group, updatedAt: "2026-12-01T00:00:00.000Z", values: [{ logicalKey: "fixture_client", value: "fixture-value" }] });
}

test("an invited person cannot remove a data source definition or see its admin controls", async () => {
  const id = "fixture-added-member";
  await added(id);
  const admin = await definitionTemplate("A", id);
  const member = await definitionTemplate("B", id);
  assert.equal(admin?.definition_origin, "added_on_server");
  assert.equal(member?.definition_origin, "added_on_server");
  assert.equal(admin?.definition_removal, "available");
  assert.equal(Object.hasOwn(member ?? {}, "definition_removal"), false);
  assert.equal(Object.hasOwn(member ?? {}, "definition_revision"), false);
  const form = await removalForm(id);
  assert.equal((await post("B", REMOVE_DEFINITION, true, form)).status, 403);
  assert.equal((await post("A", REMOVE_DEFINITION, false, form)).status, 403);
  assert.equal((await post("A", REMOVE_DEFINITION, true, { connector_id: id })).status, 400);
  assert.ok(await definitionTemplate("A", id), "the refusals did not remove the definition");
});

test("an admin can remove an unused data source definition without changing saved data or sign-ins", async () => {
  const id = "fixture-added-unused";
  const shared = "fixture-added-shared-app";
  await added(id);
  await settingsFor(id);
  await added("fixture-shared-a", shared);
  await settingsFor(shared);
  await added("fixture-shared-b", shared);
  const before = await population();
  const answer = await post("A", REMOVE_DEFINITION, true, await removalForm(id));
  assert.equal(answer.status, 200, answer.text);
  assert.equal(await definitionTemplate("A", id), undefined);
  assert.deepEqual(await population(), before);
  assert.deepEqual(await providerSettings().listConfiguredKeys(id), [], "the removed definition's own settings are gone");
  const alone = "fixture-added-no-group";
  await added(alone, null);
  await settingsFor(alone);
  assert.equal((await post("A", REMOVE_DEFINITION, true, await removalForm(alone))).status, 200);
  assert.deepEqual(await providerSettings().listConfiguredKeys(alone), [], "settings kept under its own key are gone too");
  assert.equal((await post("A", REMOVE_DEFINITION, true, await removalForm("fixture-shared-a"))).status, 200);
  assert.deepEqual(await providerSettings().listConfiguredKeys(shared), ["fixture_client"], "a shared setting stays available");
  const activity = (person: PersonId) => fetch(world.rsUrl + "/v1/owner/connector-install/definitions/activity", {
    headers: { Authorization: `Bearer ${world.people[person].ownerToken}` },
  });
  assert.equal((await activity("B")).status, 403);
  const activityResponse = await activity("A");
  assert.equal(activityResponse.status, 200);
  type Removal = { id: string; actor_name: string; display_name: string; occurred_at: string };
  const { data, truncated } = await activityResponse.json() as { data: Removal[]; truncated: boolean };
  assert.equal(truncated, false);
  const item = data.find((event) => event.display_name === id);
  assert.ok(item?.actor_name && item.occurred_at, "the removal is recorded in Activity");
  const showsRemoval = async (dates: Record<string, string>) => {
    const url = new URL("/v1/owner/connector-install/definitions/activity", world.rsUrl);
    url.search = new URLSearchParams(dates).toString();
    const headers = new Headers();
    headers.set("Authorization", `Bearer ${world.people.A.ownerToken}`);
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    const { data: events } = await response.json() as { data: Removal[] };
    return events.some((event) => event.id === item.id);
  };
  assert.equal(await showsRemoval({ from: item.occurred_at }), true, "the start date includes this removal");
  assert.equal(await showsRemoval({ before: item.occurred_at }), false, "the end date excludes this removal");
  const nextInstant = new Date(Date.parse(item.occurred_at) + 1).toISOString();
  assert.equal(await showsRemoval({ from: item.occurred_at, before: nextInstant }), true, "both date bounds apply together");
});


// The live role check must not inherit the result of the earlier request check.
for (const state of ["demoted", "paused"] as const) {
  test(`a checked admin who is ${state} before removal leaves the definition, settings and Activity unchanged`, async (t) => {
    t.diagnostic(`Definition removal recheck exercised on ${world.backend}`);
    const id = `fixture-checked-admin-${state}`;
    await added(id);
    await settingsFor(id);
    const [definition, settings, activity] = await Promise.all([
      listConnectorDefinitionFacts(true).then((items) => items.get(id)),
      providerSettings().readSaved(id),
      listConnectorDefinitionRemovals({ from: null, before: null }),
    ]);
    assert.ok(definition?.removal, "the unused definition was removable before the actor changed");
    assert.equal(settings.values.get("fixture_client"), "fixture-value");

    const people = createPeopleStore();
    const actor = await people.createPerson({
      isAdmin: true, name: "Fixture admin", signInName: null, subjectId: `subject:${id}`, verifier: null,
    });
    const checked = await resolveReadAuthority(
      { people, readSession: async () => ({ sub: actor.subjectId }) },
      { purpose: "server_page", req: { headers: {} }, source: "request" },
    );
    assert.ok(checked.ok && checked.authority.access === "server_pages_only" && checked.authority.reader.kind === "admin_session");
    const scope = personScopeFromCheckedSubject(checked.authority.reader.subjectId, "read_authority");
    const changed = state === "demoted"
      ? await setPersonAdmin(world.people.A.subject, actor.personId, false)
      : await changePersonAccess({ action: "pause", actorSubject: world.people.A.subject, targetPersonId: actor.personId });
    assert.equal(changed.kind, "changed");
    assert.deepEqual(await removeConnectorDefinition(id, definition.removal.revision, scope), { kind: "not_admin" });
    assert.deepEqual((await listConnectorDefinitionFacts(true)).get(id), definition);
    assert.deepEqual(await providerSettings().readSaved(id), settings);
    assert.deepEqual(await listConnectorDefinitionRemovals({ from: null, before: null }), activity);
  });
}

test("a data source definition in use is not removed", async () => {
  const id = "fixture-added-in-use";
  await added(id);
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: id, connectorInstanceId: "cin-added-definition-used", createdAt: now, displayName: "Test source",
    ownerSubjectId: world.people.B.subject, sourceBinding: { kind: "fixture" }, sourceBindingKey: "added-definition-account",
    sourceKind: "account", status: "active", updatedAt: now,
  });
  assert.equal((await definitionTemplate("A", id))?.definition_removal, "in_use");
  const answer = await post("A", REMOVE_DEFINITION, true, await removalForm(id));
  assert.equal(answer.status, 409, answer.text);
  assert.match(answer.text, /A data source uses this. Remove that data source first\./u);
  assert.ok(await definitionTemplate("A", id));
});

test("an exact installed definition is included and cannot be removed", async () => {
  const id = "fixture-installed-definition";
  const manifest = await added(id);
  assert.equal((await definitionTemplate("A", id))?.definition_origin, "added_on_server");
  const form = await removalForm(id);
  await installedConnectorManifestRegistration.registerManifest(manifest, undefined, { skipIfAlreadyRegistered: true });
  const shipped = await definitionTemplate("A", id);
  assert.equal(shipped?.definition_origin, "shipped");
  assert.equal(Object.hasOwn(shipped ?? {}, "definition_removal"), false);
  assert.equal(Object.hasOwn(shipped ?? {}, "definition_revision"), false);
  const answer = await post("A", REMOVE_DEFINITION, true, form);
  assert.equal(answer.status, 409, answer.text);
  assert.match(answer.text, /connector_definition_included/u);
});

test("an upgraded definition with unknown origin is not offered for removal with reconciliation off", async () => {
  const id = "fixture-older-definition";
  const data = JSON.stringify(definitionManifest(id));
  if (world.backend === "postgres") {
    await postgresQuery("INSERT INTO connectors(connector_id, manifest) VALUES($1, $2::jsonb)", [id, data]);
  } else {
    getDb().prepare("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?)").run(id, data);
  }
  const row = await definitionTemplate("A", id);
  assert.equal(row?.definition_origin, "unknown");
  assert.equal(Object.hasOwn(row ?? {}, "definition_removal"), false);
  assert.equal(Object.hasOwn(row ?? {}, "definition_revision"), false);
});

async function forgetDefinitionOrigin(id: string) {
  if (world.backend === "postgres") {
    await postgresQuery("DELETE FROM connector_definition_origins WHERE connector_id=$1", [id]);
  } else {
    getDb().prepare("DELETE FROM connector_definition_origins WHERE connector_id=?").run(id);
  }
}

test("an unknown definition refuses a previously offered removal with reconciliation off", async () => {
  const id = "fixture-unknown-removal";
  await added(id);
  await settingsFor(id);
  const form = await removalForm(id);
  const original = await getConnectorManifest(id);
  assert.ok(original);
  await forgetDefinitionOrigin(id);
  const before = await population();

  const refused = await post("A", REMOVE_DEFINITION, true, form);
  assert.equal(refused.status, 409, refused.text);
  assert.match(refused.text, /connector_definition_changed/u);
  assert.equal((await definitionTemplate("A", id))?.definition_origin, "unknown");
  assert.deepEqual(await getConnectorManifest(id), original);
  assert.deepEqual(await providerSettings().listConfiguredKeys(id), ["fixture_client"]);
  assert.deepEqual(await population(), before);
});

test("a stale removal cannot delete a changed definition or its settings", async () => {
  const id = "fixture-added-changed";
  const manifest = await added(id);
  const old = await removalForm(id);
  await registerConnector(withReauthoredFixtureDeclaration({ ...manifest, display_name: "Replacement definition", version: "1.0.1" }), { skipDerivedRepair: true });
  await settingsFor(id);
  const replacement = await removalForm(id);
  assert.notEqual(replacement.definition_revision, old.definition_revision);
  const refused = await post("A", REMOVE_DEFINITION, true, old);
  assert.equal(refused.status, 409, refused.text);
  assert.match(refused.text, /connector_definition_changed/u);
  assert.equal((await definitionTemplate("A", id))?.display_name, "Replacement definition");
  assert.deepEqual(await providerSettings().listConfiguredKeys(id), ["fixture_client"]);
});

test("an identical recreated definition rejects the previous incarnation's removal", async () => {
  const id = "fixture-added-recreated";
  const setSameClock = async () => {
    const at = "2026-12-01T00:00:00.000Z";
    if (world.backend === "postgres") {
      await postgresQuery("UPDATE connectors SET created_at=$1 WHERE connector_id=$2", [at, id]);
    } else {
      getDb().prepare("UPDATE connectors SET created_at=? WHERE connector_id=?").run(at, id);
    }
  };
  await added(id);
  await setSameClock();
  const old = await removalForm(id);
  assert.equal((await post("A", REMOVE_DEFINITION, true, old)).status, 200);
  await added(id);
  await setSameClock();
  const replacement = await removalForm(id);
  assert.notEqual(replacement.definition_revision, old.definition_revision);
  const refused = await post("A", REMOVE_DEFINITION, true, old);
  assert.equal(refused.status, 409, refused.text);
  assert.match(refused.text, /connector_definition_changed/u);
  assert.ok(await definitionTemplate("A", id));
});

test("an unchanged bundled definition from before the provenance upgrade becomes protected", async () => {
  const id = "fixture-trusted-same-content";
  await added(id);
  const manifest = await getConnectorManifest(id);
  assert.ok(manifest);
  const form = await removalForm(id);
  await forgetDefinitionOrigin(id);
  assert.equal((await definitionTemplate("A", id))?.definition_origin, "unknown");
  const before = await population();
  const manifestsDir = mkdtempSync(join(dataDir, "shipped-definitions-"));
  try {
    writeFileSync(join(manifestsDir, `${id}.json`), JSON.stringify(manifest));
    const result = await reconcilePolyfillManifests({ manifestsDir, referenceFixturesDir: join(manifestsDir, "none") });
    assert.equal(result.unchanged, 1);
    assert.equal(result.updated, 0);
    assert.deepEqual(await population(), before);
    assert.equal((await definitionTemplate("A", id))?.definition_origin, "shipped");
    const refused = await post("A", REMOVE_DEFINITION, true, form);
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.text, /connector_definition_included/u);
  } finally {
    rmSync(manifestsDir, { force: true, recursive: true });
  }
});

test("removal history discloses overflow and orders tied timestamps by exact id", async () => {
  const at = "2026-11-23T00:00:00.000Z";
  const ids = Array.from({ length: 101 }, (_, i) => `fixture-overflow-${String(i).padStart(3, "0")}`);
  if (world.backend === "postgres") {
    await postgresQuery("INSERT INTO connector_definition_removals(id,display_name,occurred_at) SELECT id,id,$2 FROM unnest($1::text[]) AS entries(id)", [ids, at]);
  } else {
    const db = getDb();
    const insert = db.prepare("INSERT INTO connector_definition_removals(id,display_name,occurred_at) VALUES(?,?,?)");
    db.transaction(() => {
      for (const id of ids) insert.run(id, id, at);
    })();
  }
  const url = new URL("/v1/owner/connector-install/definitions/activity", world.rsUrl);
  url.search = new URLSearchParams({ from: at, before: "2026-11-23T00:00:00.001Z" }).toString();
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${world.people.A.ownerToken}`);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  const page = await response.json() as { data: { id: string }[]; truncated: boolean };
  assert.equal(page.truncated, true);
  assert.deepEqual(page.data.map(({ id }) => id), ids.slice(1).reverse());
});
