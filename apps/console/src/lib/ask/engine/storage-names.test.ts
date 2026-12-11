// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { checkedWeightCredit, weightsDiskNames } from "./storage-names.ts";
import { MODELS } from "./models.ts";

const bytes = new TextEncoder().encode("current model");
const entry = { ...MODELS[0]!, sha256: createHash("sha256").update(bytes).digest("hex") };
const name = weightsDiskNames(entry)[0]!;

async function withFiles(files: Record<string, File | Error>, check: () => Promise<void>) {
	const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: { getDirectory: async () => ({
		getDirectoryHandle: async () => ({ getFileHandle: async (key: string) => {
			const value = files[key];
			if (!value) throw new DOMException("missing", "NotFoundError");
			if (value instanceof Error) throw value;
			return { getFile: async () => value };
		} }),
	}) } } });
	try { await check(); } finally {
		if (previous) Object.defineProperty(globalThis, "navigator", previous);
		else Reflect.deleteProperty(globalThis, "navigator");
	}
}
const hash = async (name: string) => {
	const root = await navigator.storage.getDirectory();
	const dir = await root.getDirectoryHandle("webgl-models");
	const value = await (await dir.getFileHandle(name)).getFile();
	const data = new Uint8Array(await value.arrayBuffer());
	return { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
};
const file = (value: BlobPart) => new File([value], "file");

test("only a complete file matching the pinned model is credited", async () => {
	await withFiles({ [name]: file(bytes), [`${name}.done`]: file("") }, async () => {
		assert.equal((await checkedWeightCredit(entry, hash)).bytes, bytes.length);
	});
	await withFiles({ [name]: file("old model"), [`${name}.done`]: file("") }, async () => {
		assert.equal((await checkedWeightCredit(entry, hash)).bytes, 0);
	});
});

test("a partial with a stale or unusable version is not credited", async () => {
	await withFiles({ [name]: file(bytes), [`${name}.etag`]: file("old version") }, async () => {
		assert.equal((await checkedWeightCredit(entry, hash)).bytes, 0);
	});
});

test("a partial gets no credit when the range starts elsewhere or the source changed", async (t) => {
	const version = '"current"';
	const partial = { ...entry, sizeBytes: 20 };
	const files = { [name]: file("prefix"), [`${name}.etag`]: file(version) };
	const wrongRanges = [
		{ status: 200, range: "bytes 6-19/20", etag: version },
		{ status: 206, range: "bytes 5-19/20", etag: version },
		{ status: 206, range: "bytes 6-20/21", etag: version },
		{ status: 206, range: "bytes 6-19/20", etag: '"different"' },
	];
	for (const { status, range, etag } of wrongRanges) {
		await t.test(`${status} ${range} ${etag}`, async (subtest) => {
			subtest.mock.method(globalThis, "fetch", async () =>
				new Response(null, { headers: { "Content-Range": range, ETag: etag }, status }),
			);
			await withFiles(files, async () => {
				assert.equal((await checkedWeightCredit(partial, hash)).bytes, 0);
			});
		});
	}
});

test("a stale finished candidate does not hide a matching one", async () => {
	const [, alternate] = weightsDiskNames(entry);
	assert.ok(alternate);
	await withFiles({
		[name]: file("old"),
		[`${name}.done`]: file(""),
		[alternate]: file(bytes),
		[`${alternate}.done`]: file(""),
	}, async () => {
		assert.equal((await checkedWeightCredit(entry, hash)).bytes, bytes.length);
	});
});

test("a read error is reported", async () => {
	await withFiles({ [name]: new Error("read failed") }, async () => {
		await assert.rejects(checkedWeightCredit(entry, hash), /read failed/);
	});
	await withFiles({ [name]: file(bytes), [`${name}.done`]: file("") }, async () => {
		await assert.rejects(checkedWeightCredit(entry, async () => { throw new DOMException("gone", "NotFoundError"); }), /gone/);
	});
});
