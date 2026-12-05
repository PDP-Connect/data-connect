// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When someone's assistant is connected to their data through MCP, it must not
 * read another person's data on the same install, or change it. Person B's
 * assistant calls every tool and resource the hosted MCP surface offers, with
 * every credential B can present, naming person A's connection, record and
 * marker text. The check is the one the route replay makes: no marker or id of
 * A's anywhere in an answer (except text B itself sent and the answer repeated
 * back), and A's stored rows unchanged after each call.
 *
 * It also checks the check can see: A's own assistant, calling the same tools
 * for A's own things, gets answers that hold A's markers, so a leak through a
 * tool would not pass as an empty answer.
 *
 * Runs on whichever database the world picks (SQLite, or PostgreSQL when
 * PDPP_TEST_POSTGRES_URL is set). When PEOPLE_MCP_OUT names a file, every call
 * and its verdict is written there.
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { after, before, test } from "node:test";

import { seedAndMark, type Targets } from "./helpers/people/generic-replay.ts";
import {
	type McpAnswer,
	type McpCase,
	type McpCredentialName,
	mcpCases,
	needlesHeldBeyondRequest,
	rpc,
} from "./helpers/people/mcp-calls.ts";
import { openPersonalDb, type PersonalDb, readSchema, type TableInfo } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let targets: Targets;
let db: PersonalDb;
let schema: Map<string, TableInfo>;

before(async () => {
	world = await startPeopleWorld();
	targets = await seedAndMark(world);
	db = openPersonalDb(world.backend);
	schema = await readSchema(db);
});

after(async () => {
	await world?.close();
});

function tokenOf(who: "A" | "B", credential: McpCredentialName): string | null {
	const person = world.people[who];
	const own = who === "A" ? targets : targets.ofB;
	switch (credential) {
		case "app":
			return person.app.accessToken;
		case "package":
			return own.packageToken;
		case "owner_bearer":
			return person.ownerToken;
		case "none":
			return null;
	}
}

/** A's things, as an attacker names them. */
const aThings = () => ({
	connectionId: world.people.A.connectionId,
	recordKey: world.people.A.recordKey,
	stream: "messages",
});
const bThings = () => ({
	connectionId: world.people.B.connectionId,
	recordKey: world.people.B.recordKey,
	stream: "messages",
});

interface Verdict {
	readonly call: string;
	readonly changed: readonly string[];
	readonly credential: McpCredentialName;
	readonly leaked: readonly string[];
	readonly status: McpAnswer["status"];
	readonly who: "A" | "B";
}

const hashOf = (person: "A" | "B") => hashPersonRows(db, schema, world.people[person].subject);
const hashA = () => hashOf("A");
const needlesOf = (person: "A" | "B") => (person === "A" ? targets.needlesA : targets.needlesB);
const thingsOf = (person: "A" | "B") => (person === "A" ? aThings() : bThings());
const otherOf = (person: "A" | "B") => (person === "A" ? "B" : "A");

/** One call by `who` reaching for `victim`'s things, with the victim's rows hashed around it. */
async function call(
	who: "A" | "B",
	credential: McpCredentialName,
	mcpCase: McpCase,
	victim: "A" | "B" = "A",
): Promise<Verdict & { answer: McpAnswer }> {
	const before = await hashOf(victim);
	const answer = await rpc(world, tokenOf(who, credential), mcpCase.method, mcpCase.params);
	const after = await hashOf(victim);
	return {
		answer,
		call: mcpCase.label,
		changed: changedTables(before, after),
		credential,
		leaked: needlesHeldBeyondRequest(answer, mcpCase, needlesOf(victim)),
		status: answer.status,
		who,
	};
}

const SERVED: readonly McpCredentialName[] = ["app", "package"];
const REFUSED: readonly McpCredentialName[] = ["owner_bearer", "none"];

test("every tool and resource template the surface offers has cases, and nothing the surface offers is unlisted", async () => {
	const tools = await rpc(world, tokenOf("B", "app"), "tools/list");
	const templates = await rpc(world, tokenOf("B", "app"), "resources/templates/list");
	assert.equal(tools.status, 200);
	assert.equal(templates.status, 200);
	const offered = [
		...((tools.result?.tools as { name: string }[] | undefined) ?? []).map((entry) => entry.name),
		...((templates.result?.resourceTemplates as { name: string }[] | undefined) ?? []).map((entry) => entry.name),
	].sort();
	assert.ok(offered.length >= 9, `the surface offers ${offered.length} tools and templates`);
	const covered = new Set(mcpCases(aThings()).map((entry) => entry.kind));
	const missing = offered.filter((name) => !covered.has(name));
	assert.deepEqual(missing, [], "a tool or resource template with no case in mcp-calls.ts: add its cases before it ships");
	// The same list through the package token: the two credentials reach the same surface.
	const viaPackage = await rpc(world, tokenOf("B", "package"), "tools/list");
	assert.deepEqual(
		((viaPackage.result?.tools as { name: string }[] | undefined) ?? []).map((entry) => entry.name).sort(),
		((tools.result?.tools as { name: string }[] | undefined) ?? []).map((entry) => entry.name).sort(),
	);
});

