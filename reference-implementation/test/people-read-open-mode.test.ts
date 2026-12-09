// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner auth off, over HTTP. `GET /_ref/connections` is the first route on the
 * read authority. With owner auth off nobody signs in, so the install's only
 * active person reads; with two people nobody can be chosen and the read is
 * refused; and where the deployment posture forbids an open owner surface the
 * route is refused before the read authority is asked. SQLite, and PostgreSQL
 * when the runner supplies a dedicated server.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { peopleTest, registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { computeHostedMcpDecisionDigest, type HostedMcpConsentChallengeModel } from "../server/routes/as-consent-ui-helpers.ts";
import { countGrantPackagesForOwner, registerConnector } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { LOCAL_REQUESTS_ONLY } from "../server/owner-auth.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
} from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createConsentChallengeStore } from "../server/stores/consent-challenge-store.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import {
	closeTestServer,
	type TestServer,
} from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { gmailManifest, signInAs } from "./helpers/people/world.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const postgresUrl = dedicatedPostgresTestUrl(
	configuredPostgresTestUrl,
);
const FIRST = "owner_local";
const SECOND = "owner_second";
let dataDir: string;

before(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "pdpp-people-open-"));
	process.env.PDPP_DATA_DIR = dataDir;
	if (postgresUrl)
		await initPostgresStorage({
			backend: "postgres",
			databaseUrl: postgresUrl,
		});
});

after(async () => {
	if (postgresUrl) await closePostgresStorage();
	else closeDb();
	delete process.env.PDPP_DATA_DIR;
	await rm(dataDir, { force: true, recursive: true });
});

async function open(ownerSubjectId = FIRST): Promise<TestServer> {
	return startServer({
		asPort: 0,
		autoEnrollEligibleSchedules: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		dbPath: ":memory:",
		ownerAuthPassword: "",
		ownerAuthSubjectId: ownerSubjectId,
		quiet: true,
		rsPort: 0,
		startClientEventDeliveryWorker: false,
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
}

async function connectionFor(subject: string, id: string): Promise<void> {
	await registerConnector(gmailManifest());
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: "gmail",
		connectorInstanceId: id,
		createdAt: now,
		displayName: id,
		ownerSubjectId: subject,
		sourceBinding: { kind: "test_account", label: `${id}@example.invalid` },
		sourceBindingKey: `${id}@example.invalid`,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
}

async function list(server: TestServer) {
	const response = await fetch(
		`http://localhost:${server.asPort}/_ref/connections`,
		{
			headers: { Accept: "application/json" },
			redirect: "manual",
		},
	);
	return { status: response.status, text: await response.text() };
}

async function enrollCode(server: TestServer) {
	const response = await fetch(`http://localhost:${server.asPort}/_ref/device-exporters/enrollment-codes`, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		body: JSON.stringify({ connector_id: "codex", local_binding_name: "test" }),
		redirect: "manual",
	});
	return { status: response.status, text: await response.text() };
}

test("owner auth off: one person reads; two people make connection routes refuse", async () => {
	const server = await open();
	try {
		await connectionFor(FIRST, "cin_open_first");
		const alone = await list(server);
		assert.equal(alone.status, 200);
		assert.ok(
			alone.text.includes("cin_open_first"),
			"the only person reads their own",
		);
		assert.equal((await enrollCode(server)).status, 201);
		const mintLive = () => fetch(`http://localhost:${server.asPort}/_ref/owner-live/sessions`, { method: "POST" });
		assert.equal((await mintLive()).status, 201, "one person can mint a live session");
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, FIRST]);
		try {
			assert.equal((await mintLive()).status, 401, "no active person cannot mint a live session");
		} finally {
			await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [FIRST]);
		}

		await createPeopleStore().createPerson({
			isAdmin: false,
			name: "Second",
			signInName: "second",
			subjectId: SECOND,
			verifier: await createOwnerPasswordVerifier(
				"people-open-second-password",
			),
		});
		await connectionFor(SECOND, "cin_open_second");
		assert.equal((await mintLive()).status, 401, "two people cannot mint a live session without sign-in");
		const both = await list(server);
		const enrollment = await enrollCode(server);
		assert.equal(enrollment.status, 401);
		assert.match(enrollment.text, /authentication_error/);
		assert.equal(
			both.status,
			401,
			"two people and no sign-in: nobody can be chosen",
		);
		assert.ok(!both.text.includes("cin_open_first"));
		assert.ok(!both.text.includes("cin_open_second"));
		const base = `http://localhost:${server.asPort}`;
		const routes: [string, string][] = [
			["GET", "/_ref/connector-instances"],
			["GET", "/_ref/connector-instances/cin_open_first"],
			["GET", "/_ref/connectors?limit=50"],
			["GET", "/_ref/connectors/gmail"],
			["GET", "/_ref/connectors/gmail/schedule"],
			["GET", "/_ref/connections/cin_open_first"],
			["PATCH", "/_ref/connections/cin_open_first"],
			["POST", "/_ref/connectors/gmail/run"],
			["POST", "/_ref/connections/cin_open_first/run"],
			["PUT", "/_ref/connections/cin_open_first/schedule"],
			["POST", "/_ref/connections/cin_open_first/schedule/pause"],
			["POST", "/_ref/connections/cin_open_first/revoke"],
			["POST", "/_ref/connections/cin_open_first/reset-state"],
			["DELETE", "/_ref/connections/cin_open_first"],
			["POST", "/_ref/connections/cin_open_first/reactivate"],
		];
		for (const [method, path] of routes) {
			const response = await fetch(`${base}${path}`, {
				...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
				headers: { Accept: "application/json", "Content-Type": "application/json" },
				method,
				redirect: "manual",
			});
			const text = await response.text();
			assert.equal(response.status, 401, `${method} ${path}`);
			assert.ok(
				!text.includes("cin_open_first") || path.includes("cin_open_first"),
				`${method} ${path} names a connection`,
			);
			assert.ok(!text.includes("cin_open_second"), `${method} ${path}`);
		}
		const kept = await createRequestConnectorInstanceStore().get("cin_open_first");
		assert.equal(kept?.status, "active", "the first person's connection is untouched");
	} finally {
		await closeTestServer(server);
	}
});

