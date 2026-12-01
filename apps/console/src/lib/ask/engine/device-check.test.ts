// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { assessDevice, chooseBackend, runsOn } from "./device-check.ts";
import { customModelEntry, MODELS } from "./models.ts";
import { escapeName, weightsDiskNames } from "./storage-names.ts";

const GB = 1e9;
const rtx = "ANGLE (NVIDIA, Vulkan 1.4 (NVIDIA GeForce RTX 3090), NVIDIA)";
const swift =
	"ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)";

test("a real WebGPU adapter is the WebGPU backend", () => {
	const facts = {
		webgl2: true,
		webgpuAdapter: {
			architecture: "ampere",
			description: "",
			vendor: "nvidia",
		},
	};
	assert.equal(chooseBackend(facts), "webgpu");
	assert.equal(assessDevice(facts, 1 * GB).verdict, "should-run");
});

test("a software WebGPU adapter is the CPU, not a GPU", () => {
	const facts = {
		webgl2: true,
		webgpuAdapter: {
			architecture: "swiftshader",
			description: "",
			vendor: "google",
		},
	};
	assert.equal(chooseBackend(facts), "cpu");
	assert.equal(assessDevice(facts, 1 * GB).verdict, "will-not-run");
});

test("no adapter and WebGL 2 on a graphics card is the WebGL backend", () => {
	const facts = { webgl2: true, webgpuAdapter: null, webglRenderer: rtx };
	const report = assessDevice(facts, 1 * GB);
	assert.equal(report.backend, "webgl2-gpu");
	assert.match(report.reason, /graphics card \(WebGL 2, no WebGPU\)/);
	assert.equal(report.verdict, "should-run");
});

test("WebGL 2 on SwiftShader is the CPU", () => {
	assert.equal(chooseBackend({ webgl2: true, webglRenderer: swift }), "cpu");
});

test("no WebGL 2 means the model will not run, with the reason", () => {
	const report = assessDevice({ webgl2: false }, 1 * GB);
	assert.equal(report.verdict, "will-not-run");
	assert.match(report.reason, /no WebGL 2/);
});

test("too little storage stops the offer; low memory or a phone says may be slow", () => {
	const gpu = { webgl2: true, webglRenderer: rtx };
	assert.match(assessDevice({ ...gpu, storageFreeBytes: 1.0 * GB }, 1.05 * GB).reason, /Free.*try again/);
	assert.equal(
		assessDevice({ ...gpu, storageFreeBytes: 1.0 * GB }, 1.05 * GB).verdict,
		"will-not-run",
	);
	assert.equal(
		assessDevice({ ...gpu, deviceMemoryGb: 2 }, 1 * GB).verdict,
		"may-be-slow",
	);
	assert.equal(
		assessDevice({ ...gpu, mobile: true }, 1 * GB).verdict,
		"may-be-slow",
	);
	assert.equal(
		assessDevice(
			{ ...gpu, deviceMemoryGb: 8, storageFreeBytes: 50 * GB },
			1 * GB,
		).verdict,
		"should-run",
	);
});

test("weights file names follow the engine's two naming schemes", () => {
	const [stock] = MODELS as [(typeof MODELS)[number]];
	const other = customModelEntry("https://models.test/o/m/resolve/main/Other-Q4.gguf", undefined);
	assert.deepEqual(weightsDiskNames(stock), [
		"LiquidAI_LFM3-1.7B-GGUF@main_LFM3-1.7B-QAD-Q4_0.gguf",
		`${escapeName("LiquidAI/LFM3-1.7B-GGUF")}@main~${escapeName("LFM3-1.7B-QAD-Q4_0.gguf")}`,
	]);
	assert.notDeepEqual(weightsDiskNames(stock), weightsDiskNames(other));
	assert.equal(escapeName("a/b.c"), "a_2fb_2ec");
});

test("the Details line names the backend and adapter as read, and says unknown before any reading", () => {
	assert.equal(runsOn(undefined), "unknown");
	assert.equal(
		runsOn({
			webgl2: true,
			webgpuAdapter: { architecture: "ampere", description: "NVIDIA GeForce RTX 3090", vendor: "nvidia" },
		}),
		"WebGPU · NVIDIA GeForce RTX 3090",
	);
	assert.equal(
		runsOn({ webgl2: true, webglRenderer: "ANGLE (Apple, M2)", webgpuAdapter: undefined }),
		"WebGL 2 · ANGLE (Apple, M2)",
	);
	assert.equal(
		runsOn({ webgl2: true, webglRenderer: "Google SwiftShader" }),
		"software rendering (no graphics card)",
	);
	assert.equal(runsOn({ webgl2: false }), "no graphics available");
	assert.equal(
		runsOn({ webgl2: true, webgpuAdapter: { architecture: "", description: "", vendor: "" } }),
		"WebGPU · name hidden by the browser",
	);
});
