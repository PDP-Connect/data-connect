// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="webworker" />
import { WebGLLMWorkerHandler } from "webgllm";
import { freeStorageBytes } from "./device-check.ts";
import { guardWeightsResume, ResumeShortfall } from "./resume-download.ts";

/** The engine runs here, never on the page's thread. */
const handler = new WebGLLMWorkerHandler();
const networkFetch = self.fetch.bind(self);
const cacheOnlyFetch: typeof fetch = () => Promise.reject(new Error("A saved model file is missing. Download the model again."));
self.fetch = cacheOnlyFetch;
self.onmessage = (event) => {
	if (typeof event.data?.allowModelDownload === "boolean") {
		self.fetch = event.data.allowModelDownload ? networkFetch : cacheOnlyFetch;
		return;
	}
	if (event.data?.type === "ask-guard-resume") {
		const guarded = guardWeightsResume(self.fetch.bind(self), event.data.resume, freeStorageBytes);
		self.fetch = async (input, init) => {
			try {
				return await guarded(input, init);
			} catch (error) {
				if (error instanceof ResumeShortfall) {
					self.postMessage({ message: error.message, type: "ask-resume-shortfall" });
				}
				throw error;
			}
		};
		return;
	}
	handler.onmessage(event);
};
