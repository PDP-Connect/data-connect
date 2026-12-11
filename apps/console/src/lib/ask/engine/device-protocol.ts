// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Messages between the page and the small worker that reads the GPU and hashes files. */

export interface GpuFacts {
	/** `null`: the browser has WebGPU but gave no adapter. `undefined`: no WebGPU at all. */
	webgpuAdapter?: {
		architecture: string;
		description: string;
		vendor: string;
	} | null;
	webgl2: boolean;
	webglRenderer?: string;
}

export type DeviceRequest =
	| { id: number; type: "probe" }
	| { fileNames: string[]; id: number; type: "hash" };

export type DeviceResponse =
	| { facts: GpuFacts; id: number; type: "probed" }
	| { bytes: number; id: number; type: "hash-progress" }
	| { bytes: number; id: number; sha256: string; type: "hashed" }
	| { id: number; message: string; type: "failed" };
