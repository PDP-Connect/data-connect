// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Sha256, sha256OfStream } from "./sha256.ts";

const reference = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

test("matches Node's SHA-256 at every padding boundary", () => {
	for (const length of [
		0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000,
	]) {
		const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + 7) & 0xff);
		const hash = new Sha256();
		hash.update(bytes);
		assert.equal(hash.digestHex(), reference(bytes), `length ${length}`);
	}
});

test("gives the same hash however the bytes are split", () => {
	const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 13) & 0xff);
	const hash = new Sha256();
	for (let at = 0; at < bytes.length; at += 777) {
		hash.update(bytes.subarray(at, at + 777));
	}
	assert.equal(hash.digestHex(), reference(bytes));
});

test("hashes a stream and reports progress", async () => {
	const bytes = Uint8Array.from({ length: 3000 }, (_, i) => i & 0xff);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.subarray(0, 1000));
			controller.enqueue(bytes.subarray(1000));
			controller.close();
		},
	});
	const seen: number[] = [];
	const result = await sha256OfStream(stream, (n) => seen.push(n));
	assert.deepEqual(seen, [1000, 3000]);
	assert.deepEqual(result, { bytes: 3000, sha256: reference(bytes) });
});

test("stops hashing when the signal aborts", async () => {
	const controller = new AbortController();
	const stream = new ReadableStream<Uint8Array>({
		pull(c) {
			c.enqueue(new Uint8Array(10));
			controller.abort();
		},
	});
	await assert.rejects(sha256OfStream(stream, undefined, controller.signal), {
		name: "AbortError",
	});
});
