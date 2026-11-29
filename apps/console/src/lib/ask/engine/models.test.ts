// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	CustomModelError,
	customModelEntry,
	DEFAULT_MODEL_ID,
	isCustom,
	MODELS,
	modelById,
} from "./models.ts";
import { defaultSettings } from "./settings.ts";

test("the default is Liquid's quantization-aware build with thinking on", () => {
	const entry = modelById(DEFAULT_MODEL_ID);
	assert.equal(entry?.engineModel, "LiquidAI/LFM3-1.7B-GGUF");
	assert.equal(entry?.weightsFile, "LFM3-1.7B-QAD-Q4_0.gguf");
	assert.equal(defaultSettings(entry as never).thinking, true);
});

test("LiraNuna starts with thinking off", () => {
	const entry = MODELS.find((m) => m.engineModel === "LiraNuna/LFM3-1.7B-GGUF");
	assert.ok(entry);
	assert.equal(defaultSettings(entry).thinking, false);
	assert.equal(entry.thinking.switchable, true);
});

test("every listed model has a unique id, a size, and a full checksum", () => {
	assert.equal(new Set(MODELS.map((m) => m.id)).size, MODELS.length);
	for (const m of MODELS) {
		assert.match(m.sha256 ?? "", /^[0-9a-f]{64}$/, m.id);
		assert.ok(m.sizeBytes > 0, m.id);
		assert.ok(m.weightsFile.endsWith(".gguf"), m.id);
	}
});

test("a custom address must be https and end in .gguf", () => {
	assert.throws(
		() => customModelEntry("http://host/a.gguf", undefined),
		CustomModelError,
	);
	assert.throws(
		() => customModelEntry("not a url", undefined),
		CustomModelError,
	);
	assert.throws(
		() => customModelEntry("https://host/a.bin", undefined),
		CustomModelError,
	);
	assert.throws(
		() => customModelEntry("https://u:p@host/a.gguf", undefined),
		CustomModelError,
	);
	assert.throws(
		() => customModelEntry("https://host/a.gguf", "abc"),
		CustomModelError,
	);
});

test("a custom model without a checksum is unverified; with one it is checked", () => {
	const bare = customModelEntry(
		"https://host/dir/My%20Model.gguf#frag",
		undefined,
	);
	assert.equal(bare.sha256, undefined);
	assert.equal(bare.weightsFile, "My Model.gguf");
	assert.equal(bare.engineModel, "https://host/dir/My%20Model.gguf");
	assert.ok(isCustom(bare));
	const hash = "A".repeat(64);
	assert.equal(
		customModelEntry("https://host/a.gguf", ` ${hash} `).sha256,
		"a".repeat(64),
	);
});