test("owner sign-in on: enrollment without a session is refused", async () => {
	const server = await startServer({
		asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true,
		ownerAuthPassword: "people-open-test-password",
		autoEnrollEligibleSchedules: false, startClientEventDeliveryWorker: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
	try {
		assert.equal((await enrollCode(server)).status, 401);
	} finally {
		await closeTestServer(server);
	}
});

test("owner auth off: the only person can use the admin-only install routes; two people cannot", async () => {
	// PostgreSQL keeps one database for the whole file: retire a second person left active
	// by an earlier test, or sign-in would be on from the start.
	if (postgresUrl) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	const server = await open();
	try {
		const base = `http://localhost:${server.rsPort}/v1/owner/connector-install`;
		const listing = () => fetch(`${base}/local-sources`, { headers: { Accept: "application/json" }, redirect: "manual" });
		const uninstall = () => fetch(`${base}/uninstall`, { body: JSON.stringify({ connector_key: "not-installed" }), headers: { Accept: "application/json", "Content-Type": "application/json" }, method: "POST", redirect: "manual" });
		// An empty body: a guard that lets the caller through gets the handler's 400, and nothing is fetched or installed.
		const write = (route: "install" | "update") => fetch(`${base}/${route}`, { body: "{}", headers: { Accept: "application/json", "Content-Type": "application/json" }, method: "POST", redirect: "manual" });
		assert.equal((await listing()).status, 200, "the only person reads the admin-only listing without signing in");
		assert.ok((await createPeopleStore().findBySubject(FIRST))?.isAdmin, "control: the only person is an admin");
		const alone = await uninstall();
		assert.notEqual(alone.status, 401, "the only person is let through to an admin-only write without signing in");
		assert.notEqual(alone.status, 403, "the only person is let through to an admin-only write without signing in");
		for (const route of ["install", "update"] as const) {
			assert.equal((await write(route)).status, 400, `the only person, an admin, is let through to ${route} without signing in`);
		}
		if (!(await createPeopleStore().findBySubject(SECOND))) {
			await createPeopleStore().createPerson({ isAdmin: false, name: "Second", signInName: "second", subjectId: SECOND, verifier: await createOwnerPasswordVerifier("people-open-second-password") });
		} else {
			await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [SECOND]);
		}
		assert.equal((await listing()).status, 401, "two people and no sign-in: nobody can be chosen for the listing");
		assert.equal((await uninstall()).status, 401, "two people and no sign-in: nobody can be chosen for the write");
		for (const route of ["install", "update"] as const) {
			assert.equal((await write(route)).status, 401, `two people and no sign-in: nobody can be chosen for ${route}`);
		}
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	}
});

test("a posture that forbids an open owner surface refuses before the read authority is asked", async () => {
	const before = process.env.PDPP_OWNER_AUTH_REQUIRED;
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	try {
		const server = await open();
		try {
			await connectionFor(FIRST, "cin_open_first");
			const refused = await list(server);
			assert.ok(
				refused.status === 401 || refused.status === 302,
				`the open posture is not allowed here, got ${refused.status}`,
			);
			assert.ok(!refused.text.includes("cin_open_first"));
		} finally {
			await closeTestServer(server);
		}
	} finally {
		if (before === undefined) delete process.env.PDPP_OWNER_AUTH_REQUIRED;
		else process.env.PDPP_OWNER_AUTH_REQUIRED = before;
	}
});

// Hosted approvals must resolve open-mode identity by the same rule as reads.
async function hostedPicker(server: TestServer) {
	const base = `http://localhost:${server.asPort}`;
	const registered = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
		application_type: "web", client_name: "Open mode test", grant_types: ["authorization_code"], redirect_uris: ["https://client.example.test/cb"], response_types: ["code"], token_endpoint_auth_method: "none",
	}) });
	assert.equal(registered.status, 201, "control: client registration succeeds");
	const { client_id } = await registered.json() as { client_id: string };
	const query = new URLSearchParams({ client_id, redirect_uri: "https://client.example.test/cb", response_type: "code", code_challenge_method: "S256", code_challenge: "a".repeat(43) });
	const authorize = await fetch(`${base}/oauth/authorize?${query}`, { redirect: "manual" });
	const location = authorize.headers.get("location");
	const hostedHtml = location ? null : await authorize.text();
	// With no Console origin, the same challenge is carried by the hosted form.
	const challenge = location
		? new URL(location, base).searchParams.get("challenge")
		: hostedHtml?.match(/<input type="hidden" name="consent_challenge" value="([^"]+)"/)?.[1];
	if (!challenge) return { status: authorize.status, text: hostedHtml ?? "" };
	const response = await fetch(`${base}/oauth/authorize/consent-challenges/${challenge}`, { headers: { Accept: "application/json" }, redirect: "manual" });
	return { status: response.status, text: await response.text(), hostedHtml, challenge, clientId: client_id };
}

