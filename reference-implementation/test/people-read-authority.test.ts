// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one read function (server/read-authority.ts), checked with two people on
 * one install. Each credential kind a request can carry must answer with that
 * person's own data and nobody else's; an admin's session answers "server
 * pages only"; and every way of having no person behind the request refuses
 * instead of choosing someone. Runs on SQLite, and on PostgreSQL when
 * PDPP_TEST_POSTGRES_URL names a dedicated server (the world follows it).
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { introspect } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { listOwnerVisibleConnectorInstances } from "../server/ref-control.ts";
import { createOwnerSessionController } from "../server/owner-session.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	type ReadAuthorityDeps,
	type ReadAuthorityRequest,
	installAdminRefusalMessage,
	openInstanceSession,
	ownDataOwner,
	readAuthorityCacheKey,
	resolveReadAuthority,
} from "../server/read-authority.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
const sessions = createOwnerSessionController({
	enabled: true,
	sessionStore: getOwnerSessionStore(),
});
const deps: ReadAuthorityDeps = {
	people: createPeopleStore(),
	readSession: (req) => sessions.readSessionFromCookieHeader(cookieOf(req)),
};

function cookieOf(req: ReadAuthorityRequest): string | undefined {
	const header = req.headers.cookie;
	return Array.isArray(header) ? header.join("; ") : header;
}

before(async () => {
	world = await startPeopleWorld();
});

after(async () => {
	await world.close();
});

const A = () => world.people.A;
const B = () => world.people.B;

async function tokenInfoOf(
	token: string,
): Promise<NonNullable<ReadAuthorityRequest["tokenInfo"]>> {
	const result = (await introspect(token)) as { active: boolean } & NonNullable<
		ReadAuthorityRequest["tokenInfo"]
	>;
	assert.equal(result.active, true, "control: the world's token is live");
	return result;
}

function asPerson(
	request: Partial<ReadAuthorityRequest>,
): ReadAuthorityRequest {
	return { headers: {}, ...request };
}

function answer(
	purpose: "person_data" | "server_page" | "server_page_by_bearer",
	req: ReadAuthorityRequest,
) {
	return resolveReadAuthority(deps, { purpose, req, source: "request" });
}

async function sql(text: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		await postgresQuery(
			text.replace(/\?/gu, () => `$${++index}`),
			params,
		);
		return;
	}
	getDb()
		.prepare(text)
		.run(...params);
}

function own(subject: string, kind: string) {
	return {
		authority: {
			access: "own_data",
			dataOwner: subject,
			reader: { kind, subjectId: subject },
		},
		ok: true,
	};
}

test("each person's session reads only that person's data", async () => {
	assert.deepEqual(
		await answer(
			"person_data",
			asPerson({ headers: { cookie: A().sessionCookie } }),
		),
		own(A().subject, "person_session"),
	);
	assert.deepEqual(
		await answer(
			"person_data",
			asPerson({ headers: { cookie: B().sessionCookie } }),
		),
		own(B().subject, "person_session"),
	);
	assert.notEqual(A().subject, B().subject, "control: two different people");
});

test("an approval a person gave an app, and a token a person made, read that person's data", async () => {
	for (const person of [A(), B()]) {
		assert.deepEqual(
			await answer(
				"person_data",
				asPerson({ tokenInfo: await tokenInfoOf(person.app.accessToken) }),
			),
			own(person.subject, "app_approval"),
		);
		assert.deepEqual(
			await answer(
				"person_data",
				asPerson({ tokenInfo: await tokenInfoOf(person.ownerToken) }),
			),
			own(person.subject, "person_token"),
		);
	}
});

test("a collector a person enrolled, and a background job on their connection, read that person's data", async () => {
	for (const person of [A(), B()]) {
		assert.deepEqual(
			await answer(
				"person_data",
				asPerson({ deviceExporter: { ownerSubjectId: person.subject } }),
			),
			own(person.subject, "collector"),
		);
		assert.deepEqual(
			await resolveReadAuthority(deps, {
				connectionOwnerSubjectId: person.subject,
				source: "background",
			}),
			own(person.subject, "background_job"),
		);
	}
});

