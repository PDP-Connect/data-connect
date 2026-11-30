// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { DeviceFacts } from "./device-check.ts";
import type {
	DeviceRequest,
	DeviceResponse,
	GpuFacts,
} from "./device-protocol.ts";

/** Reads the GPU and hashes stored files, in a small worker. The real one is below; tests pass a fake. */
export interface DeviceProbe {
	/** Hashes the first of `fileNames` that the engine finished downloading. */
	hashFile(
		fileNames: string[],
		onProgress: (bytes: number) => void,
		signal: AbortSignal,
	): Promise<{ bytes: number; sha256: string }>;
	probe(): Promise<DeviceFacts>;
}

async function browserFacts(): Promise<
	Pick<
		DeviceFacts,
		| "deviceMemoryGb"
		| "mobile"
		| "screenShortSidePx"
		| "storageFreeBytes"
		| "touch"
	>
> {
	const nav = navigator as Navigator & {
		deviceMemory?: number;
		userAgentData?: { mobile?: boolean };
	};
	const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
	return {
		...(nav.deviceMemory === undefined
			? {}
			: { deviceMemoryGb: nav.deviceMemory }),
		mobile:
			nav.userAgentData?.mobile ??
			/Android|iPhone|iPad|Mobile/i.test(nav.userAgent),
		...(typeof screen === "undefined" ||
		!(screen.width > 0 && screen.height > 0)
			? {}
			: { screenShortSidePx: Math.min(screen.width, screen.height) }),
		...(nav.maxTouchPoints === undefined
			? {}
			: { touch: nav.maxTouchPoints > 0 }),
		...(estimate?.quota === undefined || estimate.usage === undefined
			? {}
			: { storageFreeBytes: estimate.quota - estimate.usage }),
	};
}

export function createDeviceProbe(): DeviceProbe {
	let worker: Worker | undefined;
	let next = 1;
	const ask = <T extends DeviceResponse["type"]>(
		request: DeviceRequest extends infer R
			? R extends unknown
				? Omit<R, "id">
				: never
			: never,
		want: T,
		onProgress?: (bytes: number) => void,
		signal?: AbortSignal,
	) =>
		new Promise<Extract<DeviceResponse, { type: T }>>((resolve, reject) => {
			worker ??= new Worker(new URL("./device-worker.ts", import.meta.url), {
				type: "module",
			});
			const w = worker;
			const id = next++;
			const done = () => {
				w.removeEventListener("message", onMessage);
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				done();
				// The worker cannot be interrupted mid-read: end it, and the next call starts a fresh one.
				w.terminate();
				if (worker === w) worker = undefined;
				reject(new DOMException("Aborted", "AbortError"));
			};
			const onMessage = (event: MessageEvent<DeviceResponse>) => {
				const m = event.data;
				if (m.id !== id) return;
				if (m.type === "hash-progress") onProgress?.(m.bytes);
				else if (m.type === "failed") {
					done();
					reject(new Error(m.message));
				} else if (m.type === want) {
					done();
					resolve(m as Extract<DeviceResponse, { type: T }>);
				}
			};
			w.addEventListener("message", onMessage);
			signal?.addEventListener("abort", onAbort, { once: true });
			w.postMessage({ ...request, id });
		});
	return {
		async hashFile(fileNames, onProgress, signal) {
			const { bytes, sha256 } = await ask(
				{ fileNames, type: "hash" },
				"hashed",
				onProgress,
				signal,
			);
			return { bytes, sha256 };
		},
		async probe() {
			const [gpu, rest] = await Promise.all([
				ask({ type: "probe" }, "probed").then((r): GpuFacts => r.facts),
				browserFacts(),
			]);
			return { ...gpu, ...rest };
		},
	};
}
