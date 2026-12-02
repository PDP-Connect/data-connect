// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { GpuFacts } from "./device-protocol.ts";

export interface DeviceFacts extends GpuFacts {
	deviceMemoryGb?: number;
	mobile?: boolean;
	/** The shorter side of the screen in CSS pixels, when the browser says. */
	screenShortSidePx?: number;
	storageFreeBytes?: number;
	/** The device has a touch screen, when the browser says. */
	touch?: boolean;
}

/** What the engine will run on: its own rule (a WebGPU adapter, else WebGL 2), then whether that is a real GPU. */
export type Backend = "webgpu" | "webgl2-gpu" | "cpu" | "none";

export type Verdict = "should-run" | "may-be-slow" | "will-not-run";

export interface DeviceReport {
	backend: Backend;
	/** One plain line for the settings: what the model will run on. */
	reason: string;
	verdict: Verdict;
}

const SOFTWARE =
	/swiftshader|llvmpipe|softpipe|software|basic render|lavapipe/i;

export function chooseBackend(facts: DeviceFacts): Backend {
	const adapter = facts.webgpuAdapter;
	if (adapter) {
		const text = `${adapter.architecture} ${adapter.description} ${adapter.vendor}`;
		return SOFTWARE.test(text) ? "cpu" : "webgpu";
	}
	if (!facts.webgl2) return "none";
	return SOFTWARE.test(facts.webglRenderer ?? "") ? "cpu" : "webgl2-gpu";
}

/** What the page's own check read about the graphics the model runs on, in words for the Details line. "unknown" until the check has run. */
export function runsOn(facts: DeviceFacts | undefined): string {
	if (!facts) return "unknown";
	switch (chooseBackend(facts)) {
		case "none":
			return "no graphics available";
		case "cpu":
			return "software rendering (no graphics card)";
		case "webgpu": {
			const a = facts.webgpuAdapter;
			const name = a?.description || a?.architecture || a?.vendor;
			return `WebGPU · ${name || "name hidden by the browser"}`;
		}
		default:
			return `WebGL 2 · ${facts.webglRenderer || "name hidden by the browser"}`;
	}
}

/** Budget the remaining download, including 5% working space. */
export function storageShortfall(
	free: number | undefined,
	remaining: number,
): string | undefined {
	if (free === undefined || remaining <= 0) return undefined;
	const missing = Math.ceil(remaining * 1.05) - Math.max(0, free);
	if (missing <= 0) return undefined;
	return `This browser estimates the download needs ${Math.ceil(missing / 1e6)} MB more space, including working space. Free that space and try again.`;
}

/** Free bytes this browser will let the site store, if it says. */
export async function freeStorageBytes(): Promise<number | undefined> {
	const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
	return estimate?.quota === undefined || estimate.usage === undefined
		? undefined
		: Math.max(0, estimate.quota - estimate.usage);
}

export function assessDevice(
	facts: DeviceFacts,
	remainingBytes: number,
): DeviceReport {
	const backend = chooseBackend(facts);
	const report = (verdict: Verdict, reason: string): DeviceReport => ({
		backend,
		reason,
		verdict,
	});

	if (backend === "none") {
		return report(
			"will-not-run",
			"This browser cannot run the model: it has no WebGL 2 with float textures.",
		);
	}
	const shortfall = storageShortfall(facts.storageFreeBytes, remainingBytes);
	if (shortfall) return report("will-not-run", shortfall);
	if (backend === "cpu") {
		return report(
			"will-not-run",
			"Only software rendering is available here, so the model would run on the processor and take minutes per answer.",
		);
	}
	if (facts.deviceMemoryGb !== undefined && facts.deviceMemoryGb < 4) {
		return report(
			"may-be-slow",
			`This device reports ${facts.deviceMemoryGb} GB of memory, which may not be enough to hold the model.`,
		);
	}
	if (facts.mobile) {
		return report(
			"may-be-slow",
			"Phone speeds have not been measured yet; expect slower answers than on a computer.",
		);
	}
	if (backend === "webgl2-gpu") {
		return report(
			"should-run",
			"Runs on this device's graphics card (WebGL 2, no WebGPU).",
		);
	}
	return report("should-run", "Runs on this device's graphics card (WebGPU).");
}