test("the admin's session answers server pages only, never someone's data; a non-admin and a token cannot open server pages", async () => {
	assert.equal(
		(await createPeopleStore().findBySubject(A().subject))?.isAdmin,
		true,
		"control: A manages the server",
	);
	assert.equal(
		(await createPeopleStore().findBySubject(B().subject))?.isAdmin,
		false,
		"control: B does not",
	);
	assert.deepEqual(
		await answer(
			"server_page",
			asPerson({ headers: { cookie: A().sessionCookie } }),
		),
		{
			authority: {
				access: "server_pages_only",
				dataOwner: null,
				reader: { kind: "admin_session", subjectId: A().subject },
			},
			ok: true,
		},
	);
	const refusedCode = async (req: ReadAuthorityRequest) => {
		const result = await answer("server_page", req);
		assert.equal(result.ok, false);
		return result.ok ? null : `${result.refusal.code} ${result.refusal.status}`;
	};
	assert.equal(
		await refusedCode(asPerson({ headers: { cookie: B().sessionCookie } })),
		"not_admin 403",
	);
	assert.equal(
		await refusedCode(
			asPerson({ tokenInfo: await tokenInfoOf(A().ownerToken) }),
		),
		"server_pages_need_session 403",
	);
	assert.equal(
		await refusedCode(
			asPerson({ tokenInfo: await tokenInfoOf(A().app.accessToken) }),
		),
		"server_pages_need_session 403",
	);
});

test("an admin's owner bearer opens a server page by bearer; a member's bearer, an app token and a sign-in do not", async () => {
	assert.deepEqual(
		await answer("server_page_by_bearer", asPerson({ tokenInfo: await tokenInfoOf(A().ownerToken) })),
		{
			authority: {
				access: "server_pages_only",
				dataOwner: null,
				reader: { kind: "admin_owner_bearer", subjectId: A().subject },
			},
			ok: true,
		},
	);
	const refusedCode = async (req: ReadAuthorityRequest) => {
		const result = await answer("server_page_by_bearer", req);
		assert.equal(result.ok, false);
		return result.ok ? null : `${result.refusal.code} ${result.refusal.status}`;
	};
	assert.equal(await refusedCode(asPerson({ tokenInfo: await tokenInfoOf(B().ownerToken) })), "not_admin 403", "a member's owner bearer");
	assert.equal(await refusedCode(asPerson({ tokenInfo: await tokenInfoOf(A().app.accessToken) })), "server_pages_need_session 403", "an app approval, even the admin's");
	assert.equal(await refusedCode(asPerson({ headers: { cookie: A().sessionCookie } })), "server_pages_need_session 403", "a sign-in alone is not a bearer");
	assert.equal(
		await refusedCode(asPerson({ headers: { cookie: A().sessionCookie }, tokenInfo: await tokenInfoOf(A().ownerToken) })),
		"server_pages_need_session 403",
		"a sign-in and a bearer together are two credentials",
	);
});

test("no credential, two people's credentials, an expired or ended session, and an unknown person are refused, never answered with someone else", async () => {
	const refusal = async (req: ReadAuthorityRequest) => {
		const result = await answer("person_data", req);
		assert.equal(result.ok, false, "a refusal, not another person's data");
		return result.ok ? null : `${result.refusal.code} ${result.refusal.status}`;
	};
	assert.equal(await refusal(asPerson({})), "no_credential 401");
	assert.equal(
		await refusal(
			asPerson({ headers: { cookie: "pdpp_owner_session=not-a-session" } }),
		),
		"no_credential 401",
	);
	assert.equal(
		await refusal(
			asPerson({
				headers: { cookie: A().sessionCookie },
				tokenInfo: await tokenInfoOf(B().ownerToken),
			}),
		),
		"conflicting_credentials 401",
	);
	const expired = await sessions.issueSessionToken(
		{ subjectId: B().subject },
		-60,
	);
	assert.ok(expired, "control: a session record was written");
	assert.equal(
		await refusal(
			asPerson({
				headers: { cookie: `pdpp_owner_session=${expired.sessionId}` },
			}),
		),
		"no_credential 401",
	);
	const ended = await sessions.issueSessionToken(
		{ subjectId: B().subject },
		3600,
	);
	assert.ok(ended);
	const endedCookie = `pdpp_owner_session=${ended.sessionId}`;
	assert.equal(
		(
			await answer(
				"person_data",
				asPerson({ headers: { cookie: endedCookie } }),
			)
		).ok,
		true,
		"control: the session reads before it ends",
	);
	await sessions.revokeSessionFromCookieValue(ended.sessionId);
	assert.equal(
		await refusal(asPerson({ headers: { cookie: endedCookie } })),
		"no_credential 401",
	);
	assert.equal(
		await refusal(
			asPerson({
				tokenInfo: { pdpp_token_kind: "owner", subject_id: "owner_nobody" },
			}),
		),
		"unknown_person 401",
	);
	assert.equal(
		await refusal(
			asPerson({ tokenInfo: { pdpp_token_kind: "owner", subject_id: null } }),
		),
		"unsupported_credential 403",
	);
	// A job with no connection owner never falls back to the install's person.
	const job = await resolveReadAuthority(deps, {
		connectionOwnerSubjectId: undefined,
		source: "background",
	});
	assert.equal(job.ok, false);
});

