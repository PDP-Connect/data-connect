// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="webworker" />
import { WebGLLMWorkerHandler } from "webgllm";

/** The engine runs here, never on the page's thread. */
const handler = new WebGLLMWorkerHandler();
// The engine can fetch a missing file during a load. Only an explicit download
// may use the network, even if another tab deletes a file after discovery.
const networkFetch = self.fetch.bind(self);
const cacheOnlyFetch: typeof fetch = () =>
	Promise.reject(new Error("A saved model file is missing. Download the model again."));
self.fetch = cacheOnlyFetch;
self.onmessage = (event) => {
	if (typeof event.data?.allowModelDownload === "boolean") {
		self.fetch = event.data.allowModelDownload ? networkFetch : cacheOnlyFetch;
	} else {
		handler.onmessage(event);
	}
};
