// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { guardWeightsResume } from "./resume-download.ts";

const resume = {
	offset: 75,
	total: 100,
	url: "https://weights.test/model.gguf",
	version: '"v1"',
};
const engineRange = { "If-Range": resume.version, Range: "bytes=75-" };

test("the engine receives the actual response for the same version and range", async () => {
	const ranged = new Response("suffix", {
		headers: { "Content-Range": "bytes 75-99/100", ETag: resume.version },
		status: 206,
	});
	const fetch = guardWeightsResume(
		async (_input, init) => {
			assert.deepEqual(init?.headers, engineRange);
			return ranged;
		},
		resume,
		async () => assert.fail("A matching range needs no full-file estimate"),
	);
	assert.equal(await fetch(resume.url, { headers: engineRange }), ranged);
});

test("a changed version sends a full response to the engine only after checking the full budget", async () => {
	const actions: string[] = [];
	const whole = new Response("whole file", { headers: { ETag: '"v2"' } });
	const fetch = guardWeightsResume(
		async (_input, init) => {
			const range = new Headers(init?.headers).get("Range");
			actions.push(range ?? "full request");
			if (!range) return whole;
			return new Response("wrong suffix", {
				headers: { "Content-Range": "bytes 75-99/100", ETag: '"v2"' },
				status: 206,
			});
		},
		resume,
		async () => {
			actions.push("full budget");
			return 105;
		},
	);
	assert.equal(await fetch(resume.url, { headers: engineRange }), whole);
	assert.deepEqual(actions, ["bytes=75-", "full budget", "full request"]);
});

test("a prefix changed on disk cannot start a full request on the reduced budget", async () => {
	const fetch = guardWeightsResume(
		async () => assert.fail("A full request must wait for a full budget"),
		resume,
		async () => 26,
	);
	await assert.rejects(
		fetch(resume.url, { headers: { "If-Range": '"v2"', Range: "bytes=75-" } }),
		{ name: "QuotaExceededError" },
	);
});
