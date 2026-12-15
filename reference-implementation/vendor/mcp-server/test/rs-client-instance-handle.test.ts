// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { RsClient } from "../src/rs-client.ts";

type Reply = {
	data: { connection_id: string; instance_id: string }[];
	granted_connections: { connection_id: string }[];
	instance_ids: string[];
};

// The resource server names an instance `instance_id` (the app's own handle). This tool surface calls the same value
// `connection_id`, so the client gives every object that carries one the other name too.
test("an instance_id in a reply is also readable as connection_id, at any depth", async () => {
	const fetchImpl = (() =>
		Promise.resolve(
			new Response(
				JSON.stringify({
					data: [{ id: "r1", instance_id: "inst_v1_a", links: { next: null } }],
					granted_connections: [{ instance_id: "inst_v1_a", display_name: "A" }],
					instance_ids: ["inst_v1_a"],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			),
		)) as unknown as typeof fetch;
	const rs = new RsClient({ accessToken: "t", fetch: fetchImpl, providerUrl: "https://rs.example" });
	const reply = await rs.getJson<Reply>("/v1/streams/x/records");
	assert.ok(reply.ok);
	assert.equal(reply.body.data[0].connection_id, "inst_v1_a");
	assert.equal(reply.body.data[0].instance_id, "inst_v1_a");
	assert.equal(reply.body.granted_connections[0].connection_id, "inst_v1_a");
	assert.deepEqual(reply.body.instance_ids, ["inst_v1_a"]);
});

test("a reply that already carries connection_id is left alone", async () => {
	const fetchImpl = (() =>
		Promise.resolve(
			new Response(JSON.stringify({ connection_id: "cin_x", instance_id: "inst_v1_a" }), {
				headers: { "content-type": "application/json" },
				status: 200,
			}),
		)) as unknown as typeof fetch;
	const rs = new RsClient({ accessToken: "t", fetch: fetchImpl, providerUrl: "https://rs.example" });
	const reply = await rs.getJson<Record<string, unknown>>("/v1/streams/x");
	assert.ok(reply.ok);
	assert.equal(reply.body.connection_id, "cin_x");
});

// The assistant surface keeps the stored connection ids its users saved. Only a handle the caller's own token names
// is turned back; any other handle is passed through exactly as the server sent it.
test("a handle in this token's map becomes its stored id everywhere; a handle outside the map is never translated", async () => {
	const fetchImpl = (() =>
		Promise.resolve(
			new Response(
				JSON.stringify({
					data: [
						{ id: "r1", instance_id: "inst_v1_mine", links: { self: "/v1/streams/x/records/r1?instance_id=inst_v1_mine" } },
						{ id: "r2", instance_id: "inst_v1_other", links: { self: "/v1/streams/x/records/r2?instance_id=inst_v1_other" } },
					],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			),
		)) as unknown as typeof fetch;
	const rs = new RsClient({
		accessToken: "t",
		fetch: fetchImpl,
		providerUrl: "https://rs.example",
		storedIdByHandle: new Map([["inst_v1_mine", "cin_mine"]]),
	});
	const reply = await rs.getJson<{ data: Record<string, unknown>[] }>("/v1/streams/x/records");
	assert.ok(reply.ok);
	const [mine, other] = reply.body.data;
	assert.equal(mine?.instance_id, "cin_mine");
	assert.equal(mine?.connection_id, "cin_mine");
	assert.equal(mine?.connector_instance_id, "cin_mine");
	assert.match(JSON.stringify(mine), /instance_id=cin_mine/);
	assert.equal(other?.instance_id, "inst_v1_other", "a handle this token does not name is left as sent");
	assert.equal(JSON.stringify(other).includes("cin_"), false);
});

// Record content is the person's own. A field there named `instance_id`, or a string shaped like a handle, is served as stored.
test("the alias and the stored-id restore never touch a record's own content", async () => {
	const fetchImpl = (() =>
		Promise.resolve(
			new Response(
				JSON.stringify({
					data: [
						{
							id: "r1",
							object: "record",
							instance_id: "inst_v1_mine",
							data: { instance_id: "theirs", note: "inst_v1_mine", nested: { instance_id: "x" } },
						},
					],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			),
		)) as unknown as typeof fetch;
	const rs = new RsClient({
		accessToken: "t",
		fetch: fetchImpl,
		providerUrl: "https://rs.example",
		storedIdByHandle: new Map([["inst_v1_mine", "cin_mine"]]),
	});
	const reply = await rs.getJson<{ data: Record<string, unknown>[] }>("/v1/streams/x/records");
	assert.ok(reply.ok);
	const [row] = reply.body.data;
	assert.equal(row?.instance_id, "cin_mine");
	assert.equal(row?.connection_id, "cin_mine");
	assert.deepEqual(row?.data, { instance_id: "theirs", note: "inst_v1_mine", nested: { instance_id: "x" } });
});
