// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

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
		detail.streams?.push({ fields: ["id"], instance_ids: [INTERNAL_A], name: "coverage_diagnostics" });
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
});
