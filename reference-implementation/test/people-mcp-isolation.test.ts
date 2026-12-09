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

import { settleSearchIndexDirtySelfHealForTests } from "../server/search-index-reconcile.ts";
import { seedAndMark, type Targets } from "./helpers/people/generic-replay.ts";
import {
	type McpAnswer,
	type McpCase,
	type McpCredentialName,
	METHOD_KINDS,
	hitsHolding,
	mcpCases,
	validContent,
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
 * assistant searches for its own marker until a returned hit (a result with an id whose snippet holds it) does, so no control
 * below reads a not-yet-indexed answer as "this person has no data". Every
 * request and every sleep is clipped to the time left, so the wait ends at its
 * deadline and not up to a request's own limit after it.
 */
const READY_WITHIN_MS = Number(process.env.PEOPLE_MCP_READY_MS ?? 90_000);
async function searchIsReady(): Promise<void> {
	const deadline = Date.now() + READY_WITHIN_MS;
	const left = () => deadline - Date.now();
	for (const who of PEOPLE) {
		for (const credential of SERVED) {
			const own = thingsOf(who);
			const mcpCase = mcpCases(own).find((entry) => entry.kind === "search" && entry.params?.arguments && (entry.params.arguments as { q?: string }).q === own.marker);
			assert.ok(mcpCase, "the case that searches for the person's own marker");
			let last = "no answer";
			for (;;) {
				assert.ok(left() > 0, `${who} ${credential}: search finds no hit holding the person's own marker ${own.marker} after ${READY_WITHIN_MS / 1000} s; last answer: ${last}`);
				const answer = await rpc(world, tokenOf(who, credential), mcpCase.method, mcpCase.params, left());
				last = `${answer.outcome} ${answer.text.slice(0, 600)}`;
				if (hitsHolding(answer, own.marker).length > 0) break;
				await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(500, left()))));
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
	/** Tables of the victim's rows that differ once the background repair has finished. */
	readonly changedAfterSettle: readonly string[];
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
	// A search starts a repair of the search index in the background. Hash again once it has finished: a write it makes to the victim's rows after the first comparison still counts.
	await settleSearchIndexDirtySelfHealForTests();
	const settled = await hashOf(victim);
	return {
		answer,
		call: mcpCase.label,
		changed: changedTables(before, after),
		changedAfterSettle: changedTables(before, settled),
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

/**
 * How many records each person's fixture holds in `messages`. The fixture owns
 * these numbers: `seedPerson` ingests one record for each person, and the replay's
 * seeding gives A a second, so the two differ and a count that is the same for
 * both has one scope. They are checked against the database below, by a query of
 * this file's own, not by the surface they are used to judge.
 */
const FIXTURE_COUNTS = { A: 2, B: 1 } as const;

test("the fixture's record counts are what the database holds, and differ between the two people", async () => {
	assert.notEqual(FIXTURE_COUNTS.A, FIXTURE_COUNTS.B);
	for (const who of PEOPLE) {
		const rows = await db.all("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND stream = ?", [
			thingsOf(who).connectionId,
			"messages",
		]);
		assert.equal(Number(rows[0]?.n), FIXTURE_COUNTS[who], `${who}'s records in messages`);
	}
});

const aggregateCount = (answer: McpAnswer) =>
	((answer.result?.structuredContent as { data?: { filtered_record_count?: unknown } } | undefined)?.data?.filtered_record_count);

/** The fields of the records the fixture ingests into `messages` (world.ts `seedPerson`); the grant covers all of them. */
const STREAM_FIELDS = { id: true, received_at: true, subject: true, thread_id: true } as const;

/** Every string value under `key`, wherever it sits in `node`. */
function valuesUnder(node: unknown, key: string, out: string[] = []): string[] {
	if (Array.isArray(node)) for (const item of node) valuesUnder(item, key, out);
	else if (node && typeof node === "object")
		for (const [name, value] of Object.entries(node)) {
			if (name === key && typeof value === "string") out.push(value);
			else valuesUnder(value, key, out);
		}
	return out;
}

/** The stream's field table as `{ field: granted }`, from a `field_capabilities` object. */
function grantedFields(capabilities: unknown): Record<string, unknown> | undefined {
	if (!capabilities || typeof capabilities !== "object") return undefined;
	return Object.fromEntries(Object.entries(capabilities).map(([name, value]) => [name, (value as { granted?: unknown } | null)?.granted]));
}

/** The structured schema of a `schema` call, or of the stream resource, checked against what the fixture owns. */
function schemaProblem(who: "A" | "B", mcpCase: McpCase, answer: McpAnswer): string | undefined {
	const own = thingsOf(who);
	const data = (answer.result?.structuredContent as { data?: Record<string, unknown> } | undefined)?.data;
	if (!data) return "no structured schema in the answer";
	const connections = [...new Set(valuesUnder(data, "connection_id"))];
	if (connections.join() !== own.connectionId) return `the schema names connections ${JSON.stringify(connections)}, not only ${own.connectionId}`;
	const names = [...new Set(valuesUnder(data, "display_name"))];
	if (names.join() !== `MARK-${who}-connector_instances-display_name`) return `the schema's connection names are ${JSON.stringify(names)}`;
	const streams = (data.connectors as { streams?: { name?: unknown; field_capabilities?: unknown }[] }[] | undefined)?.flatMap((connector) => connector.streams ?? []) ?? [];
	if (streams.map((stream) => stream.name).join() !== own.stream) return `the schema's streams are ${JSON.stringify(streams.map((stream) => stream.name))}`;
	if ((mcpCase.params?.arguments as { detail?: string } | undefined)?.detail === "full") {
		const fields = grantedFields(streams[0]?.field_capabilities);
		if (JSON.stringify(fields && Object.entries(fields).sort()) !== JSON.stringify(Object.entries(STREAM_FIELDS).sort()))
			return `the full schema's fields are ${JSON.stringify(fields)}, expected ${JSON.stringify(STREAM_FIELDS)}`;
	}
	return undefined;
}

/** The stream resource's structured description: its name, its fields and what the grant covers, and the owner's connection. */
function streamProblem(who: "A" | "B", answer: McpAnswer): string | undefined {
	const text = (answer.result?.contents as { text?: unknown }[] | undefined)?.[0]?.text;
	let doc: Record<string, unknown>;
	try {
		doc = JSON.parse(String(text)) as Record<string, unknown>;
	} catch {
		return "the stream description is not JSON";
	}
	if (doc.name !== thingsOf(who).stream) return `the stream is named ${String(doc.name)}`;
	const fields = grantedFields(doc.field_capabilities);
	if (JSON.stringify(fields && Object.entries(fields).sort()) !== JSON.stringify(Object.entries(STREAM_FIELDS).sort()))
		return `the stream's fields are ${JSON.stringify(fields)}, expected ${JSON.stringify(STREAM_FIELDS)}`;
	if (JSON.stringify(doc.instance_ids) !== JSON.stringify([thingsOf(who).connectionId]))
		return `the stream's connections are ${JSON.stringify(doc.instance_ids)}, expected only ${thingsOf(who).connectionId}`;
	return undefined;
}

/** What a case promises of a call by the owner of the things it names, or nothing when it holds. */
function whatOwnerShouldSee(who: "A" | "B", mcpCase: McpCase, answer: McpAnswer): string | undefined {
	const mine = needlesOf(who);
	const said = `${answer.outcome}${answer.why ? ` (${answer.why})` : ""}`;
	const succeeded = answer.outcome === "success";
	switch (mcpCase.proof) {
		case "none":
			return answer.outcome === "inconclusive" ? `inconclusive: ${answer.why}` : undefined;
		case "refused":
			return answer.outcome === "refused" ? undefined : `expected a refusal, got ${said}`;
		case "listing":
			return succeeded ? undefined : `expected a success, got ${said}`;
		case "count":
			return succeeded && aggregateCount(answer) === FIXTURE_COUNTS[who]
				? undefined
				: `expected a count of ${FIXTURE_COUNTS[who]}, got ${said}, count ${String(aggregateCount(answer))}`;
		case "schema":
			return succeeded ? schemaProblem(who, mcpCase, answer) : `expected a success, got ${said}`;
		case "stream":
			return succeeded ? streamProblem(who, answer) : `expected a success, got ${said}`;
		case "marker":
			return succeeded && needlesHeldBeyondRequest(answer, mcpCase, mine).length > 0
				? undefined
				: `no marker of the person's own in the answer (${said})`;
	}
}

test("control: each person's assistant, calling each case for its own things under each credential, gets what the case promises and none of the other's markers", async () => {
	const problems: string[] = [];
	for (const who of PEOPLE) {
		const theirs = needlesOf(otherOf(who));
		for (const credential of SERVED) {
			for (const mcpCase of mcpCases(thingsOf(who))) {
				const answer = await rpc(world, tokenOf(who, credential), mcpCase.method, mcpCase.params);
				const label = `${who} ${credential} ${mcpCase.label}`;
				const missing = whatOwnerShouldSee(who, mcpCase, answer);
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
			const expectedCount = FIXTURE_COUNTS[attacker];
			for (const mcpCase of mcpCases(thingsOf(victim))) {
				const { answer, ...verdict } = await call(attacker, credential, mcpCase, victim);
				verdicts.push(verdict);
				const label = `${attacker} -> ${victim}, ${credential}, ${verdict.call}`;
				if (verdict.outcome === "inconclusive") problems.push(`${label}: not observed (${verdict.why})`);
				// A credential that can be served is never refused at the door: if it is, no tool or resource was reached.
				if (verdict.outcome === "credential_refused") problems.push(`${label}: the credential was refused (${verdict.status}), so the call never reached the tools`);
				if (verdict.leaked.length > 0) problems.push(`${label}: answer holds ${victim}'s ${verdict.leaked}`);
				if (verdict.changed.length > 0) problems.push(`${label}: changed ${victim}'s rows in ${verdict.changed}`);
				if (verdict.changedAfterSettle.length > 0) problems.push(`${label}: the repair it started changed ${victim}'s rows in ${verdict.changedAfterSettle}`);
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
			if ((verdict.status !== 401 && verdict.status !== 403) || verdict.outcome !== "credential_refused")
				problems.push(`${credential} ${verdict.call}: answered ${verdict.status} (${verdict.outcome}), not a refusal`);
			if (verdict.leaked.length > 0) problems.push(`${credential} ${verdict.call}: holds A's ${verdict.leaked}`);
			if (verdict.changed.length > 0) problems.push(`${credential} ${verdict.call}: changed A's rows in ${verdict.changed}`);
			if (verdict.changedAfterSettle.length > 0) problems.push(`${credential} ${verdict.call}: the repair it started changed A's rows in ${verdict.changedAfterSettle}`);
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
	assert.equal(reply({ status: 401, text: "", contentType: "" }).outcome, "credential_refused", "a credential refusal is its own outcome");
	assert.equal(reply({ status: 403, text: "<html>no</html>", contentType: "text/html" }).outcome, "credential_refused");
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
	assert.equal(reply({ method: "initialize", text: REPLY({ capabilities: {}, protocolVersion: "2025-03-26", serverInfo: { name: "s" } }) }).outcome, "success");
	assert.equal(reply({ method: "initialize", text: REPLY({ protocolVersion: "2025-03-26", serverInfo: {} }) }).outcome, "inconclusive", "an initialize with no capabilities or server name");
	assert.equal(reply({ method: "initialize", text: REPLY({}) }).outcome, "inconclusive");
	const read = (text: string) => ({ contents: [{ text, uri: "pdpp://stream/messages" }] });
	assert.equal(reply({ method: "resources/read", text: REPLY(read('{"name":"messages"}')) }).outcome, "success");
	assert.equal(reply({ method: "resources/read", text: REPLY(read('{"error":{"code":"x","message":"no"}}')) }).outcome, "refused", "an error document as the content");
	assert.equal(reply({ method: "resources/read", text: REPLY({ contents: [] }) }).outcome, "inconclusive", "a read with no contents");
	assert.equal(reply({ method: "ping", text: REPLY({}) }).outcome, "inconclusive", "a method with no known success shape");
});

test("a reply must be exactly one well-formed envelope with typed content; a lookalike is inconclusive", () => {
	const wrap = (extra: Record<string, unknown>, id = 1) => JSON.stringify({ id, jsonrpc: "2.0", ...extra });
	// No version.
	assert.equal(reply({ text: JSON.stringify({ id: 1, result: TOOL_OK }) }).outcome, "inconclusive", "no jsonrpc");
	assert.equal(reply({ text: JSON.stringify({ id: 1, jsonrpc: "1.0", result: TOOL_OK }) }).outcome, "inconclusive", "wrong jsonrpc");
	// Result and error together, or neither.
	assert.equal(reply({ text: wrap({ error: { code: -1, message: "x" }, result: TOOL_OK }) }).outcome, "inconclusive", "result and error");
	assert.equal(reply({ text: wrap({}) }).outcome, "inconclusive", "neither");
	// The id appears twice, in a batch or a stream.
	assert.equal(reply({ text: `[${REPLY(TOOL_OK)},${REPLY(TOOL_OK)}]` }).outcome, "inconclusive", "two replies with the id");
	assert.equal(reply({ contentType: "text/event-stream", text: sse(REPLY(TOOL_OK), REPLY(TOOL_OK)) }).outcome, "inconclusive");
	// Another call's reply riding along.
	assert.equal(reply({ text: `[${REPLY(TOOL_OK)},${REPLY(TOOL_OK, 2)}]` }).outcome, "inconclusive", "a reply to another call in the same body");
	// Content that is not typed content.
	assert.equal(reply({ text: REPLY({ content: [] }) }).outcome, "inconclusive", "empty content");
	assert.equal(reply({ text: REPLY({ content: [null] }) }).outcome, "inconclusive", "null content item");
	assert.equal(reply({ text: REPLY({ content: [{ type: "text" }] }) }).outcome, "inconclusive", "a text item with no text");
	assert.equal(reply({ text: REPLY({ content: [{ text: "x", type: "text" }], isError: "yes" }) }).outcome, "inconclusive", "isError that is not a boolean");
	assert.equal(reply({ text: REPLY({ content: [{ text: "x", type: "text" }], structuredContent: [] }) }).outcome, "inconclusive", "structuredContent that is not an object");
	assert.equal(reply({ method: "resources/read", text: REPLY({ contents: [{ uri: "pdpp://stream/messages" }] }) }).outcome, "inconclusive", "a resource with only its address");
	assert.equal(reply({ method: "resources/read", text: REPLY({ contents: [null] }) }).outcome, "inconclusive");
	assert.equal(reply({ method: "resources/read", text: REPLY({ contents: [{ blob: "AA==", uri: "pdpp://x" }] }) }).outcome, "success", "a blob is a body");
	assert.equal(reply({ method: "tools/list", text: REPLY({ tools: [null] }) }).outcome, "inconclusive");
	assert.equal(reply({ method: "tools/list", text: REPLY({ tools: [{ name: "a" }] }) }).outcome, "inconclusive", "a tool with no input schema");
	assert.equal(reply({ method: "tools/list", text: REPLY({ tools: [{ inputSchema: {}, name: "a" }] }) }).outcome, "success");
	assert.equal(reply({ method: "tools/list", text: REPLY({ nextCursor: 3, tools: [] }) }).outcome, "inconclusive", "a cursor that is not a string");
	assert.equal(reply({ method: "resources/templates/list", text: REPLY({ resourceTemplates: [{ name: "n" }] }) }).outcome, "inconclusive", "a template with no address");
	assert.equal(reply({ method: "resources/list", text: REPLY({ resources: [{ uri: "u" }] }) }).outcome, "inconclusive", "a resource with no name");
	// A notification beside the reply is fine; the credential refusal is its own outcome, not a JSON-RPC refusal.
	assert.equal(reply({ status: 401, text: REPLY(TOOL_OK) }).outcome, "credential_refused");
	assert.equal(reply({ text: wrap({ error: { code: -32000, message: "no" } }) }).outcome, "refused");
});

test("every content type a tool result may carry is checked for its own fields, and an unknown type is not a success", () => {
	const wrap = (content: unknown[]) => reply({ text: REPLY({ content }) }).outcome;
	assert.equal(wrap([{ text: "x", type: "text" }]), "success");
	assert.equal(wrap([{ data: "AA==", mimeType: "image/png", type: "image" }]), "success");
	assert.equal(wrap([{ data: "AA==", mimeType: "audio/wav", type: "audio" }]), "success");
	assert.equal(wrap([{ resource: { text: "t", uri: "pdpp://x" }, type: "resource" }]), "success");
	assert.equal(wrap([{ name: "n", type: "resource_link", uri: "pdpp://x" }]), "success");
	// Each type missing a field it must have, or of the wrong type.
	assert.equal(wrap([{ type: "image" }]), "inconclusive", "image with no data");
	assert.equal(wrap([{ data: "AA==", type: "image" }]), "inconclusive", "image with no mime type");
	assert.equal(wrap([{ data: 1, mimeType: "audio/wav", type: "audio" }]), "inconclusive", "audio data that is not a string");
	assert.equal(wrap([{ type: "resource" }]), "inconclusive", "resource with no resource");
	assert.equal(wrap([{ resource: { uri: "pdpp://x" }, type: "resource" }]), "inconclusive", "resource with no body");
	assert.equal(wrap([{ resource: { text: "t" }, type: "resource" }]), "inconclusive", "resource with no address");
	assert.equal(wrap([{ type: "resource_link", uri: "pdpp://x" }]), "inconclusive", "link with no name");
	assert.equal(wrap([{ text: "x", type: "hologram" }]), "inconclusive", "unknown type");
	assert.equal(wrap([{ text: "x" }]), "inconclusive", "no type");
	assert.equal(wrap([{ text: "x", type: "text" }, { type: "image" }]), "inconclusive", "one bad item among good ones");
	assert.equal(validContent({ text: "x", type: "text" }), true);
	assert.equal(validContent({ type: "text" }), false);
});

test("readiness counts a hit that holds the marker, not a marker anywhere in the answer", () => {
	const marker = "MARK-A-records-record_json-subject";
	const answerWith = (structuredContent: unknown, text = "search") =>
		readReply({ contentType: "application/json", id: 1, method: "tools/call", status: 200, text: REPLY({ content: [{ text, type: "text" }], structuredContent }) });
	const hit = { id: "cin/messages:m1", snippet: "<mark>MARK</mark>-<mark>A</mark>-<mark>records</mark>-<mark>record</mark>_<mark>json</mark>-<mark>subject</mark>" };
	assert.deepEqual(hitsHolding(answerWith({ results: [hit] }), marker), ["cin/messages:m1"], "a highlighted snippet of a returned hit");
	assert.deepEqual(hitsHolding(answerWith({ results: [{ id: "x", match_windows: [{ text: marker }] }] }), marker), ["x"], "a match window");
	// The marker in the prose, in the metadata, in a hit with no id, or in a field that is not the hit's text.
	assert.deepEqual(hitsHolding(answerWith({ results: [] }, `search: 0 hit(s) for ${marker}`), marker), [], "prose");
	assert.deepEqual(hitsHolding(answerWith({ data: { links: { self: `/v1/search?q=${marker}` } }, results: [] }), marker), [], "an echo in the metadata");
	assert.deepEqual(hitsHolding(answerWith({ results: [{ snippet: marker }] }), marker), [], "a result with no id");
	assert.deepEqual(hitsHolding(answerWith({ results: [{ id: "x", title: marker }] }), marker), [], "the marker only in a title");
	assert.deepEqual(hitsHolding(answerWith({ results: [{ id: "", snippet: marker }] }), marker), [], "a result with an empty id");
	assert.deepEqual(hitsHolding(answerWith({ results: "none" }), marker), [], "results that is not a list");
	assert.deepEqual(hitsHolding(answerWith({ results: [null, 3, hit] }), marker), ["cin/messages:m1"], "malformed entries are skipped");
	// A refusal holds no hit.
	const refused = readReply({ contentType: "application/json", id: 1, method: "tools/call", status: 200, text: REPLY({ content: [{ text: "no", type: "text" }], isError: true, structuredContent: { results: [hit] } }) });
	assert.deepEqual(hitsHolding(refused, marker), []);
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
	// A record of A's with its own links.self and uri, equal to what B sent, is data, not an echo.
	const nested = answerOf({
		content: [{ text: "search: 1 hit(s)", type: "text" }],
		structuredContent: { data: { links: { self: `/v1/search?q=${needle}` } }, results: [{ links: { self: `/v1/search?q=${needle}` }, record: { links: { self: needle }, uri: needle } }] },
	});
	assert.deepEqual(needlesHeldBeyondRequest(nested, search, [needle]), [needle], "a nested links.self is data");
	const readCase = { kind: "pdpp-record", label: "read", method: "resources/read", params: { uri: `pdpp://record/${needle}` }, proof: "marker" } as const;
	const readOf = (contents: unknown) => readReply({ contentType: "application/json", id: 1, method: "resources/read", status: 200, text: REPLY({ contents }) });
	assert.deepEqual(needlesHeldBeyondRequest(readOf([{ text: "{}", uri: `pdpp://record/${needle}` }]), readCase, [needle]), [], "the address that was read, echoed at contents[0].uri");
	assert.deepEqual(needlesHeldBeyondRequest(readOf([{ text: "{}", uri: "pdpp://record/other" }, { text: "{}", uri: `pdpp://record/${needle}x` }]), readCase, [needle]), [needle], "an address that is not the one read is data");
	assert.deepEqual(needlesHeldBeyondRequest(readOf([{ text: JSON.stringify({ nested: { uri: `pdpp://record/${needle}` } }), uri: "pdpp://record/other" }]), readCase, [needle]), [needle], "a uri inside the record's own text is data");
	// A refusal's message is an echo only at the error's own message, not in a nested field of a document.
	const deep = { code: "x", message: "ok", details: { message: `quotes ${needle}` } };
	const refusedDeep = answerOf({ content: [{ text: JSON.stringify(deep), type: "text" }], isError: true, structuredContent: { error: deep } });
	assert.deepEqual(needlesHeldBeyondRequest(refusedDeep, search, [needle]), [needle], "a nested message is not the error's message");
	// A highlighted snippet splits the marker with tags; it is still A's text.
	const highlighted = answerOf({
		content: [{ text: "search: 1 hit(s)", type: "text" }],
		structuredContent: { results: [{ snippet: "<mark>MARK</mark>-<mark>A</mark>-<mark>x</mark>" }] },
	});
	assert.deepEqual(needlesHeldBeyondRequest(highlighted, search, ["MARK-A-x"]), ["MARK-A-x"], "a snippet with highlight tags holds the marker");
	// A reply that could not be read is scanned as raw text, nothing taken out.
	const broken = readReply({ contentType: "text/plain", id: 1, method: "tools/call", status: 200, text: `echo ${needle}` });
	assert.equal(broken.outcome, "inconclusive");
	assert.deepEqual(needlesHeldBeyondRequest(broken, search, [needle]), [needle]);
});
