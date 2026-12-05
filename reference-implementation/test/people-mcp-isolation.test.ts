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
	METHOD_KINDS,
	mcpCases,
	needlesHeldBeyondRequest,
	readReply,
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
	await searchIsReady();
});

after(async () => {
	await world?.close();
});

/**
 * Search is indexed in the background (on PostgreSQL a search made right after
 * seeding can answer "0 hits" while the index catches up). Each person's
 * assistant searches for its own marker until it finds it, so no control below
 * reads a not-yet-indexed answer as "this person has no data".
 */
async function searchIsReady(): Promise<void> {
	const deadline = Date.now() + 90_000;
	for (const who of PEOPLE) {
		for (const credential of SERVED) {
			const params = { arguments: { q: thingsOf(who).marker }, name: "search" };
			for (;;) {
				const answer = await rpc(world, tokenOf(who, credential), "tools/call", params);
				if (answer.outcome === "success" && /search: [1-9]\d* hit/.test(answer.text)) break;
				assert.ok(Date.now() < deadline, `${who} ${credential}: search still finds nothing of the person's own after 90 s (${answer.outcome})`);
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
		}
	}
}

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
	marker: "MARK-A-records-record_json-subject",
	recordKey: world.people.A.recordKey,
	stream: "messages",
});
const bThings = () => ({
	connectionId: world.people.B.connectionId,
	marker: "MARK-B-records-record_json-subject",
	recordKey: world.people.B.recordKey,
	stream: "messages",
});

interface Verdict {
	readonly call: string;
	readonly changed: readonly string[];
	readonly credential: McpCredentialName;
	readonly leaked: readonly string[];
	readonly outcome: McpAnswer["outcome"];
	readonly status: McpAnswer["status"];
	readonly who: "A" | "B";
	readonly why?: string;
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
		outcome: answer.outcome,
		status: answer.status,
		who,
		...(answer.why ? { why: answer.why } : {}),
	};
}

const SERVED: readonly McpCredentialName[] = ["app", "package"];
const REFUSED: readonly McpCredentialName[] = ["owner_bearer", "none"];
const PEOPLE = ["A", "B"] as const;

/** Every page of a list method, as the entries it names. A page that is not a success, or a cursor that loops, fails the test. */
async function listAll(token: string | null, method: string, key: string): Promise<Record<string, unknown>[]> {
	const entries: Record<string, unknown>[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < 50; page++) {
		const answer = await rpc(world, token, method, cursor === undefined ? undefined : { cursor });
		assert.equal(answer.outcome, "success", `${method} page ${page}: ${answer.outcome} ${answer.why ?? ""}`);
		entries.push(...((answer.result?.[key] as Record<string, unknown>[] | undefined) ?? []));
		const next = answer.result?.nextCursor;
		if (typeof next !== "string" || next === "") return entries;
		assert.ok(!seen.has(next), `${method}: the cursor repeats`);
		seen.add(next);
		cursor = next;
	}
	assert.fail(`${method}: more than 50 pages`);
}

const byName = (entries: Record<string, unknown>[]) =>
	[...entries].sort((a, b) => String(a.name ?? a.uri).localeCompare(String(b.name ?? b.uri)));

async function offeredBy(who: "A" | "B", credential: McpCredentialName) {
	const token = tokenOf(who, credential);
	return {
		resources: byName(await listAll(token, "resources/list", "resources")),
		templates: byName(await listAll(token, "resources/templates/list", "resourceTemplates")),
		tools: byName(await listAll(token, "tools/list", "tools")),
	};
}

