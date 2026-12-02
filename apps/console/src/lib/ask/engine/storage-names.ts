// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ModelEntry } from "./models.ts";
import { matchesWeightsRange, type WeightResume } from "./resume-download.ts";

/**
 * Where the engine keeps a model's weights file in the browser's private file
 * storage. The engine owns the layout (it names `webgl-models`, a `.done`
 * marker per finished file, and two naming schemes); this mirrors it only to
 * read the cached weights, including the `.etag` marker for an unfinished file.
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
export function weightsDiskNames(entry: ModelEntry): [string, ...string[]] {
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

type SavedWeights =
	| { kind: "complete"; name: string; size: number }
	| { kind: "partial"; size: number; version: string };

async function* savedWeights(entry: ModelEntry): AsyncGenerator<SavedWeights> {
	const root = await navigator.storage.getDirectory();
	let dir: FileSystemDirectoryHandle;
	try {
		dir = await root.getDirectoryHandle(ENGINE_STORAGE_DIR);
	} catch (error) {
		if (error instanceof DOMException && error.name === "NotFoundError") return;
		throw error;
	}
	const names = weightsDiskNames(entry);
	for (const name of names) {
		const weights = await storedFile(dir, name);
		if (!weights?.size) continue;
		if (await storedFile(dir, `${name}.done`)) {
			yield { kind: "complete", name, size: weights.size };
			continue;
		}
		// The downloader resumes only its current disk name (the first one).
		if (name !== names[0] || weights.size >= entry.sizeBytes) continue;
		const version = await (await storedFile(dir, `${name}.etag`))?.text();
		if (version) yield { kind: "partial", size: weights.size, version };
	}
}

/** Bytes on disk for the paused display. The download checks whether it can reuse them. */
export async function savedWeightBytes(entry: ModelEntry): Promise<number> {
	for await (const weights of savedWeights(entry)) return weights.size;
	return 0;
}

/** Credit complete weights by hash and a partial prefix by the downloader's range contract. */
export async function checkedWeightCredit(
	entry: ModelEntry,
	hash: (name: string, size: number) => Promise<{ bytes: number; sha256: string }>,
	signal?: AbortSignal,
): Promise<{ bytes: number; resume?: WeightResume }> {
	for await (const weights of savedWeights(entry)) {
		signal?.throwIfAborted();
		if (weights.kind === "complete") {
			if (!entry.sha256) continue;
			const result = await hash(weights.name, weights.size);
			if (result.sha256 === entry.sha256 && result.bytes === weights.size) {
				return { bytes: result.bytes };
			}
		} else {
			const resume = await checkResume(entry, weights, signal);
			if (resume) return { bytes: resume.offset, resume };
		}
	}
	return { bytes: 0 };
}

async function checkResume(
	entry: ModelEntry,
	{ size, version }: Extract<SavedWeights, { kind: "partial" }>,
	signal?: AbortSignal,
) {
	// A strong ETag identifies the bytes, even when a different revision has the same length.
	if (!/^"[^"]*"$/.test(version)) return undefined;
	const url = entry.engineModel.startsWith("https://")
		? entry.engineModel
		: `https://huggingface.co/${entry.engineModel}/resolve/main/${entry.weightsFile}`;
	const response = await fetch(url, {
		headers: { "If-Range": version, Range: `bytes=${size}-` },
		referrerPolicy: "no-referrer",
		signal,
	});
	await response.body?.cancel();
	const resume = { offset: size, total: entry.sizeBytes, url, version };
	return matchesWeightsRange(response, resume, size) ? resume : undefined;
}

async function storedFile(dir: FileSystemDirectoryHandle, name: string) {
	try {
		return await (await dir.getFileHandle(name)).getFile();
	} catch (error) {
		if (error instanceof DOMException && error.name === "NotFoundError") return undefined;
		throw error;
	}
}
