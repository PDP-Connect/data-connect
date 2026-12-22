// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import { declaredGrantedStreams } from "../server/manifest-read-authority.ts";
import { CLIENT_A, INTERNAL_A, makeFixture } from "./helpers/pairwise-rs-read-fixture.ts";

// The grant names top_artists (A) and coverage_diagnostics (B); the current
// connector manifest declares only A (B was dropped after the grant was
// issued). Schema must still list the connection with A, B must drop out,
// records on A stay readable, and records on B keep today's refusal.
test("schema lists a connection whose grant names a stream the manifest no longer declares", async (t) => {
	const fx = await makeFixture(t);
	const info = fx.introspection.get("pairwise-detail-client-token") as {
		authorization_details?: { streams?: Record<string, unknown>[] }[];
		pdpp_instance_bindings?: Record<string, unknown>[];
	};
	for (const detail of info.authorization_details ?? []) {
		detail.streams?.push({ fields: ["id"], required_fields: ["id"], instance_ids: [INTERNAL_A], name: "coverage_diagnostics" });
	}
	info.pdpp_instance_bindings?.push({
		instance_id: CLIENT_A,
		rs_instance: INTERNAL_A,
		source_id: "https://sources.example/records/pairwise-detail-fixture",
		stream: "coverage_diagnostics",
	});

	const schema = await fx.client("/v1/schema");
	assert.equal(schema.status, 200, schema.text);
	assert.match(schema.text, /top_artists/);
	assert.doesNotMatch(schema.text, /coverage_diagnostics/);

	const byConnection = await fx.client(`/v1/schema?connection_id=${CLIENT_A}`);
	assert.equal(byConnection.status, 200, byConnection.text);
	assert.match(byConnection.text, /top_artists/);
	assert.doesNotMatch(byConnection.text, /coverage_diagnostics/);

	const recordsA = await fx.client("/v1/streams/top_artists/records");
	assert.equal(recordsA.status, 200, recordsA.text);

	const recordsB = await fx.client("/v1/streams/coverage_diagnostics/records");
	assert.notEqual(recordsB.status, 200, recordsB.text);
	assert.match(recordsB.text, /stream_not_declared|not declared/);

	const streams = await fx.client("/v1/streams");
	assert.equal(streams.status, 200, streams.text);
	assert.match(streams.text, /top_artists/);
	assert.doesNotMatch(streams.text, /coverage_diagnostics/);

	const searchA = await fx.client("/v1/search?q=artist&streams=top_artists");
	assert.equal(searchA.status, 200, searchA.text);

	const searchAll = await fx.client("/v1/search?q=artist");
	assert.equal(searchAll.status, 200, searchAll.text);

	const searchB = await fx.client("/v1/search?q=artist&streams=coverage_diagnostics");
	assert.equal(searchB.status, 404, searchB.text);
	assert.match(searchB.text, /stream_not_declared/);

	const semanticB = await fx.client("/v1/search/semantic?q=artist&streams=coverage_diagnostics");
	assert.equal(semanticB.status, 404, semanticB.text);
	assert.match(semanticB.text, /stream_not_declared/);
});

// A grant whose only granted stream the manifest dropped keeps the closed refusal on every surface: an empty
// connection would read as "no data" rather than "this grant no longer matches the connector".
test("a grant with no declared stream left is refused, not shown empty", async (t) => {
	const fx = await makeFixture(t);
	const info = fx.introspection.get("pairwise-detail-client-token") as {
		authorization_details?: { streams?: Record<string, unknown>[] }[];
		pdpp_instance_bindings?: Record<string, unknown>[];
	};
	for (const detail of info.authorization_details ?? []) {
		detail.streams = [{ fields: ["id"], required_fields: ["id"], instance_ids: [INTERNAL_A], name: "coverage_diagnostics" }];
	}
	info.pdpp_instance_bindings = (info.pdpp_instance_bindings ?? [])
		.filter((binding) => binding.stream === "top_artists" && binding.rs_instance === INTERNAL_A)
		.map((binding) => ({ ...binding, stream: "coverage_diagnostics" }));
	for (const path of [`/v1/schema?connection_id=${CLIENT_A}`, "/v1/streams", "/v1/search?q=artist"]) {
		// biome-ignore lint/performance/noAwaitInLoops: one request per surface, in order.
		const response = await fx.client(path);
		assert.equal(response.status, 404, `${path}: ${response.text}`);
		assert.match(response.text, /stream_not_declared/, path);
	}
});

test("a granted stream the manifest dropped is left out; a grant with none left is still refused", () => {
	const manifest = { streams: [{ name: "top_artists" }] };
	const grant = { streams: [{ name: "top_artists" }, { name: "coverage_diagnostics" }] };
	assert.deepEqual(declaredGrantedStreams(manifest, grant, null), [{ name: "top_artists" }]);
	assert.throws(() => declaredGrantedStreams(manifest, grant, ["coverage_diagnostics"]), /coverage_diagnostics/);
	assert.throws(
		() => declaredGrantedStreams(manifest, { streams: [{ name: "coverage_diagnostics" }] }, null),
		/coverage_diagnostics/
	);
	assert.throws(() => declaredGrantedStreams(null, grant, null), /current manifest is required/);
	assert.deepEqual(declaredGrantedStreams(null, { streams: [] }, null), []);
	assert.deepEqual(declaredGrantedStreams(undefined, null, ["top_artists"]), []);
	assert.deepEqual(declaredGrantedStreams(manifest, grant, ["unrelated"]), [{ name: "top_artists" }]);
});
