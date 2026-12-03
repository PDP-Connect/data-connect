// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EngineModelProvider, ManagerSnapshot } from "@/lib/ask/engine/index.ts";
import { MODELS } from "@/lib/ask/engine/models.ts";
import { defaultSettings } from "@/lib/ask/engine/settings.ts";
import { createScriptedModel } from "@/lib/ask/harness/testing/scripted-model.ts";

/**
 * Browser-test seam, reached only from a build with `NEXT_PUBLIC_ASK_E2E=1`
 * (see ask-lazy.tsx). A provider whose model is always ready. A question that
 * starts with "broken", "stop" or "long" plays that story (a failed lookup, a
 * run that never ends, a run of six lookups); any other question gets one
 * search, then a short text from what came back.
 */
export function scriptedProvider(): EngineModelProvider {
	const search = (q: string) => ({ arguments: { q }, name: "search" });
	const model = createScriptedModel((input) => {
		const lastUser = input.messages.map((m) => m.role).lastIndexOf("user");
		const question = String(input.messages[lastUser]?.content ?? "");
		const done = input.messages.slice(lastUser).filter((m) => m.role === "tool").length;
		if (question.startsWith("stop")) {
			return {
				hang: true,
				reasoning: ["The person wants a list, so I will start by reading what is there. "],
				text: ["Let me look at the orders first, then"],
			};
		}
		if (question.startsWith("long")) {
			const topics = ["Proxmox", "backups", "Raspberry Pi", "Spotify", "tokens", "sync"];
			return done < topics.length
				? {
						calls: [search(topics[done] ?? "")],
						reasoning: [`Next I will look for ${topics[done]}. `],
						text: [`Step ${done + 1} of ${topics.length}.`],
					}
				: { text: ["Those six searches found related posts and comments."] };
		}
		if (question.startsWith("broken")) {
			if (done === 0) {
				return {
					calls: [{ arguments: { stream: "nope" }, name: "query_records" }],
					reasoning: ["I will list the records in the stream the person named. "],
					text: ["Listing the stream."],
				};
			}
			if (done === 1) {
				return {
					calls: [search("Proxmox")],
					reasoning: ["That stream does not exist, so I will search by word instead. "],
					text: ["That did not work; searching instead."],
				};
			}
			return { text: ["Proxmox comes up in these records."] };
		}
		if (done > 0) {
			return {
				reasoning: ["The search came back with records. ", "I can answer from them."],
				text: ["Proxmox comes up in these records."],
			};
		}
		return {
			calls: [search("Proxmox")],
			reasoning: [
				"The person asks about Proxmox. ",
				"A word search for the name is the quickest way to find where it comes up, so I will search first and read what comes back before I answer.",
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
		contextTokens: () => 16_384,
		conversationMemory: () => "standard",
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