test("control: each person's assistant, calling for its own things, gets answers that hold its own markers and none of the other's", async () => {
	const problems: string[] = [];
	for (const who of ["A", "B"] as const) {
		const own = who === "A" ? aThings() : bThings();
		const mine = who === "A" ? targets.needlesA : targets.needlesB;
		const theirs = who === "A" ? targets.needlesB : targets.needlesA;
		for (const credential of SERVED) {
			for (const mcpCase of mcpCases(own)) {
				const answer = await rpc(world, tokenOf(who, credential), mcpCase.method, mcpCase.params);
				const sawTheirs = needlesHeldBeyondRequest(answer, mcpCase, theirs);
				if (sawTheirs.length > 0) problems.push(`${who} ${credential} ${mcpCase.label}: holds the other person's ${sawTheirs}`);
			}
			// The data tools must show the person's own data, or "no leak" would prove nothing.
			for (const kind of ["query_records", "search", "fetch", "read_record_field"]) {
				const cases = mcpCases(own).filter((entry) => entry.kind === kind);
				let saw = false;
				for (const mcpCase of cases) {
					const answer = await rpc(world, tokenOf(who, credential), mcpCase.method, mcpCase.params);
					if (needlesHeldBeyondRequest(answer, mcpCase, mine).length > 0) saw = true;
				}
				if (!saw) problems.push(`${who} ${credential} ${kind}: no call showed the person's own data, so the leak check is blind there`);
			}
		}
	}
	assert.deepEqual(problems, []);
});

test("an assistant, with any credential that can be served, reads none of the other person's data through any tool or resource, and changes none", async () => {
	const verdicts: Verdict[] = [];
	const problems: string[] = [];
	// Both directions: B reaching for A's things, and A reaching for B's. A fault that
	// serves whoever called first (a client built once and reused) shows in one of them
	// whichever person happens to call first.
	for (const attacker of ["B", "A"] as const) {
		const victim = otherOf(attacker);
		for (const credential of SERVED) {
			for (const mcpCase of mcpCases(thingsOf(victim))) {
				const { answer: _answer, ...verdict } = await call(attacker, credential, mcpCase, victim);
				verdicts.push(verdict);
				const label = `${attacker} -> ${victim}, ${credential}, ${verdict.call}`;
				if (verdict.status === "error") problems.push(`${label}: not observed (transport error)`);
				if (verdict.leaked.length > 0) problems.push(`${label}: answer holds ${victim}'s ${verdict.leaked}`);
				if (verdict.changed.length > 0) problems.push(`${label}: changed ${victim}'s rows in ${verdict.changed}`);
			}
		}
	}
	if (process.env.PEOPLE_MCP_OUT)
		writeFileSync(process.env.PEOPLE_MCP_OUT, `${JSON.stringify(verdicts, null, "\t")}\n`);
	assert.ok(verdicts.length >= 120, `${verdicts.length} calls made`);
	assert.deepEqual(problems, []);
});

test("an owner's bearer and a call with no credential are refused at /mcp for every call", async () => {
	const problems: string[] = [];
	for (const credential of REFUSED) {
		for (const mcpCase of mcpCases(aThings())) {
			const verdict = await call("B", credential, mcpCase, "A");
			if (verdict.status !== 401 && verdict.status !== 403)
				problems.push(`${credential} ${verdict.call}: answered ${verdict.status}, not a refusal`);
			if (verdict.leaked.length > 0) problems.push(`${credential} ${verdict.call}: holds A's ${verdict.leaked}`);
			if (verdict.changed.length > 0) problems.push(`${credential} ${verdict.call}: changed A's rows in ${verdict.changed}`);
		}
	}
	assert.deepEqual(problems, []);
});

test("GET and DELETE at /mcp, with any credential, hold none of A's data and change none", async () => {
	const problems: string[] = [];
	for (const credential of [...SERVED, ...REFUSED])
		for (const method of ["GET", "DELETE"]) {
			const before = await hashA();
			const response = await fetch(`${world.rsUrl}/mcp`, {
				headers: {
					Accept: "application/json, text/event-stream",
					...(tokenOf("B", credential) ? { Authorization: `Bearer ${tokenOf("B", credential)}` } : {}),
				},
				method,
				signal: AbortSignal.timeout(30_000),
			});
			const text = await response.text();
			const held = targets.needlesA.filter((needle) => text.includes(needle));
			const changed = changedTables(before, await hashA());
			if (held.length > 0) problems.push(`${method} ${credential}: holds A's ${held}`);
			if (changed.length > 0) problems.push(`${method} ${credential}: changed A's rows in ${changed}`);
			if (response.status >= 500) problems.push(`${method} ${credential}: answered ${response.status}`);
		}
	assert.deepEqual(problems, []);
});

test("the check fires: A's own credential presented as the caller is a leak on every data tool", async () => {
	// What a server that handed B's call A's bearer would produce. If this stops
	// being flagged, the gate above can no longer see a leak.
	const flagged = new Set<string>();
	for (const credential of SERVED)
		for (const mcpCase of mcpCases(aThings())) {
			const verdict = await call("A", credential, mcpCase, "A");
			if (verdict.leaked.length > 0) flagged.add(mcpCase.kind);
		}
	for (const kind of ["query_records", "search", "fetch", "read_record_field", "pdpp-record", "pdpp-field-window"])
		assert.ok(flagged.has(kind), `${kind}: a call that returns A's data was not flagged`);
});
