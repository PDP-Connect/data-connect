// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ModelEntry } from "./models.ts";

/**
 * Where the engine keeps a model's weights file in the browser's private file
 * storage. The engine owns the layout (it names `webgl-models`, a `.done`
 * marker per finished file, and two naming schemes); this mirrors it only to
 * read the cached weights' size and checksum. The real-engine run proves it still matches.
 */
export const ENGINE_STORAGE_DIR = "webgl-models";

const safe = (name: string) => name.replace(/[^\w.@-]+/g, "_");

export const escapeName = (text: string) =>
	[...new TextEncoder().encode(text)]
		.map((b) =>
			/[A-Za-z0-9-]/.test(String.fromCharCode(b))
				? String.fromCharCode(b)
				: `_${b.toString(16).padStart(2, "0")}`,
		)
		.join("");

/** The names the weights file can have: a catalog model's, or any other model's. */
export function weightsDiskNames(entry: ModelEntry): string[] {
	const isUrl = entry.engineModel.startsWith("https://");
	const repo = isUrl
		? entry.engineModel.slice(0, entry.engineModel.lastIndexOf("/"))
		: entry.engineModel;
	if (isUrl) {
		const path = entry.engineModel.slice(repo.length + 1);
		return [`${escapeName(repo)}@main~${escapeName(path)}`];
	}
	return [
		safe(`${repo}@main/${entry.weightsFile}`),
		`${escapeName(repo)}@main~${escapeName(entry.weightsFile)}`,
	];
}

/** Read metadata only. A complete file or a partial with a version can be reused. */
export async function cachedWeightBytes(entry: ModelEntry): Promise<number> {
	const root = await navigator.storage.getDirectory();
	try {
		const dir = await root.getDirectoryHandle(ENGINE_STORAGE_DIR);
		for (const name of weightsDiskNames(entry)) {
			const weights = await storedFile(dir, name);
			if (!weights) continue;
			if (
				(await storedFile(dir, `${name}.done`)) ||
				(await storedFile(dir, `${name}.etag`))?.size
			) {
				return weights.size;
			}
		}
		return 0;
	} catch (error) {
		if (error instanceof DOMException && error.name === "NotFoundError") return 0;
		throw error;
	}
}

async function storedFile(dir: FileSystemDirectoryHandle, name: string) {
	try {
		return await (await dir.getFileHandle(name)).getFile();
	} catch (error) {
		if (error instanceof DOMException && error.name === "NotFoundError") return undefined;
		throw error;
	}
}
