// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ModelEntry } from "./models.ts";

/**
 * Where the engine keeps a model's weights file in the browser's private file
 * storage. The engine owns the layout (it names `webgl-models`, a `.done`
 * marker per finished file, and two naming schemes); this mirrors it only to
 * find the file so it can be hashed. The real-engine run proves it still matches.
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
	return [
		safe(`${repo}@main/${entry.weightsFile}`),
		`${escapeName(repo)}@main~${escapeName(entry.weightsFile)}`,
	];
}
