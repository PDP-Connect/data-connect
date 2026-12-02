// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { storageShortfall } from "./device-check.ts";

export interface WeightResume {
	offset: number;
	total: number;
	url: string;
	version: string;
}

export function matchesWeightsRange(
	response: Response,
	{ total, version }: WeightResume,
	offset: number,
): boolean {
	return response.status === 206 &&
		response.headers.get("ETag") === version &&
		response.headers.get("Content-Range") === `bytes ${offset}-${total - 1}/${total}`;
}

/**
 * The engine treats quota errors as terminal. This one means we stopped a
 * restart before any weights could be written under the reduced budget.
 */
export class ResumeShortfall extends DOMException {
	constructor(message: string) {
		super(message, "QuotaExceededError");
	}
}

/** Guards the engine's actual weights fetch, issued with its OPFS writer locked. */
export function guardWeightsResume(
	fetchFile: typeof fetch,
	resume: WeightResume,
	freeStorageBytes: () => Promise<number | undefined>,
): typeof fetch {
	let restarting = false;
	return async (input, init) => {
		if (input !== resume.url || restarting) return fetchFile(input, init);
		const headers = new Headers(init?.headers);
		const range = /^bytes=(\d+)-$/.exec(headers.get("Range") ?? "");
		const offset = Number(range?.[1]);
		const canAppend = headers.get("If-Range") === resume.version &&
			offset >= resume.offset && offset < resume.total;
		const response = canAppend ? await fetchFile(input, init) : undefined;
		if (response && matchesWeightsRange(response, resume, offset)) return response;
		if (response && !response.ok && response.status !== 416) return response;

		// The engine restarts on a 200. Require a fresh budget for the whole
		// file before letting that response reach the writer.
		const whole = response?.status === 200 ? response : undefined;
		if (response && !whole) await response.body?.cancel();
		const checkWholeBudget = async (file?: Response) => {
			const free = await freeStorageBytes();
			init?.signal?.throwIfAborted();
			const total = Math.max(resume.total, Number(file?.headers.get("Content-Length")) || 0);
			const shortfall = free === undefined
				? "Chat could not check whether there is enough space to restart the download. Try again."
				: storageShortfall(free, total);
			if (shortfall) {
				await file?.body?.cancel();
				throw new ResumeShortfall(shortfall);
			}
		};
		await checkWholeBudget(whole);
		if (whole) {
			restarting = true;
			return whole;
		}
		headers.delete("Range");
		headers.delete("If-Range");
		const fresh = await fetchFile(input, { ...init, headers });
		if (fresh.status === 200) {
			if (Number(fresh.headers.get("Content-Length")) > resume.total) {
				await checkWholeBudget(fresh);
			}
			restarting = true;
			return fresh;
		}
		if (!fresh.ok && fresh.status !== 416) return fresh;
		await fresh.body?.cancel();
		throw new Error("The model source did not send a complete file.");
	};
}