test("a reader's cache key names the reader and the data owner", async () => {
	const keys = new Set<string>();
	for (const req of [
		asPerson({ headers: { cookie: A().sessionCookie } }),
		asPerson({ headers: { cookie: B().sessionCookie } }),
		asPerson({ tokenInfo: await tokenInfoOf(A().ownerToken) }),
		asPerson({ tokenInfo: await tokenInfoOf(A().app.accessToken) }),
		asPerson({ deviceExporter: { ownerSubjectId: A().subject } }),
	]) {
		const result = await answer("person_data", req);
		assert.ok(result.ok);
		keys.add(readAuthorityCacheKey(result.authority));
	}
	assert.equal(
		keys.size,
		5,
		"five different readers never share a cache entry",
	);
});

test("the connections list over HTTP holds exactly each person's own connections", async () => {
	const idsFor = async (person: "A" | "B") => {
		const response = await actAs(world, personActor(world, person)).as(
			"/_ref/connections",
		);
		assert.equal(response.status, 200);
		const data = (
			response.body as {
				data: { connector_instance_id?: string; id?: string }[];
			}
		).data;
		return {
			ids: data.map((item) => item.connector_instance_id ?? item.id).sort(),
			text: response.text,
		};
	};
	const a = await idsFor("A");
	const b = await idsFor("B");
	// The store's own rows for each person are the expected answer.
	const rows = async (subject: string) =>
		(await listOwnerVisibleConnectorInstances(subject))
			.map((row) => row.connectorInstanceId)
			.sort();
	assert.deepEqual(a.ids, await rows(A().subject));
	assert.deepEqual(b.ids, await rows(B().subject));
	assert.ok(
		a.ids.length > 0 && b.ids.length > 0,
		"each person has connections",
	);
	assert.ok(a.ids.includes(A().connectionId));
	assert.ok(b.ids.includes(B().connectionId));
	assert.deepEqual(
		a.ids.filter((id) => b.ids.includes(id)),
		[],
		"no connection appears in both lists",
	);
	assert.ok(
		!a.text.includes(B().connectionId),
		"A's list holds B's connection",
	);
	assert.ok(
		!b.text.includes(A().connectionId),
		"B's list holds A's connection",
	);
});

test("the connector-instances list over HTTP holds exactly each person's own connections", async () => {
	const idsFor = async (person: "A" | "B") => {
		const response = await actAs(world, personActor(world, person)).as(
			"/_ref/connector-instances",
		);
		assert.equal(response.status, 200);
		const data = (
			response.body as {
				data: { connector_instance_id?: string; id?: string }[];
			}
		).data;
		return {
			ids: data.map((item) => item.connector_instance_id ?? item.id).sort(),
			text: response.text,
		};
	};
	const a = await idsFor("A");
	const b = await idsFor("B");
	const rows = async (subject: string) =>
		(await listOwnerVisibleConnectorInstances(subject))
			.map((row) => row.connectorInstanceId)
			.sort();
	assert.deepEqual(a.ids, await rows(A().subject));
	assert.deepEqual(b.ids, await rows(B().subject));
	assert.ok(a.ids.includes(A().connectionId) && b.ids.includes(B().connectionId));
	assert.ok(!a.text.includes(B().connectionId), "A's list holds B's connection");
	assert.ok(!b.text.includes(A().connectionId), "B's list holds A's connection");
});

test("the connector list holds exactly each person's own connectors", async () => {
	for (const [who, other] of [
		["A", "B"],
		["B", "A"],
	] as const) {
		const response = await actAs(world, personActor(world, who)).as(
			"/_ref/connectors?limit=50",
		);
		assert.equal(response.status, 200);
		assert.ok(response.text.includes(world.people[who].connectionId));
		assert.ok(
			!response.text.includes(world.people[other].connectionId),
			`${who}'s list holds ${other}'s connection`,
		);
	}
});

