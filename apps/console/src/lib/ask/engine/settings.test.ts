// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { customModelEntry, MODELS } from "./models.ts";
import {
	CONVERSATION_MEMORY_TOKENS,
	createSettingsStore,
	defaultConversationMemory,
	defaultSettings,
	SETTINGS_KEY,
} from "./settings.ts";

const fakeStorage = (initial?: string) => {
	const map = new Map<string, string>(initial ? [[SETTINGS_KEY, initial]] : []);
	return {
		getItem: (k: string) => map.get(k) ?? null,
		map,
		setItem: (k: string, v: string) => void map.set(k, v),
	};
};
const [stock] = MODELS as [(typeof MODELS)[number]];
/** A second model, with thinking off by default, standing in for a model another build may list. */
const other = customModelEntry("https://models.test/o/m/resolve/main/Other-Q4.gguf", undefined);

test("the stock model starts with short tool descriptions and custom models keep full descriptions", () => {
	const s = createSettingsStore(fakeStorage()).get(stock);
	assert.deepEqual(s, defaultSettings(stock));
	assert.equal(s.toolDescriptionMode, "short");
	assert.equal(defaultSettings(other).toolDescriptionMode, "full");
	assert.equal(s.temperature, 0.1);
	assert.equal(s.topK, 50);
	assert.equal(s.repeatPenalty, 1.1);
});

test("a change is kept per model and survives a reload", () => {
	const storage = fakeStorage();
	createSettingsStore(storage).set(other, { thinking: true, temperature: 0.7 });
	createSettingsStore(storage).set(stock, { toolDescriptionMode: "full" });
	const again = createSettingsStore(storage);
	assert.equal(again.get(other).thinking, true);
	assert.equal(again.get(other).temperature, 0.7);
	assert.equal(again.get(stock).temperature, 0.1);
	assert.equal(again.get(stock).toolDescriptionMode, "full");
});

test("only differences from the default are stored", () => {
	const storage = fakeStorage();
	const store = createSettingsStore(storage);
	store.set(stock, { thinking: false });
	store.set(stock, { thinking: true });
	assert.deepEqual(
		JSON.parse(storage.map.get(SETTINGS_KEY) ?? "{}").models[stock.id],
		{},
	);
});

test("undefined puts a field back to its default", () => {
	const store = createSettingsStore(fakeStorage());
	store.set(stock, { maxTokens: 512 });
	store.set(stock, { maxTokens: undefined });
	assert.equal(store.get(stock).maxTokens, stock.maxTokens);
});

test("invalid stored or entered values fall back instead of reaching the engine", () => {
	const store = createSettingsStore(
		fakeStorage(
			JSON.stringify({
				models: {
					[stock.id]: {
						maxTokens: -5,
						temperature: "hot",
						topK: 1.5,
						toolDescriptionMode: "tiny",
						thinking: "yes",
					},
				},
			}),
		),
	);
	assert.deepEqual(store.get(stock), defaultSettings(stock));
	store.set(stock, { temperature: 99 });
	assert.equal(store.get(stock).temperature, 0.1);
});

test("garbage in storage reads as no settings; a failing write does not throw", () => {
	assert.deepEqual(
		createSettingsStore(fakeStorage("{nope")).get(stock),
		defaultSettings(stock),
	);
	const full = createSettingsStore({
		getItem: () => null,
		setItem: () => {
			throw new Error("quota");
		},
	});
	assert.doesNotThrow(() => full.set(stock, { thinking: false }));
});

test("the chosen model, custom models and verified hashes are remembered", () => {
	const storage = fakeStorage();
	const store = createSettingsStore(storage);
	assert.equal(store.selected(), stock.id);
	store.select(other.id);
	store.rememberCustom({ sizeBytes: 5, url: "https://h/a.gguf" });
	store.markVerified(stock.id, { bytes: 1, sha256: "x" });
	const again = createSettingsStore(storage);
	assert.equal(again.selected(), other.id);
	assert.deepEqual(again.customModels(), [
		{ sizeBytes: 5, url: "https://h/a.gguf" },
	]);
	assert.deepEqual(again.verified(stock.id), { bytes: 1, sha256: "x" });
	again.forgetCustom("https://h/a.gguf");
	again.markVerified(stock.id, undefined);
	assert.deepEqual(createSettingsStore(storage).customModels(), []);
	assert.equal(createSettingsStore(storage).verified(stock.id), undefined);
});

test("the default conversation memory is Standard on a phone-size touch screen and wherever the device is not known, Long elsewhere", () => {
	const desktop = { mobile: false, screenShortSidePx: 1080, touch: false };
	assert.equal(defaultConversationMemory(desktop), "long");
	assert.equal(defaultConversationMemory({ ...desktop, touch: true }), "long");
	assert.equal(defaultConversationMemory({ ...desktop, mobile: true }), "standard");
	assert.equal(
		defaultConversationMemory({ mobile: false, screenShortSidePx: 390, touch: true }),
		"standard",
	);
	assert.equal(defaultConversationMemory({ ...desktop, screenShortSidePx: 599, touch: true }), "standard");
	// A small screen without touch is a small window on a desktop, not a phone.
	assert.equal(defaultConversationMemory({ ...desktop, screenShortSidePx: 500 }), "long");
	assert.equal(defaultConversationMemory({}), "standard");
	assert.equal(defaultConversationMemory({ mobile: false }), "standard");
	assert.equal(defaultConversationMemory({ ...desktop, touch: undefined }), "standard");
});

test("memory choices are 16k, 32k and 64k, kept only when chosen, and an invalid stored value is ignored", () => {
	assert.deepEqual(CONVERSATION_MEMORY_TOKENS, { longest: 65_536, long: 32_768, standard: 16_384 });
	const storage = fakeStorage();
	const store = createSettingsStore(storage);
	assert.equal(store.get(stock).conversationMemory, undefined);
	store.set(stock, { conversationMemory: "longest" });
	assert.equal(store.get(stock).conversationMemory, "longest");
	store.set(stock, { conversationMemory: undefined });
	assert.equal(store.get(stock).conversationMemory, undefined);
	const bad = createSettingsStore(
		fakeStorage(JSON.stringify({ models: { [stock.id]: { conversationMemory: "huge" } } })),
	);
	assert.equal(bad.get(stock).conversationMemory, undefined);
});

test("the default answer length leaves room for long thinking and the answer", () => {
	assert.equal(defaultSettings(stock).maxTokens, 6144);
});
