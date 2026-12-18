// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { isSafeClientHandle, safeClientListError, sanitizeErrorBody } from "../server/pairwise-rs-list.ts";

const stored = "cin_0123456789abcdef01234567";
const foreign = "cin_89abcdef0123456789abcdef";
const handles = new Map([[stored, "inst_v1_ownhandle"]]);

test("client error builder translates stored ids, drops foreign entries, keeps typed members", () => {
	const body = sanitizeErrorBody(
		{
			error: {
				code: "ECONNRESET",
				message: "upstream failed",
				param: "filter.amount",
				retry_with: "connection_id-2",
				resource_metadata: "https://example.test/.well-known/oauth-protected-resource",
				next_step: "reauthorize",
				connector_id: "spotify",
				active_run_id: "run_123",
				recovery_admission_reason: "cooldown",
				next_eligible_at: "2026-12-18T12:00:00Z",
				pending_pressure_gap_count: 3,
				trace_id: "trace_123",
				available_connections: [
					{ connection_id: stored, display_name: "Mine", connector_key: "spotify" },
					{ connection_id: foreign, display_name: "Foreign", connector_key: "spotify" },
				],
			},
		},
		[stored, foreign],
		handles,
	) as { error: Record<string, unknown> };
	assert.equal(body.error.code, "ECONNRESET");
	assert.equal(body.error.param, "filter.amount");
	assert.equal(body.error.retry_with, "connection_id-2");
	assert.equal(body.error.resource_metadata, "https://example.test/.well-known/oauth-protected-resource");
	assert.equal(body.error.next_step, "reauthorize");
	assert.equal(body.error.connector_id, "spotify");
	assert.equal(body.error.active_run_id, "run_123");
	assert.equal(body.error.pending_pressure_gap_count, 3);
	assert.deepEqual(body.error.available_connections, [
		{ connection_id: "inst_v1_ownhandle", connector_key: "spotify", display_name: "Mine" },
	]);
	assert.ok(!JSON.stringify(body).includes(stored));
	assert.ok(!JSON.stringify(body).includes(foreign));
});

test("case-variant and inst_v1_cin_ stored shapes are refused", () => {
	assert.equal(isSafeClientHandle(`inst_v1_${foreign}`, [stored]), false);
	for (const message of [`failed ${foreign.toUpperCase()}`, `failed CIN_89ABCDEF0123456789ABCDEF`, `failed ${encodeURIComponent(foreign.toUpperCase())}`]) {
		const body = sanitizeErrorBody({ error: { code: "api_error", message } }, [stored], handles) as {
			error: { message: string };
		};
		assert.equal(body.error.message, "The request could not be completed");
	}
});

test("safeClientListError always rebuilds and checks unchecked members", () => {
	const err = Object.assign(new Error("not installed"), {
		code: "connector_not_installed",
		connectorId: foreign,
		active_run_id: "run_9",
		trace_id: "trace_9",
		status: 404,
	});
	const out = safeClientListError(err, [stored, foreign], handles) as Record<string, unknown>;
	assert.notEqual(out, err);
	assert.equal(out.connector_id, undefined);
	assert.equal(out.connectorId, undefined);
	assert.equal(out.active_run_id, "run_9");
	assert.equal(out.trace_id, "trace_9");
	assert.equal(out.status, 404);
	const ok = safeClientListError(
		Object.assign(new Error("not installed"), { code: "connector_not_installed", connectorId: "spotify" }),
		[stored],
		handles,
	) as Record<string, unknown>;
	assert.equal(ok.connector_id, "spotify");
	assert.equal(ok.connectorId, "spotify");
});
