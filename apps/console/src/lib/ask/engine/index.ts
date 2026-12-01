// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createDeviceProbe, freeStorageBytes } from "./device-client.ts";
import { createWebgllmHost } from "./engine-host.ts";
import type { EngineModelProvider } from "./model-manager.ts";
import { createModelManager } from "./model-manager.ts";
import { cachedWeightBytes } from "./storage-names.ts";
import { createSettingsStore } from "./settings.ts";

export type {
	AskModelState,
	EngineModelProvider,
	ManagerSnapshot,
	ModelStatus,
} from "./model-manager.ts";
export type { EngineSettings } from "./settings.ts";

/** The size a server reports for a file, across origins if it allows it; 0 means unknown. */
async function headSize(url: string): Promise<number> {
	try {
		const n = Number(
			(await fetch(url, { method: "HEAD" })).headers.get("content-length"),
		);
		return Number.isFinite(n) && n > 0 ? n : 0;
	} catch {
		return 0;
	}
}

/**
 * The on-device model for Ask, in the browser. Nothing starts until the page
 * calls `refresh()` (device check) or `load()`; the engine itself is imported
 * and started only when a model is loaded, downloaded or checked.
 */
export function createEngineModelProvider(): EngineModelProvider {
	const device = createDeviceProbe();
	return createModelManager({
		cachedWeightBytes: (entry) => cachedWeightBytes(entry, (name) =>
			device.hashFile([name], () => {}, new AbortController().signal)),
		device,
		fetchSize: headSize,
		freeStorageBytes,
		host: createWebgllmHost(),
		settings: createSettingsStore(localStorage),
	});
}

/**
 * Frees the engine's memory when the page has been hidden for `idleMs` and
 * returns what detaches it. The caller also calls `provider.release()` when the
 * page unmounts. A hidden page loads again on the next question.
 */
export function releaseWhenHiddenLong(
	provider: Pick<EngineModelProvider, "release">,
	idleMs = 5 * 60_000,
	env: {
		document: Pick<
			Document,
			"addEventListener" | "removeEventListener" | "visibilityState"
		>;
		setTimeout: (fn: () => void, ms: number) => unknown;
		clearTimeout: (handle: unknown) => void;
	} = {
		clearTimeout: (h) => clearTimeout(h as number),
		document,
		setTimeout: (fn, ms) => setTimeout(fn, ms),
	},
): () => void {
	let timer: unknown;
	const onChange = () => {
		if (env.document.visibilityState === "hidden") {
			timer ??= env.setTimeout(() => void provider.release(), idleMs);
		} else if (timer !== undefined) {
			env.clearTimeout(timer);
			timer = undefined;
		}
	};
	env.document.addEventListener("visibilitychange", onChange);
	return () => {
		env.document.removeEventListener("visibilitychange", onChange);
		if (timer !== undefined) env.clearTimeout(timer);
	};
}