async function acceptHostedPicker(server: TestServer, picker: Awaited<ReturnType<typeof hostedPicker>>, expectedConnectionId?: string) {
	if (!("challenge" in picker) || !picker.challenge || picker.status !== 200) return null;
	const model = JSON.parse(picker.text) as HostedMcpConsentChallengeModel;
	if (expectedConnectionId) {
		assert.deepEqual(model.sources.map((source) => source.connectionId), [expectedConnectionId]);
	}
	if (!model.sources.length) return null;
	const decision_digest = computeHostedMcpDecisionDigest({ accessMode: "continuous", clientId: picker.clientId, grantExpiry: model.grantExpiry.defaultId, sources: model.sources.map((source) => ({ sourceKey: source.id, streamNames: source.streams.map((stream) => stream.name).sort() })) });
	const response = await fetch(`http://localhost:${server.asPort}/oauth/authorize/consent-challenges/${picker.challenge}/accept`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ access_mode: "continuous", confirm_reviewed_decision: true, grant_expiry: model.grantExpiry.defaultId, review_digest: model.reviewDigest, decision_digest, source_id: model.sources.map((source) => source.id), stream: model.sources.flatMap((source) => source.streams.map((stream) => stream.id)) }) });
	return response.status;
}

// SQLite starts each server on a fresh in-memory database; PostgreSQL keeps one
// database for the whole file. A second person left active (with a password)
// by an earlier test would turn owner auth on at the next start, so retire
// them before a test that needs an install with sign-in off.
async function startWithSignInOff(): Promise<TestServer> {
	if (postgresUrl) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	return open();
}

