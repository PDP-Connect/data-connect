// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="webworker" />
import { WebGLLMWorkerHandler } from "webgllm";

/** The engine runs here, never on the page's thread. */
const handler = new WebGLLMWorkerHandler();
self.onmessage = (event) => handler.onmessage(event);
