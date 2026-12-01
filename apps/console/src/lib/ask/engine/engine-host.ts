// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ChatClient } from "./engine-types.ts";

export interface TransferProgress {
	loaded: number;
	total: number;
}

/** The engine, as the model manager sees it. The real one is below; tests pass a fake. */
export interface EngineHost {
	chat: ChatClient;
	/** Ends the engine's worker: frees all its memory at once. */
	dispose(): void;
	/** Fetches the files into the browser's private storage. A stopped download keeps its bytes and the next one resumes. */
	download(
		ref: string,
		options: { onProgress: (p: TransferProgress) => void; signal: AbortSignal },
	): Promise<void>;
	isDownloaded(ref: string): Promise<boolean>;
	load(
		ref: string,
		options: { onProgress: (fraction: number) => void; signal: AbortSignal },
	): Promise<void>;
	/** Deletes the model's files and its saved prompt prefixes. */
	remove(ref: string): Promise<void>;
	/** Forgets the engine's memory of the conversation (not the weights). */
	resetConversation(): Promise<void>;
	unload(): Promise<void>;
}

/** The context the engine holds: the system prompt, the tool list and a few turns. */
const CONTEXT_LENGTH = 16_384;

/**
 * The engine over the real package. The package is imported when first needed,
 * so no other page pays for it, and the worker starts then too.
 */
export function createWebgllmHost(): EngineHost {
	let instance:
		| Promise<{ llm: import("webgllm").WebGLLM; worker: Worker }>
		| undefined;
	const start = () => {
		instance ??= import("webgllm").then(({ WebGLLM }) => {
			const worker = new Worker(
				new URL("./engine-worker.ts", import.meta.url),
				{ type: "module" },
			);
			return { llm: new WebGLLM({ worker }), worker };
		});
		return instance;
	};
	return {
		async chat(request, signal) {
			const { llm } = await start();
			return (await llm.chat.completions.create(request as never, {
				signal,
			})) as never;
		},
		dispose() {
			const current = instance;
			instance = undefined;
			current?.then(({ worker }) => worker.terminate());
		},
		async download(ref, { onProgress, signal }) {
			const { llm, worker } = await start();
			signal.throwIfAborted();
			worker.postMessage({ allowModelDownload: true });
			try {
				await llm.downloadModel(ref, {
					onProgress: (p) =>
						onProgress({ loaded: p.loadedBytes ?? 0, total: p.totalBytes ?? 0 }),
					signal,
				});
			} finally {
				worker.postMessage({ allowModelDownload: false });
			}
		},
		async isDownloaded(ref) {
			const { llm } = await start();
			return llm.models.downloaded(ref);
		},
		async load(ref, { onProgress, signal }) {
			const { llm } = await start();
			// This storage-only lookup also restores the saved manifest in a fresh
			// engine, so resolving the model for load does not look it up online.
			if (!(await llm.models.downloaded(ref))) {
				throw new DOMException("A saved model file is missing.", "NotFoundError");
			}
			signal.throwIfAborted();
			await llm.loadModel(ref, {
				contextLength: CONTEXT_LENGTH,
				onProgress: (p) => onProgress(p.progress),
				signal,
			});
		},
		async remove(ref) {
			const { llm } = await start();
			await llm.models.delete(ref);
		},
		async resetConversation() {
			if (!instance) return;
			const { llm } = await instance;
			await llm.resetChat();
		},
		async unload() {
			if (!instance) return;
			const { llm } = await instance;
			await llm.unloadModel();
		},
	};
}