// Last: it removes B, and the other tests need B.
test("a removed person's session, token and approval read nothing, and their list answers 401", async () => {
	// Two active people: with owner auth off nobody can be chosen.
	const seen: number[] = [];
	assert.equal(
		await openInstanceSession(createPeopleStore(), true, (n) => seen.push(n)),
		null,
	);
	assert.deepEqual(seen, [2]);
	const bToken = await tokenInfoOf(B().ownerToken);
	const bApp = await tokenInfoOf(B().app.accessToken);
	await sql("UPDATE people SET removed_at = ? WHERE subject_id = ?", [
		Math.floor(Date.now() / 1000),
		B().subject,
	]);
	for (const req of [
		asPerson({ headers: { cookie: B().sessionCookie } }),
		asPerson({ tokenInfo: bToken }),
		asPerson({ tokenInfo: bApp }),
		asPerson({ deviceExporter: { ownerSubjectId: B().subject } }),
	]) {
		const result = await answer("person_data", req);
		assert.equal(result.ok, false);
	}
	assert.deepEqual(
		await resolveReadAuthority(deps, {
			connectionOwnerSubjectId: B().subject,
			source: "background",
		}),
		{
			ok: false,
			refusal: {
				code: "person_removed",
				message: "This person was removed.",
				status: 401,
			},
		},
	);
	const list = await actAs(world, personActor(world, "B")).as(
		"/_ref/connections",
	);
	assert.ok(
		list.status === 401 || list.status === 403,
		`a removed person's list answers a refusal, got ${list.status}`,
	);
	assert.ok(!list.text.includes(A().connectionId));
	// A is unaffected.
	assert.equal(
		(
			await answer(
				"person_data",
				asPerson({ headers: { cookie: A().sessionCookie } }),
			)
		).ok,
		true,
	);
});

test("a forged authority is refused at run time, not just by the type", async () => {
	const forged = {
		access: "own_data",
		dataOwner: A().subject,
		reader: { kind: "person_session", subjectId: A().subject },
	} as never;
	assert.throws(() => readAuthorityCacheKey(forged), /not a read authority/u);
	assert.throws(
		() => ownDataOwner({ readAuthority: forged }),
		/not a read authority/u,
	);
	const real = await answer(
		"person_data",
		asPerson({ headers: { cookie: A().sessionCookie } }),
	);
	assert.ok(real.ok);
	assert.equal(ownDataOwner({ readAuthority: real.authority }), A().subject);
	assert.throws(
		() => ownDataOwner({ readAuthority: { ...real.authority } as never }),
		/not a read authority/u,
		"a copy is not the one this module made",
	);
});

test("a minted authority cannot be changed afterwards, so a genuine record cannot be turned into another person's", async () => {
	const real = await answer(
		"person_data",
		asPerson({ headers: { cookie: A().sessionCookie } }),
	);
	assert.ok(real.ok);
	const authority = real.authority as unknown as {
		dataOwner: string;
		reader: { subjectId: string };
	};
	assert.ok(Object.isFrozen(authority), "the authority is frozen");
	assert.ok(Object.isFrozen(authority.reader), "its reader is frozen");
	assert.throws(() => {
		authority.dataOwner = B().subject;
	}, TypeError);
	assert.throws(() => {
		authority.reader.subjectId = B().subject;
	}, TypeError);
	assert.equal(ownDataOwner({ readAuthority: real.authority }), A().subject);
	assert.equal(
		readAuthorityCacheKey(real.authority),
		`reader:person_session:${A().subject}:owner:${A().subject}`,
	);
});

test("a run blob upload token reads nothing: no read route takes it", async () => {
	const result = await answer(
		"person_data",
		asPerson({
			tokenInfo: {
				pdpp_token_kind: "run_blob_upload",
				subject_id: A().subject,
			},
		}),
	);
	assert.equal(result.ok, false);
	assert.equal(
		result.ok ? null : result.refusal.code,
		"unsupported_credential",
	);
});

test("with owner auth off, only an install with exactly one active person has a session, and only for this device", async () => {
	// B was removed by the test above, so A is the only active person.
	assert.deepEqual(
		await openInstanceSession(createPeopleStore(), true, () => assert.fail()),
		{ sub: A().subject },
	);
	const person = (subjectId: string, removedAt: number | null) =>
		({ removedAt, subjectId }) as never;
	const fake = (...people: unknown[]) => ({
		list: async () => people as never,
	});
	assert.deepEqual(
		await openInstanceSession(fake(person("only", null)), true, () => assert.fail()),
		{ sub: "only" },
	);
	assert.deepEqual(
		await openInstanceSession(
			fake(person("gone", 5), person("only", null)),
			true,
			() => assert.fail(),
		),
		{ sub: "only" },
		"a removed person does not count",
	);
	const none: number[] = [];
	assert.equal(await openInstanceSession(fake(), true, (n) => none.push(n)), null);
	assert.deepEqual(none, [0]);
	// A request from another device is nobody, whoever is active.
	assert.equal(
		await openInstanceSession(fake(person("only", null)), false, () => assert.fail()),
		null,
	);
});

test("an install-wide refusal tells someone not signed in to sign in, and only a signed-in non-admin that it needs an admin", () => {
	assert.equal(installAdminRefusalMessage("no_credential", "Sign in to read this."), "Sign in to change this.");
	assert.equal(installAdminRefusalMessage("not_admin", "Only an admin can open server pages."), "Only an admin can change this.");
	assert.equal(installAdminRefusalMessage("person_removed", "This person was removed."), "This person was removed.");
});