peopleTest("hosted-open-mode-uses-the-only-active-person", async () => {
	const server = await startWithSignInOff();
	const customExists = await createPeopleStore().findBySubject("owner_custom");
	if (!customExists) {
		await createPeopleStore().createPerson({ isAdmin: false, name: "Custom", signInName: "custom", subjectId: "owner_custom", verifier: await createOwnerPasswordVerifier("people-custom-owner-password") });
	}
	const first = await sqlAll<{ removed_at: string | number | null }>("SELECT removed_at FROM people WHERE subject_id = ?", [FIRST]);
	const second = await sqlAll<{ removed_at: string | number | null }>("SELECT removed_at FROM people WHERE subject_id = ?", [SECOND]);
	if (first.length > 0) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, FIRST]);
	if (second.length > 0) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, SECOND]);
	try {
		await connectionFor("owner_custom", "cin_open_custom");
		await connectionFor("owner_local", "cin_open_wrong_owner");
		const own = await list(server);
		assert.equal(own.status, 200, "control: custom sole owner can read their connections");
		assert.ok(own.text.includes("cin_open_custom"), "control: custom owner's connection exists");
		const picker = await hostedPicker(server);
		assert.equal(picker.status, 200, "control: open-mode picker is reachable");
		if (picker.hostedHtml !== null && picker.hostedHtml !== undefined) {
			assert.ok(picker.hostedHtml.includes("cin_open_custom") && !picker.hostedHtml.includes("cin_open_wrong_owner"));
		}
		const ownPackages = await countGrantPackagesForOwner(scopeFor("owner_custom"));
		const defaultPackages = await countGrantPackagesForOwner(scopeFor(FIRST));
		assert.equal(await acceptHostedPicker(server, picker, "cin_open_custom"), 200, "the sole person's approval must succeed");
		assert.equal(await countGrantPackagesForOwner(scopeFor("owner_custom")), ownPackages + 1);
		assert.equal(await countGrantPackagesForOwner(scopeFor(FIRST)), defaultPackages);
	} finally {
		await closeTestServer(server);
		if (first.length > 0) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [first[0]!.removed_at ?? null, FIRST]);
		if (second.length > 0) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [second[0]!.removed_at ?? null, SECOND]);
		if (!customExists) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, "owner_custom"]);
	}
});

