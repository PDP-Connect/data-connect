// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Model, ModelSettings } from "./harness/types.ts";

/** What Ask can answer with on this device right now. */
export type AskModelState =
	| { status: "none" }
	| { progress: number; status: "loading" }
	| { model: Model; settings: ModelSettings; status: "ready" };

/**
 * The seam between the Ask page and the on-device model. The engine slice
 * supplies the real provider (download, load, choice); until then there is
 * none, and the page says so instead of answering. `getModel` runs on every
 * render of the page and must return the same object until something changes:
 * a new model or settings object starts a new conversation.
 */
export interface AskModelProvider {
	getModel(): AskModelState;
}

const none: AskModelState = { status: "none" };

export const noModelProvider: AskModelProvider = { getModel: () => none };