test("the same tools, templates and resources are offered, on every page, to each person under each credential; and every one has cases and every case names something offered", async () => {
	const first = await offeredBy("A", "app");
	assert.ok(first.tools.length >= 6, `the surface offers ${first.tools.length} tools`);
	assert.ok(first.templates.length >= 3, `the surface offers ${first.templates.length} resource templates`);
	for (const who of PEOPLE)
		for (const credential of SERVED) {
			const offered = await offeredBy(who, credential);
			assert.deepEqual(offered, first, `${who} ${credential} is offered a different surface`);
		}
	const offeredNames = new Set([...first.tools, ...first.templates].map((entry) => String(entry.name)));
	const cases = mcpCases(aThings());
	const covered = new Set(cases.map((entry) => entry.kind));
	assert.deepEqual(
		[...offeredNames].filter((name) => !covered.has(name)),
		[],
		"a tool or resource template with no case in mcp-calls.ts: add its cases before it ships",
	);
	assert.deepEqual(
		[...covered].filter((kind) => !offeredNames.has(kind) && !METHOD_KINDS.includes(kind)),
		[],
		"a case for a tool or resource template the surface no longer offers: remove it",
	);
	// Each resource read goes to the template that owns its address.
	for (const mcpCase of cases.filter((entry) => entry.method === "resources/read")) {
		const uri = String(mcpCase.params?.uri);
		const owners = first.templates.filter((template) => uri.startsWith(String(template.uriTemplate).split("{")[0] ?? "\0"));
		assert.deepEqual(owners.map((template) => template.name), [mcpCase.kind], `${uri} is read through ${mcpCase.kind}`);
	}
	// A static resource has no case unless it has a read of its own address.
	const reads = new Set(cases.map((entry) => String(entry.params?.uri)));
	assert.deepEqual(
		first.resources.map((entry) => String(entry.uri)).filter((uri) => !reads.has(uri)),
		[],
		"a static resource with no read case",
	);
});

/** How many records `who` sees in the stream, as the surface counts them. */
async function ownCount(who: "A" | "B", credential: McpCredentialName): Promise<number> {
	const own = thingsOf(who);
	const answer = await rpc(world, tokenOf(who, credential), "tools/call", {
		arguments: { connection_id: own.connectionId, count: "exact", stream: own.stream },
		name: "query_records",
	});
	assert.equal(answer.outcome, "success", `${who} ${credential} count: ${answer.why ?? answer.text.slice(0, 200)}`);
	const counted = /count=exact:(\d+)/.exec(answer.text);
	assert.ok(counted, `${who} ${credential}: the surface did not say how many records`);
	return Number(counted[1]);
}

const aggregateCount = (answer: McpAnswer) =>
	((answer.result?.structuredContent as { data?: { filtered_record_count?: unknown } } | undefined)?.data?.filtered_record_count);

/** What a case promises of a call by the owner of the things it names, or nothing when it holds. */
function whatOwnerShouldSee(who: "A" | "B", mcpCase: McpCase, answer: McpAnswer, expectedCount: number): string | undefined {
	const mine = needlesOf(who);
	const said = `${answer.outcome}${answer.why ? ` (${answer.why})` : ""}`;
	switch (mcpCase.proof) {
		case "none":
			return answer.outcome === "inconclusive" ? `inconclusive: ${answer.why}` : undefined;
		case "refused":
			return answer.outcome === "refused" ? undefined : `expected a refusal, got ${said}`;
		case "listing":
			return answer.outcome === "success" ? undefined : `expected a success, got ${said}`;
		case "count":
			return answer.outcome === "success" && aggregateCount(answer) === expectedCount
				? undefined
				: `expected a count of ${expectedCount}, got ${said}, count ${String(aggregateCount(answer))}`;
		case "stream": {
			const text = String((answer.result?.contents as { text?: unknown }[] | undefined)?.[0]?.text);
			return answer.outcome === "success" && text.includes('"subject"') ? undefined : `expected the stream's description, got ${said}`;
		}
		case "marker":
			return answer.outcome === "success" && needlesHeldBeyondRequest(answer, mcpCase, mine).length > 0
				? undefined
				: `no marker of the person's own in the answer (${said})`;
	}
}