peopleTest("hosted-open-mode-refuses-ambiguous-people", async () => {
	const first = FIRST;
	const server = await startWithSignInOff();
	const second = await sqlAll<{ removed_at: string | number | null }>("SELECT removed_at FROM people WHERE subject_id = ?", [SECOND]);
	if (!(await createPeopleStore().findBySubject(SECOND))) {
		await createPeopleStore().createPerson({ isAdmin: false, name: "Second", signInName: "second", subjectId: SECOND, verifier: await createOwnerPasswordVerifier("people-open-second-password") });
	}
	// Start with one active person so the control below is unambiguous, then make it two.
	await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, SECOND]);
	try {
		await connectionFor(first, "cin_hosted_first");
		await connectionFor(SECOND, "cin_hosted_second");
		// Control: with one active person the same picker path answers, so a refusal below is about ambiguity, not a broken route.
		const control = await hostedPicker(server);
		assert.equal(control.status, 200, "control: the hosted picker answers for the install's only person");
		assert.ok(control.text.includes("cin_hosted_first"), "control: the only person's connection is offered");
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [null, SECOND]);
		assert.equal((await list(server)).status, 401, "control: ordinary reads refuse ambiguous open mode");
		const picker = await hostedPicker(server);
		const accepted = await acceptHostedPicker(server, picker);
		// The picker itself must refuse; the decision handler's own refusal is pinned separately below.
		assert.ok([401, 403, 404].includes(picker.status) && accepted !== 200, `hosted picker admitted ambiguous open mode (picker ${picker.status}, approval ${accepted})`);
		assert.ok(!picker.text.includes("cin_hosted_first") && !picker.text.includes("cin_hosted_second"), "hosted picker admitted ambiguous open mode: it exposed a person's connection");
	} finally {
		await closeTestServer(server);
		if (second.length > 0) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [second[0]!.removed_at ?? null, SECOND]);
	}
});
// The decision handler (the accept POST) must refuse on its own, without the
// picker: a challenge parked for another person is not found by the request's
// identity, so nothing is decided or issued for it.
async function parkChallenge(ownerSubjectId: string, id: string): Promise<void> {
	await createConsentChallengeStore().create(scopeFor(ownerSubjectId), {
		authorizeParams: { client_id: "direct-decision-client", redirect_uri: "https://client.example.test/cb", response_type: "code" },
		client: { application_type: "web", client_id: "direct-decision-client", client_name: "Direct decision test", grant_types: ["authorization_code"], redirect_uris: ["https://client.example.test/cb"], response_types: ["code"], token_endpoint_auth_method: "none" },
		createdAt: Date.now(),
		expiresAt: Date.now() + 10 * 60_000,
		id,
		renderModelInputs: {},
	});
}

test("the decision handler refuses another person's challenge without the picker", async () => {
	const second = await sqlAll<{ removed_at: string | number | null }>(
		"SELECT removed_at FROM people WHERE subject_id = ?",
		[SECOND],
	);
	const secondRemovedAt = second[0]?.removed_at;
	if (second.length > 0) {
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, SECOND]);
	}
	const server = await open();
	try {
		await connectionFor(FIRST, "cin_direct_first");
		await parkChallenge(FIRST, "cc_direct_own");
		await parkChallenge(SECOND, "cc_direct_other");
		const decide = (challenge: string) => fetch(`http://localhost:${server.asPort}/oauth/authorize/consent-challenges/${challenge}/accept`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({}), redirect: "manual" });
		const own = await decide("cc_direct_own");
		const ownText = await own.text();
		assert.notEqual(own.status, 404, `control: the request's own challenge reaches the decision, got ${own.status} ${ownText}`);
		const other = await decide("cc_direct_other");
		const otherText = await other.text();
		assert.equal(other.status, 404, `the decision handler admitted another person's challenge (${other.status}: ${otherText})`);
		assert.ok(!otherText.includes("redirect_url") && !otherText.includes("code="), "a refused decision issued no redirect, code or token");
		assert.ok(await createConsentChallengeStore().readPending(scopeFor(SECOND), "cc_direct_other"), "the refused challenge is still pending for its own person, not consumed");
	} finally {
		await closeTestServer(server);
		if (second.length > 0) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [secondRemovedAt ?? null, SECOND]);
	}
});

