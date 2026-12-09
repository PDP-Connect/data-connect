// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
	EngineModelProvider,
	ManagerSnapshot,
	ModelStatus,
} from "../../lib/ask/engine/index.ts";
import { MODELS } from "../../lib/ask/engine/models.ts";
import { defaultSettings } from "../../lib/ask/engine/settings.ts";
import { AskModelSettings } from "./ask-model-settings.tsx";

// The shared input is built outside the console tsconfig.
Object.assign(globalThis, { React });
const { createElement } = React;

function provider(
	status: ModelStatus,
	extra: Partial<ManagerSnapshot> = {},
): EngineModelProvider {
	const [first] = MODELS;
	assert.ok(first);
	const snap: ManagerSnapshot = {
		device: undefined,
		entries: MODELS,
		lastTurn: undefined,
		selectedId: first.id,
		statuses: { [first.id]: status },
		...extra,
	};
	const none = async () => {};
	return {
		addCustom: none,
		cancel: () => {},
		contextTokens: () => 16_384,
		conversationMemory: () => "standard",
		download: none,
		getModel: () => ({ status: "none" }),
		getSettings: (id) =>
			defaultSettings(MODELS.find((m) => m.id === id) ?? first),
		getSnapshot: () => snap,
		load: none,
		refresh: none,
		release: none,
		remove: none,
		reset: none,
		select: () => {},
		setSettings: () => {},
		subscribe: () => () => {},
	};
}

const render = (
	p: EngineModelProvider,
	counts?: { full: number; short: number },
) =>
	renderToStaticMarkup(
		createElement(AskModelSettings, {
			provider: p,
			...(counts ? { toolTokenCounts: counts } : {}),
		}),
	);

test("before a download it shows the size and a button, and starts nothing", () => {
	let started = 0;
	const p = {
		...provider({ kind: "absent" }),
		download: async () => void started++,
	};
	const html = render(p);
	assert.match(html, /Download \(1 GB\)/);
	assert.match(html, /Nothing downloads until you tap/);
	assert.equal(started, 0);
});

test("a download shows percent, bytes and a cancel button", () => {
	const html = render(
		provider({ kind: "downloading", loaded: 500, total: 1000 }),
	);
	assert.match(html, /Downloading: 50% \(0\.00 GB of 1 GB\)/);
	assert.match(html, /Cancel/);
});

test("the tool modes show their token counts when given, and not otherwise", () => {
	assert.match(
		render(provider({ kind: "absent" }), { full: 4670, short: 695 }),
		/4,670 tokens[\s\S]*695 tokens/,
	);
	assert.doesNotMatch(render(provider({ kind: "absent" })), /\d tokens\)/);
});

test("the device line gives the verdict and the reason, once", () => {
	const html = render(
		provider(
			{ kind: "absent" },
			{
				device: {
					facts: {} as never,
					report: {
						backend: "cpu",
						reason: "No graphics chip is available to the browser.",
						verdict: "will-not-run",
					},
				},
			},
		),
	);
	assert.match(html, /Will not run here\.<\/span> No graphics chip/);
	assert.doesNotMatch(html, /Runs on: CPU/);
});

test("a model without a checksum is labelled unverified; every control is at least 44px tall", () => {
	const html = render(provider({ kind: "on-device", verified: false }));
	assert.match(html, /Not checked against a published checksum/);
	assert.doesNotMatch(html, /<button(?![^>]*min-h-11)/);
});

test("one model shows its name and size, not a list; the address box says which files work", () => {
	const html = render(provider({ kind: "absent" }));
	assert.doesNotMatch(html, /type="radio" [^>]*name="ask-model"/);
	assert.match(html, /Liquid LFM3 1\.7B/);
	assert.match(html, /1 GB/);
	assert.match(html, /LFM2, LFM3 and Qwen 3\.5 family files/);
	assert.match(html, /tokenizer\s+files in the same folder/);
});

test("the conversation memory setting sits right after thinking, outside Sampling, with a line for each choice and what longer costs", () => {
	const html = render({
		...provider({ kind: "ready", verified: true }),
		conversationMemory: () => "long",
	});
	const memory = html.indexOf("Conversation memory");
	assert.ok(html.indexOf("think before it answers") < memory);
	assert.ok(memory < html.indexOf("Tool descriptions"));
	assert.ok(memory < html.indexOf("Sampling"));
	assert.match(
		html,
		/Standard<span class="rr-g-second block">About 8 pages of conversation\. Best on a phone\.<\/span>/,
	);
	assert.match(
		html,
		/Long<span class="rr-g-second block">About four times as much\.<\/span>/,
	);
	assert.match(
		html,
		/Longest<span class="rr-g-second block">About ten times as much\. Slowest to start on a long chat\.<\/span>/,
	);
	assert.match(html, /name="ask-conversation-memory" checked=""\/><span>Long</);
	assert.match(
		html,
		/Longer memory keeps more of the conversation but long chats take longer to start answering\./,
	);
	assert.doesNotMatch(html, /16,?384|32,?768|65,?536/);
});

test("while the model loads again for a new memory length, the page says so", () => {
	const html = render(provider({ kind: "loading", progress: 0.2 }));
	assert.match(html, /Loading the model again with the new memory/);
	assert.doesNotMatch(
		render(provider({ kind: "ready", verified: true })),
		/Loading the model again/,
	);
});
