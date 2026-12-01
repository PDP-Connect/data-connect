// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="webworker" />
import type {
	DeviceRequest,
	DeviceResponse,
	GpuFacts,
} from "./device-protocol.ts";
import { sha256OfStream } from "./sha256.ts";
import { ENGINE_STORAGE_DIR } from "./storage-names.ts";

const post = (message: DeviceResponse) => self.postMessage(message);

/** Asks the same questions the engine's own worker asks, so the answer is what the engine will get. */
async function probe(): Promise<GpuFacts> {
	const facts: GpuFacts = { webgl2: false };
	const gpu = (
		self.navigator as {
			gpu?: {
				requestAdapter(
					o?: object,
				): Promise<{ info?: Record<string, string> } | null>;
			};
		}
	).gpu;
	if (gpu) {
		const adapter = await gpu
			.requestAdapter({ powerPreference: "high-performance" })
			.catch(() => null);
		facts.webgpuAdapter = adapter
			? {
					architecture: adapter.info?.architecture ?? "",
					description: adapter.info?.description ?? "",
					vendor: adapter.info?.vendor ?? "",
				}
			: null;
	}
	try {
		const gl = new OffscreenCanvas(1, 1).getContext("webgl2");
		facts.webgl2 = !!gl && !!gl.getExtension("EXT_color_buffer_float");
		const debug = gl?.getExtension("WEBGL_debug_renderer_info");
		if (gl && debug) {
			facts.webglRenderer = String(
				gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
			);
		}
	} catch {
		facts.webgl2 = false;
	}
	return facts;
}

/** Hashes the first of `fileNames` that the engine finished downloading. */
async function hashFirstFinished(fileNames: string[], id: number) {
	const root = await navigator.storage.getDirectory();
	const dir = await root.getDirectoryHandle(ENGINE_STORAGE_DIR);
	for (const name of fileNames) {
		const missing = (error: unknown) => {
			if (error instanceof DOMException && error.name === "NotFoundError") return null;
			throw error;
		};
		const finished = await dir.getFileHandle(`${name}.done`).catch(missing);
		const handle = finished
			? await dir.getFileHandle(name).catch(missing)
			: null;
		if (!handle) continue;
		const file = await handle.getFile();
		const result = await sha256OfStream(file.stream(), (bytes) =>
			post({ bytes, id, type: "hash-progress" }),
		);
		post({ ...result, id, type: "hashed" });
		return;
	}
	throw new Error("The downloaded file was not found on this device.");
}

self.onmessage = (event: MessageEvent<DeviceRequest>) => {
	const request = event.data;
	const run =
		request.type === "probe"
			? probe().then((facts) => post({ facts, id: request.id, type: "probed" }))
			: hashFirstFinished(request.fileNames, request.id);
	run.catch((error) =>
		post({
			id: request.id,
			message: error instanceof Error ? error.message : String(error),
			type: "failed",
		}),
	);
};