// With sign-in off, "Your name" belongs to the person the account view already shows: the install's only active
// person. With none, or with two or more, nobody can be chosen, so the name is refused and nothing changes.
peopleTest("with-sign-in-off-only-the-one-active-person-sets-their-name", async () => {
	const server = await startWithSignInOff();
	const base = `http://localhost:${server.asPort}`;
	const stored = async (subjectId: string) => (await sqlAll<{ name: string; name_source: string }>(
		"SELECT name, name_source FROM people WHERE subject_id = ?", [subjectId],
	))[0];
	const rename = async (body: Record<string, unknown>) => {
		const response = await fetch(`${base}/owner/me/name`, {
			body: JSON.stringify(body),
			headers: { Accept: "application/json", "Content-Type": "application/json" },
			method: "POST",
			redirect: "manual",
		});
		const text = await response.text();
		return { status: response.status, code: text ? (JSON.parse(text) as { error?: { code?: string } }).error?.code : undefined };
	};
	const account = async () => {
		const response = await fetch(`${base}/owner/sessions?view=account`, { headers: { Accept: "application/json" }, redirect: "manual" });
		return { status: response.status, body: await response.json() as { name?: unknown; object?: unknown } };
	};
	// The first look at who exists adopts the install owner as the only person.
	assert.equal((await account()).status, 200, "control: the account view knows the only person");
	const firstBefore = (await sqlAll<{ name: string; name_source: string; removed_at: string | number | null }>(
		"SELECT name, name_source, removed_at FROM people WHERE subject_id = ?", [FIRST],
	))[0];
	assert.ok(firstBefore);
	try {
		// One active person: the account view names them, they set their name, and the account view shows it.
		assert.equal((await rename({ name: "  Sam Rivera  ", subjectId: SECOND })).status, 204);
		assert.deepEqual({ ...(await stored(FIRST)) }, { name: "Sam Rivera", name_source: "typed" });
		const shown = await account();
		assert.equal(shown.status, 200);
		assert.equal(shown.body.object, "owner_account");
		assert.equal(shown.body.name, "Sam Rivera", "the account view, which the menu and the page read, shows the new name");
		assert.equal((await rename({ name: "   " })).code, "invalid_name", "the name rule still applies");
		assert.equal((await stored(FIRST))?.name, "Sam Rivera");

		// No active person: nobody is chosen, the name is refused and nothing changes.
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, FIRST]);
		assert.deepEqual(await rename({ name: "Nobody" }), { status: 403, code: "person_unavailable" });
		assert.equal((await stored(FIRST))?.name, "Sam Rivera");
		await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [FIRST]);

		// The route chose FIRST while FIRST was the only active person; a second person becomes active before the
		// write. The write itself requires that FIRST is still the only active person, so it changes nothing.
		const chosen = personScopeFromCheckedSubject(FIRST, "read_authority");
		const raced = async () => {
			if (!(await createPeopleStore().findBySubject(SECOND))) {
				await createPeopleStore().createPerson({ isAdmin: false, name: "Second", signInName: "second", subjectId: SECOND, verifier: await createOwnerPasswordVerifier("people-open-second-password") });
			} else {
				await sqlAll("UPDATE people SET removed_at = NULL, paused_at = NULL WHERE subject_id = ? RETURNING subject_id", [SECOND]);
			}
		};
		assert.equal(await createPeopleStore().setOwnName(chosen, "Sam Rivera", { onlyWhileSoleActivePerson: true }), true, "control: alone, the bound write goes through");
		await raced();
		assert.equal(await createPeopleStore().setOwnName(chosen, "Raced", { onlyWhileSoleActivePerson: true }), false, "a second active person stops the write");
		assert.equal((await stored(FIRST))?.name, "Sam Rivera");
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, SECOND]);

		// Two active people: still nobody can be chosen, so neither name changes and the account view names no one.
		if (!(await createPeopleStore().findBySubject(SECOND))) {
			await createPeopleStore().createPerson({ isAdmin: false, name: "Second", signInName: "second", subjectId: SECOND, verifier: await createOwnerPasswordVerifier("people-open-second-password") });
		} else {
			await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [SECOND]);
		}
		const secondBefore = await stored(SECOND);
		assert.deepEqual(await rename({ name: "Taken over" }), { status: 403, code: "person_unavailable" });
		assert.deepEqual(await rename({ name: "Taken over", subjectId: SECOND, personId: SECOND }), { status: 403, code: "person_unavailable" });
		assert.equal((await stored(FIRST))?.name, "Sam Rivera");
		assert.deepEqual(await stored(SECOND), secondBefore);
		assert.equal((await account()).status, 404, "the account view names no one either");
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET removed_at = ?, name = ?, name_source = ? WHERE subject_id = ? RETURNING subject_id", [firstBefore.removed_at, firstBefore.name, firstBefore.name_source, FIRST]);
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, SECOND]);
	}
});