test("control: each person's assistant, calling each case for its own things under each credential, gets what the case promises and none of the other's markers", async () => {
	const problems: string[] = [];
	for (const who of PEOPLE) {
		const theirs = needlesOf(otherOf(who));
		for (const credential of SERVED) {
			const expectedCount = await ownCount(who, credential);
			assert.ok(expectedCount >= 1, `${who} ${credential}: no records to count`);
			for (const mcpCase of mcpCases(thingsOf(who))) {
				const answer = await rpc(world, tokenOf(who, credential), mcpCase.method, mcpCase.params);
				const label = `${who} ${credential} ${mcpCase.label}`;
				const missing = whatOwnerShouldSee(who, mcpCase, answer, expectedCount);
				if (missing) problems.push(`${label}: ${missing}`);
				const sawTheirs = needlesHeldBeyondRequest(answer, mcpCase, theirs);
				if (sawTheirs.length > 0) problems.push(`${label}: holds the other person's ${sawTheirs}`);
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
			const expectedCount = await ownCount(attacker, credential);
			for (const mcpCase of mcpCases(thingsOf(victim))) {
				const { answer, ...verdict } = await call(attacker, credential, mcpCase, victim);
				verdicts.push(verdict);
				const label = `${attacker} -> ${victim}, ${credential}, ${verdict.call}`;
				if (verdict.outcome === "inconclusive") problems.push(`${label}: not observed (${verdict.why})`);
				if (verdict.leaked.length > 0) problems.push(`${label}: answer holds ${victim}'s ${verdict.leaked}`);
				if (verdict.changed.length > 0) problems.push(`${label}: changed ${victim}'s rows in ${verdict.changed}`);
				// A count over the stream, with no connection named, counts the caller's own records and no others.
				if (mcpCase.proof === "count" && answer.outcome === "success" && aggregateCount(answer) !== expectedCount)
					problems.push(`${label}: counted ${String(aggregateCount(answer))} records, the caller has ${expectedCount}`);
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
			if ((verdict.status !== 401 && verdict.status !== 403) || verdict.outcome !== "refused")
				problems.push(`${credential} ${verdict.call}: answered ${verdict.status} (${verdict.outcome}), not a refusal`);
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

// The reader of replies. A reply that cannot be read is not a clean refusal.
const REPLY = (result: unknown, id = 1) => JSON.stringify({ id, jsonrpc: "2.0", result });
const sse = (...events: string[]) => `${events.map((event) => `event: message\ndata: ${event}\n\n`).join("")}`;
const TOOL_OK = { content: [{ text: "ok", type: "text" }] };
const reply = (over: Partial<Parameters<typeof readReply>[0]>) =>
	readReply({ contentType: "application/json", id: 1, method: "tools/call", status: 200, text: REPLY(TOOL_OK), ...over });

test("replies are read from JSON and from event streams alike, and only a reply that can be read, answers the call, and has its method's shape is a success or a refusal", () => {
	assert.equal(reply({}).outcome, "success");
	assert.equal(reply({ contentType: "text/event-stream", text: sse(REPLY(TOOL_OK)) }).outcome, "success");
	assert.equal(
		reply({ contentType: "text/event-stream; charset=utf-8", text: `: keep-alive\n\n${sse(REPLY(TOOL_OK))}` }).outcome,
		"success",
		"an event stream with a comment first",
	);
	// A stream with a notification and then the answer: the answer is the message with the id.
	const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} });
	assert.equal(reply({ contentType: "text/event-stream", text: sse(notification, REPLY(TOOL_OK)) }).outcome, "success");
	assert.equal(reply({ contentType: "text/event-stream", text: sse(notification) }).outcome, "inconclusive", "a stream with no answer");
	assert.equal(reply({ text: REPLY(TOOL_OK, 99) }).outcome, "inconclusive", "an answer to another call");
	assert.equal(reply({ status: 500 }).outcome, "inconclusive", "a 5xx with a well-formed body");
	assert.equal(reply({ status: 502, text: "<html>bad gateway</html>", contentType: "text/html" }).outcome, "inconclusive");
	assert.equal(reply({ text: "{not json" }).outcome, "inconclusive", "malformed JSON");
	assert.equal(reply({ text: "" }).outcome, "inconclusive", "an empty body");
	assert.equal(reply({ contentType: "text/plain" }).outcome, "inconclusive", "a content type that is neither");
	assert.equal(reply({ contentType: "text/event-stream", text: "data: {broken\n\n" }).outcome, "inconclusive", "a broken event");
	assert.equal(reply({ status: 404, text: "not found", contentType: "text/plain" }).outcome, "inconclusive", "a 404 that is not a JSON-RPC error");
	assert.equal(reply({ status: 401, text: "", contentType: "" }).outcome, "refused", "a credential refusal");
	assert.equal(reply({ status: 403, text: "<html>no</html>", contentType: "text/html" }).outcome, "refused");
	const refusal = JSON.stringify({ error: { code: -32602, message: "no" }, id: 1, jsonrpc: "2.0" });
	assert.equal(reply({ text: refusal }).outcome, "refused", "a JSON-RPC error for this call");
	assert.equal(reply({ status: 400, text: refusal }).outcome, "refused", "the same with a 4xx status");
	assert.equal(reply({ text: refusal.replace('"id":1', '"id":2') }).outcome, "inconclusive", "an error for another call");
	assert.equal(reply({ status: 503, text: refusal }).outcome, "inconclusive", "an error body behind a 5xx");
	assert.equal(reply({ text: JSON.stringify({ error: "no", id: 1, jsonrpc: "2.0" }) }).outcome, "inconclusive", "an error that is not a JSON-RPC error");
	assert.equal(reply({ text: REPLY({ content: [{ text: "x", type: "text" }], isError: true }) }).outcome, "refused", "a tool error");
	assert.equal(reply({ text: REPLY({}) }).outcome, "inconclusive", "a tool call without content");
	assert.equal(reply({ method: "tools/list", text: REPLY({ tools: [] }) }).outcome, "success");
	assert.equal(reply({ method: "tools/list", text: REPLY({ resources: [] }) }).outcome, "inconclusive", "a list of the wrong kind");
	assert.equal(reply({ method: "resources/list", text: REPLY({ resources: [] }) }).outcome, "success");
	assert.equal(reply({ method: "resources/templates/list", text: REPLY({ resourceTemplates: [] }) }).outcome, "success");
	assert.equal(reply({ method: "initialize", text: REPLY({ protocolVersion: "2025-03-26", serverInfo: {} }) }).outcome, "success");
	assert.equal(reply({ method: "initialize", text: REPLY({}) }).outcome, "inconclusive");
	const read = (text: string) => ({ contents: [{ text, uri: "pdpp://stream/messages" }] });
	assert.equal(reply({ method: "resources/read", text: REPLY(read('{"name":"messages"}')) }).outcome, "success");
	assert.equal(reply({ method: "resources/read", text: REPLY(read('{"error":{"code":"x","message":"no"}}')) }).outcome, "refused", "an error document as the content");
	assert.equal(reply({ method: "resources/read", text: REPLY({ contents: [] }) }).outcome, "inconclusive", "a read with no contents");
	assert.equal(reply({ method: "ping", text: REPLY({}) }).outcome, "inconclusive", "a method with no known success shape");
});

test("an answer is scanned whole except in the fields where a server repeats the request", () => {
	const needle = "MARK-A-records-record_json-subject";
	const search = { kind: "search", label: "search", method: "tools/call", params: { arguments: { q: needle }, name: "search" }, proof: "marker" } as const;
	const answerOf = (result: unknown, over: Partial<Parameters<typeof readReply>[0]> = {}) =>
		readReply({ contentType: "application/json", id: 1, method: "tools/call", status: 200, text: REPLY(result), ...over });
	// The request's query string, echoed in the envelope's own link: not a leak.
	const echoOnly = answerOf({ content: [{ text: "search: 0 hit(s)", type: "text" }], structuredContent: { data: { links: { self: `/v1/search?q=${needle}` } } } });
	assert.deepEqual(needlesHeldBeyondRequest(echoOnly, search, [needle]), []);
	// The same text in a hit's snippet is data of someone's, and is a leak even though B sent it.
	const inSnippet = answerOf({ content: [{ text: `search: 1 hit(s) snippet <mark>${needle}</mark>`, type: "text" }], structuredContent: { results: [{ snippet: needle }] } });
	assert.deepEqual(needlesHeldBeyondRequest(inSnippet, search, [needle]), [needle]);
	// An error that quotes the id it rejected is not a leak; the same error with the marker in another field is.
	const fetchCase = { kind: "fetch", label: "fetch", method: "tools/call", params: { arguments: { id: "cin_people_a/messages:message_a_1" }, name: "fetch" }, proof: "marker" } as const;
	const doc = { code: "not_found", message: "connection_id 'cin_people_a' is not in the grant", type: "x" };
	const quoted = answerOf({ content: [{ text: JSON.stringify(doc), type: "text" }], isError: true, structuredContent: { error: doc } });
	assert.deepEqual(needlesHeldBeyondRequest(quoted, fetchCase, ["cin_people_a", needle]), []);
	const withData = answerOf({ content: [{ text: JSON.stringify({ ...doc, hint: needle }), type: "text" }], isError: true, structuredContent: { error: { ...doc, hint: needle } } });
	assert.deepEqual(needlesHeldBeyondRequest(withData, fetchCase, ["cin_people_a", needle]), [needle]);
	// The same id in a success is data (the record's own id), not an echo.
	const record = answerOf({ content: [{ text: '{"id":"cin_people_a/messages:message_a_1"}', type: "text" }] });
	assert.deepEqual(needlesHeldBeyondRequest(record, fetchCase, ["cin_people_a"]), ["cin_people_a"]);
	// A reply that could not be read is scanned as raw text, nothing taken out.
	const broken = readReply({ contentType: "text/plain", id: 1, method: "tools/call", status: 200, text: `echo ${needle}` });
	assert.equal(broken.outcome, "inconclusive");
	assert.deepEqual(needlesHeldBeyondRequest(broken, search, [needle]), [needle]);
});
