// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeReply, redDrift, sameRefusal } from "./helpers/people/server-isolation.ts";

test("only the error's echoed id and request id are blanked", () => {
	const reply = (id: string, request: string) => ({
		status: 404,
		body: { error: { code: "not_found", message: `No connection ${id}`, request_id: request } },
	});
	assert.ok(sameRefusal(reply("b", "req1"), reply("unknown", "req2"), "b", "unknown"));
	assert.deepEqual(normalizeReply({ status: 200, body: { id: "b", updated_at: "today" } }, "b"), {
		status: 200, body: { id: "b", updated_at: "today" },
	});
});

test("status, error code, message, and shape differences each remain RED", () => {
	const baseline = { status: 404, body: { error: { code: "not_found", message: "Missing" } } };
	for (const different of [
		{ ...baseline, status: 403 },
		{ status: 404, body: { error: { code: "forbidden", message: "Missing" } } },
		{ status: 404, body: { error: { code: "not_found", message: "Exists" } } },
		{ status: 404, body: { error: { code: "not_found", message: "Missing", detail: null } } },
	]) assert.equal(sameRefusal(different, baseline, "b", "unknown"), false, JSON.stringify(different));
});

test("the route ratchet rejects new red and stale red in either direction", () => {
	assert.deepEqual(redDrift(["old"], ["new"]), { newRed: ["new"], noLongerRed: ["old"] });
	assert.deepEqual(redDrift(["same"], ["same"]), { newRed: [], noLongerRed: [] });
});