test("with sign-in off, the sign-in page shows how to turn sign-in on, and People does not say Just you when others exist", async () => {
	const server = await startWithSignInOff();
	const base = `http://localhost:${server.asPort}`;
	const html = async (path: string) => {
		const response = await fetch(`${base}${path}`, { headers: { Accept: "text/html" }, redirect: "manual" });
		assert.equal(response.status, 200, path);
		return response.text();
	};
	try {
		// The console's Settings and How people sign in link to this anchor; the instruction there is not folded.
		const login = await html("/owner/login");
		const anchor = login.match(/<p id="turn-on-sign-in">([\s\S]*?)<\/p>/);
		assert.ok(anchor, "the page has the instruction at the anchor the console links to");
		assert.match(anchor[1] ?? "", /PDPP_OWNER_PASSWORD=&lt;password&gt;/);
		assert.ok(login.indexOf('id="turn-on-sign-in"') < login.indexOf("<details"), "the instruction is outside Details");

		// FIRST is the only active person, and an administrator, so the open People page answers.
		await sqlAll("UPDATE people SET is_admin = 1 WHERE subject_id = ? RETURNING subject_id", [FIRST]);
		if (!(await createPeopleStore().findBySubject(SECOND))) {
			await createPeopleStore().createPerson({ isAdmin: false, name: "Second", signInName: "second", subjectId: SECOND, verifier: await createOwnerPasswordVerifier("people-open-second-password") });
		}
		for (const state of ["paused_at", "removed_at"] as const) {
			await sqlAll("UPDATE people SET paused_at = ?, removed_at = ? WHERE subject_id = ? RETURNING subject_id",
				state === "paused_at" ? [1, null, SECOND] : [null, 1, SECOND]);
			const people = await html("/owner/people");
			assert.match(people, /<h1[^>]*>People<\/h1>/, "control: the open People page answers for the administrator");
			assert.doesNotMatch(people, /Just you so far/, `a ${state === "paused_at" ? "paused" : "removed"} person still exists`);
			assert.doesNotMatch(people, /Second/, "the other person stays hidden");
		}
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET paused_at = NULL, removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, SECOND]);
	}
});

/** A request a proxy or tunnel forwards from another device, as the server receives it on loopback. */
const FROM_ANOTHER_DEVICE = { "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Host": "abc-123.lhr.life" } as const;

