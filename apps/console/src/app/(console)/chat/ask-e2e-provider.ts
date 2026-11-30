// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EngineModelProvider, ManagerSnapshot } from "@/lib/ask/engine/index.ts";
import { MODELS } from "@/lib/ask/engine/models.ts";
import { defaultSettings } from "@/lib/ask/engine/settings.ts";
import { createScriptedModel } from "@/lib/ask/harness/testing/scripted-model.ts";

/**
 * Browser-test seam, reached only from a build with `NEXT_PUBLIC_ASK_E2E=1`
 * (see ask-lazy.tsx). A provider whose model is always ready and answers every
 * question the same way: one search, then a short text from what came back.
 */
export function scriptedProvider(): EngineModelProvider {
	const model = createScriptedModel((input) => {
		const last = input.messages.at(-1);
		if (last?.role === "tool") {
			return {
				reasoning: ["The search came back with records. ", "I can answer from them."],
				text: ["I found these in your records."],
			};
		}
		return {
			calls: [{ arguments: { q: "coffee filters" }, name: "search" }],
			reasoning: [
				"The person asks about coffee filters. ",
				"A word search for the product name is the quickest way to find the orders, so I will search first and read what comes back before I answer.",
			],
			text: ["Searching your records."],
		};
	}).model;
	const entry = MODELS[0];
	if (!entry) throw new Error("No models are listed.");
	const settings = defaultSettings(entry);
	const snapshot: ManagerSnapshot = {
		device: undefined,
		entries: MODELS,
		lastTurn: undefined,
		selectedId: entry.id,
		statuses: { [entry.id]: { kind: "ready", verified: true } },
	};
	const ready = { model, settings, status: "ready" } as const;
	return {
		addCustom: async () => undefined,
		cancel: () => undefined,
		download: async () => undefined,
		getModel: () => ready,
		getSettings: () => settings,
		getSnapshot: () => snapshot,
		load: async () => undefined,
		refresh: async () => undefined,
		release: async () => undefined,
		remove: async () => undefined,
		reset: async () => undefined,
		select: () => undefined,
		setSettings: () => undefined,
		subscribe: () => () => undefined,
	};
}
