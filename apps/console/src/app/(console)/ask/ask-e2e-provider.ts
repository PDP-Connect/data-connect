// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createScriptedModel } from "@/lib/ask/harness/testing/scripted-model.ts";
import type { AskModelProvider } from "@/lib/ask/model-provider.ts";

/**
 * Browser-test seam, reached only from a build with `NEXT_PUBLIC_ASK_E2E=1`
 * (see ask-lazy.tsx). It answers every question the same way: one search, then
 * a short text from what came back.
 */
const model = createScriptedModel((input) => {
	const last = input.messages.at(-1);
	if (last?.role === "tool") {
		return { text: ["I found these in your records."] };
	}
	return {
		calls: [{ arguments: { query: "coffee filters" }, name: "search" }],
		text: ["Searching your records."],
	};
}).model;

const ready = {
	model,
	settings: { thinking: false },
	status: "ready",
} as const;

export const scriptedProvider: AskModelProvider = { getModel: () => ready };