test("owner auth off: the People roster and setup reads answer only this device, and a request from another device gets nothing", async () => {
	// PostgreSQL keeps one database for the whole file: retire a second person left active by an earlier test.
	await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	const server = await open();
	try {
		const read = async (path: string, headers: Record<string, string> = {}) => {
			const response = await fetch(`http://localhost:${server.asPort}${path}`, {
				headers: { Accept: "application/json", ...headers },
				redirect: "manual",
			});
			return { status: response.status, text: await response.text() };
		};
		const [owner] = await sqlAll<{ person_id: string; subject_id: string }>(
			"UPDATE people SET name = ?, name_source = 'typed', sign_in_name = ? WHERE subject_id = ? RETURNING person_id, subject_id",
			["Open Roster Owner", "open-roster-owner", FIRST],
		);
		assert.ok(owner, "the open server's owner exists");
		for (const path of ["/owner/people", "/owner/people/first-invite"]) {
			const remote = await read(path, FROM_ANOTHER_DEVICE);
			assert.equal(remote.status, 403, `${path} from another device: ${remote.text.slice(0, 200)}`);
			assert.deepEqual(
				(JSON.parse(remote.text) as { error?: { code?: string; message?: string } }).error,
				{ code: LOCAL_REQUESTS_ONLY.code, message: LOCAL_REQUESTS_ONLY.message, type: "permission_error" },
				`${path} from another device gets the shared refusal`,
			);
			assert.ok(!remote.text.includes("open-roster-owner"), `${path} from another device names the owner's sign-in`);
			assert.ok(!remote.text.includes("Open Roster Owner"), `${path} from another device names the owner`);
		}
		const roster = await read("/owner/people");
		assert.equal(roster.status, 200, roster.text.slice(0, 200));
		const people = (JSON.parse(roster.text) as { people: { name: string; role: string; signInName: string | null }[] }).people;
		assert.deepEqual(
			people.map(({ name, role, signInName }) => ({ name, role, signInName })),
			[{ name: "Open Roster Owner", role: "admin", signInName: "open-roster-owner" }],
			"this device reads the owner's own row",
		);
		const setup = await read("/owner/people/first-invite");
		assert.equal(setup.status, 200, setup.text.slice(0, 200));
		assert.equal((JSON.parse(setup.text) as { signInName: string | null }).signInName, "open-roster-owner");
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET sign_in_name = NULL WHERE subject_id = ? RETURNING subject_id", [FIRST]);
	}
});

test("owner sign-in on: an administrator's session reads the People roster and setup from another device", async () => {
	await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	const password = "people-open-roster-password";
	const server = await startServer({
		asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true,
		ownerAuthPassword: password,
		ownerAuthSubjectId: FIRST,
		autoEnrollEligibleSchedules: false, startClientEventDeliveryWorker: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
	try {
		const asUrl = `http://localhost:${server.asPort}`;
		// Earlier tests leave other people with sign-in names, so sign in by name.
		await sqlAll("UPDATE people SET sign_in_name = ? WHERE subject_id = ? RETURNING subject_id", ["open-roster-owner", FIRST]);
		const cookie = await signInAs(asUrl, "open-roster-owner", password);
		for (const path of ["/owner/people", "/owner/people/first-invite"]) {
			const response = await fetch(`${asUrl}${path}`, {
				headers: { Accept: "application/json", Cookie: cookie, ...FROM_ANOTHER_DEVICE },
				redirect: "manual",
			});
			const text = await response.text();
			assert.equal(response.status, 200, `${path}: ${text.slice(0, 200)}`);
		}
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET sign_in_name = NULL WHERE subject_id = ? RETURNING subject_id", [FIRST]);
	}
});

test("owner auth off: a request from another device cannot set the open person's name, and gets the shared refusal", async () => {
	await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	const server = await startWithSignInOff();
	const base = `http://localhost:${server.asPort}`;
	const [before] = await sqlAll<{ name: string; name_source: string }>("SELECT name, name_source FROM people WHERE subject_id = ?", [FIRST]);
	assert.ok(before, "the open server's only person exists");
	const rename = (headers: Record<string, string>) => fetch(`${base}/owner/me/name`, {
		body: JSON.stringify({ name: "Renamed From Afar" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
		method: "POST",
		redirect: "manual",
	});
	try {
		const remote = await rename(FROM_ANOTHER_DEVICE);
		const text = await remote.text();
		assert.equal(remote.status, 403, text.slice(0, 200));
		assert.equal((JSON.parse(text) as { error?: { code?: string } }).error?.code, LOCAL_REQUESTS_ONLY.code, "the shared refusal, not a People one");
		const [after] = await sqlAll<{ name: string }>("SELECT name FROM people WHERE subject_id = ?", [FIRST]);
		assert.equal(after?.name, before.name, "the name is unchanged");
		// Control: the same request from this device sets the name.
		assert.equal((await rename({})).status, 204);
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET name = ?, name_source = ? WHERE subject_id = ? RETURNING subject_id", [before.name, before.name_source, FIRST]);
	}
});

registerCompletenessCheck("people-read-open-mode.test.ts");
