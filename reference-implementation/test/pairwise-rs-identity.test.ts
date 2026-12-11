// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { pairwiseClientReadMap, pairwiseOwnerReadMap } from "../server/pairwise-rs-identity.ts";

test("an owner map holds one handle per stored instance and refuses a binding with a stream", () => {
	const map = pairwiseOwnerReadMap({
		pdpp_instance_bindings: [
			{ instance_id: "public-a", rs_instance: "cin_a", source_id: "source-a" },
			{ instance_id: "public-b", rs_instance: "cin_b", source_id: "source-a" },
		],
	});
	assert.equal(map.byInternalId.get("cin_a"), "public-a");
	assert.equal(map.byHandle.get("public-b"), "cin_b");
	assert.throws(() =>
		pairwiseOwnerReadMap({
			pdpp_instance_bindings: [
				{ instance_id: "public-a", rs_instance: "cin_a", source_id: "source-a", stream: "items" },
			],
		}),
	);
});

test("client read map rejects a binding whose source is not the grant's, even for an instance nobody selected", () => {
	const token = {
		client_id: "client-a",
		subject_id: "owner-a",
		grant: {
			source: { id: "source-a" },
			streams: [{ instance_ids: ["cin_a", "cin_b"], name: "items" }],
		},
		pdpp_instance_bindings: [
			{
				instance_id: "public-a",
				rs_instance: "cin_a",
				source_id: "source-a",
				stream: "items",
			},
			{
				instance_id: "public-b",
				rs_instance: "cin_b",
				source_id: "source-wrong",
				stream: "items",
			},
		],
	};
	assert.throws(() => pairwiseClientReadMap(token, "source-a", "items"));
});

// The handle is per app, subject, instance and source, not per grant: it is unlinkable across apps, and two
// grants from one app to one source agree on it.
function clientToken(instanceIds: string[], bindings: string[]) {
	return {
		client_id: "client-a",
		grant: { source: { id: "source-a" }, streams: [{ instance_ids: instanceIds, name: "items" }] },
		pdpp_instance_bindings: bindings.map((id) => ({
			instance_id: `public-${id}`,
			rs_instance: `cin_${id}`,
			source_id: "source-a",
			stream: "items",
		})),
		subject_id: "owner-a",
	};
}

test("two overlapping grants of one app with different scope give the same handle for the shared instance", () => {
	const narrow = pairwiseClientReadMap(clientToken(["cin_a"], ["a"]), "source-a", "items");
	const wide = pairwiseClientReadMap(clientToken(["cin_a", "cin_b"], ["a", "b"]), "source-a", "items");
	assert.equal(narrow.byInternalId.get("cin_a"), "public-a");
	assert.equal(wide.byInternalId.get("cin_a"), narrow.byInternalId.get("cin_a"));
	assert.equal(wide.byInternalId.get("cin_b"), "public-b");
	assert.equal(narrow.byInternalId.has("cin_b"), false);
});

