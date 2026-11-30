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

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

export function assessDevice(
	facts: DeviceFacts,
	modelBytes: number,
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
	if (
		facts.storageFreeBytes !== undefined &&
		facts.storageFreeBytes < modelBytes * 1.05
	) {
		return report(
			"will-not-run",
			`The model needs about ${gb(modelBytes)} of storage and this browser allows ${gb(facts.storageFreeBytes)} more.`,
		);
	}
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
