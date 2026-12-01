// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { cachedWeightBytes, weightsDiskNames } from "./storage-names.ts";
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
		assert.equal(await cachedWeightBytes(entry, hash), bytes.length);
	});
	await withFiles({ [name]: file("old model"), [`${name}.done`]: file("") }, async () => {
		assert.equal(await cachedWeightBytes(entry, hash), 0);
	});
});

test("a partial with a stale or unusable version is not credited", async () => {
	await withFiles({ [name]: file(bytes), [`${name}.etag`]: file("old version") }, async () => {
		assert.equal(await cachedWeightBytes(entry, hash), 0);
	});
});

test("a read error is reported", async () => {
	await withFiles({ [name]: new Error("read failed") }, async () => {
		await assert.rejects(cachedWeightBytes(entry, hash), /read failed/);
	});
	await withFiles({ [name]: file(bytes), [`${name}.done`]: file("") }, async () => {
		await assert.rejects(cachedWeightBytes(entry, async () => { throw new DOMException("gone", "NotFoundError"); }), /gone/);
	});
});
