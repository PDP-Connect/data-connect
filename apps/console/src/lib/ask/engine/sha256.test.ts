// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { sha256OfStream } from "./sha256.ts";

const reference = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

function streamOf(...chunks: Uint8Array[]) {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});
}

for (const length of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000]) {
	test(`matches Node's SHA-256 for ${length} bytes`, async () => {
		const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + 7) & 0xff);
		const result = await sha256OfStream(streamOf(bytes));
		assert.equal(result.sha256, reference(bytes));
	});
}

test("gives the same hash however the bytes are split", async () => {
	const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 13) & 0xff);
	const chunks: Uint8Array[] = [];
	for (let at = 0; at < bytes.length; at += 777) {
		chunks.push(bytes.subarray(at, at + 777));
	}
	const result = await sha256OfStream(streamOf(...chunks));
	assert.equal(result.sha256, reference(bytes));
});

test("hashes a stream and reports progress", async () => {
	const bytes = Uint8Array.from({ length: 3000 }, (_, i) => i & 0xff);
	const stream = streamOf(bytes.subarray(0, 1000), bytes.subarray(1000));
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

test("a failed read after progress rejects the partial digest", async () => {
	const failure = new Error("The stored file could not be read");
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(64));
		},
		pull(controller) {
			controller.error(failure);
		},
	});
	const progress: number[] = [];
	await assert.rejects(sha256OfStream(stream, (n) => progress.push(n)), failure);
	assert.deepEqual(progress, [64]);
	assert.equal(stream.locked, false);
});

test("an abort during the final read rejects the digest", async () => {
	const abort = new AbortController();
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			abort.abort();
			controller.close();
		},
	});
	await assert.rejects(sha256OfStream(stream, undefined, abort.signal), {
		name: "AbortError",
	});
});

test("verifies the same bytes when the browser disallows WebAssembly", async (t) => {
	const instantiate = t.mock.method(WebAssembly, "instantiate", () => {
		throw new WebAssembly.CompileError("Blocked by browser policy");
	});
	const bytes = Uint8Array.of(1, 2, 3);
	const result = await sha256OfStream(streamOf(bytes));
	assert.equal(instantiate.mock.callCount(), 1);
	assert.deepEqual(result, { bytes: 3, sha256: reference(bytes) });
});

test("hashes exactly the bytes in unaligned views of signed data", async () => {
	const signed = Int8Array.from({ length: 65_543 }, (_, i) => (i % 256) - 128);
	const bytes = new Uint8Array(signed.buffer, 1, signed.length - 3);
	const result = await sha256OfStream(streamOf(bytes.subarray(0, 17), bytes.subarray(17)));
	assert.deepEqual(result, { bytes: bytes.byteLength, sha256: reference(bytes) });
});
