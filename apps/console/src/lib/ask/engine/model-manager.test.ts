// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import type { DeviceProbe } from "./device-client.ts";
import type { EngineHost } from "./engine-host.ts";
import { createModelManager, type ManagerDeps } from "./model-manager.ts";
import { customModelEntry, MODELS } from "./models.ts";
import { createSettingsStore } from "./settings.ts";

const [stock] = MODELS as [(typeof MODELS)[number]];
const OTHER_URL = "https://models.test/o/m/resolve/main/Other-Q4.gguf";
/** A second model in the list, remembered the way a person's own address is. */
const other = customModelEntry(OTHER_URL, undefined);

function fakeStorage() {
	const map = new Map<string, string>();
	return {
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
	};
}

interface Rig {
	calls: string[];
	deps: ManagerDeps;
	/** Resolve the pending download. */
	finishDownload: () => void;
	hashResult: { bytes: number; sha256: string };
	present: Set<string>;
	progress: (loaded: number, total: number) => void;
	storageFree: number | undefined;
}

function rig(withOther = false): Rig {
	const r = {
		calls: [] as string[],
		present: new Set<string>(),
		storageFree: 10e9 as number | undefined,
	} as Rig;
	r.hashResult = { bytes: stock.sizeBytes, sha256: stock.sha256 ?? "" };
	let onProgress: Parameters<EngineHost["download"]>[1]["onProgress"] = () =>
		undefined;
	let release: () => void = () => undefined;
	r.progress = (loaded, total) => onProgress({ loaded, total });
	r.finishDownload = () => release();
	const host: EngineHost = {
		chat: async () => (async function* () {})(),
		dispose: () => void r.calls.push("dispose"),
		download: (ref, o) => {
			r.calls.push(`download ${ref}`);
			onProgress = o.onProgress;
			return new Promise<void>((resolve, reject) => {
				release = () => {
					r.present.add(ref);
					resolve();
				};
				o.signal.addEventListener(
					"abort",
					() => reject(new DOMException("Aborted", "AbortError")),
					{ once: true },
				);
			});
		},
		isDownloaded: async (ref) => r.present.has(ref),
		load: async (ref, o) => {
			r.calls.push(`load ${ref} ${o.contextLength}`);
			o.onProgress(0.5);
		},
		remove: async (ref) => {
			r.calls.push(`remove ${ref}`);
			r.present.delete(ref);
		},
		resetConversation: async () => void r.calls.push("reset"),
		unload: async () => void r.calls.push("unload"),
	};
	const device: DeviceProbe = {
		hashFile: async (names, onProgress) => {
			r.calls.push(`hash ${names[0]}`);
			onProgress(10);
			return r.hashResult;
		},
		probe: async () => ({
			webgl2: true,
			webglRenderer: "ANGLE (NVIDIA GeForce)",
			webgpuAdapter: null,
		}),
	};
	const settings = createSettingsStore(fakeStorage());
	if (withOther) settings.rememberCustom({ sizeBytes: 0, url: OTHER_URL });
	r.deps = {
		device,
		fetchSize: async () => 777,
		freeStorageBytes: async () => r.storageFree,
		host,
		settings,
	};
	return r;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("refresh reports the device and which models are already on it", async () => {
	const r = rig(true);
	r.present.add(stock.engineModel);
	const m = createModelManager(r.deps);
	await m.refresh();
	const s = m.getSnapshot();
	assert.equal(s.device?.report.backend, "webgl2-gpu");
	assert.equal(s.statuses[stock.id]?.kind, "on-device");
	assert.equal(s.statuses[other.id]?.kind, "absent");
});

test("a download shows progress, is hash-checked, and ends on the device and verified", async () => {
	const r = rig();
	const m = createModelManager(r.deps);
	const done = m.download(stock.id);
	await tick();
	r.progress(1000, stock.sizeBytes);
	assert.deepEqual(m.getSnapshot().statuses[stock.id], {
		kind: "downloading",
		loaded: 1000,
		total: stock.sizeBytes,
	});
	r.finishDownload();
	await done;
	assert.deepEqual(m.getSnapshot().statuses[stock.id], {
		kind: "on-device",
		verified: true,
	});
	assert.ok(
		r.calls.some((c) => c.startsWith("hash LiquidAI_LFM3-1.7B-GGUF@main_")),
	);
	assert.deepEqual(r.deps.settings.verified(stock.id), {
		bytes: stock.sizeBytes,
		sha256: stock.sha256,
	});
});

test("a checksum mismatch deletes the file and says so in plain words", async () => {
	const r = rig();
	r.hashResult = { bytes: stock.sizeBytes, sha256: "0".repeat(64) };
	const m = createModelManager(r.deps);
	const done = m.download(stock.id);
	await tick();
	r.finishDownload();
	await done;
	const s = m.getSnapshot().statuses[stock.id];
	assert.equal(s?.kind, "error");
	assert.match(s?.kind === "error" ? s.message : "", /did not match.*deleted/);
	assert.ok(r.calls.includes(`remove ${stock.engineModel}`));
	assert.equal(r.deps.settings.verified(stock.id), undefined);
	assert.equal(r.present.has(stock.engineModel), false);
});

test("not enough storage refuses before any download starts", async () => {
	const r = rig();
	r.storageFree = 0.5e9;
	const m = createModelManager(r.deps);
	await m.download(stock.id);
	const s = m.getSnapshot().statuses[stock.id];
	assert.equal(s?.kind, "error");
	assert.match(s?.kind === "error" ? s.message : "", /room for 0\.5 GB/);
	assert.equal(
		r.calls.some((c) => c.startsWith("download")),
		false,
	);
});

test("cancel pauses; downloading again continues with the same call", async () => {
	const r = rig();
	const m = createModelManager(r.deps);
	const first = m.download(stock.id);
	await tick();
	r.progress(5000, stock.sizeBytes);
	m.cancel();
	await first;
	assert.deepEqual(m.getSnapshot().statuses[stock.id], {
		kind: "paused",
		loaded: 5000,
		total: stock.sizeBytes,
	});
	const second = m.download(stock.id);
	await tick();
	r.finishDownload();
	await second;
	assert.equal(r.calls.filter((c) => c.startsWith("download")).length, 2);
	assert.equal(m.getSnapshot().statuses[stock.id]?.kind, "on-device");
});

test("only one download runs at a time", async () => {
	const r = rig(true);
	const m = createModelManager(r.deps);
	const first = m.download(stock.id);
	await tick();
	await m.download(other.id);
	assert.equal(r.calls.filter((c) => c.startsWith("download")).length, 1);
	m.cancel();
	await first;
});

test("a custom address without a checksum ends on the device marked unverified", async () => {
	const r = rig();
	r.hashResult = { bytes: 777, sha256: "f".repeat(64) };
	const m = createModelManager(r.deps);
	await m.addCustom("https://example.test/m/tiny.gguf", undefined);
	const id = m.getSnapshot().selectedId;
	assert.equal(
		m.getSnapshot().entries.find((e) => e.id === id)?.sizeBytes,
		777,
	);
	const done = m.download(id);
	await tick();
	r.finishDownload();
	await done;
	assert.deepEqual(m.getSnapshot().statuses[id], {
		kind: "on-device",
		verified: false,
	});
	await m.remove(id);
	assert.equal(
		m.getSnapshot().entries.some((e) => e.id === id),
		false,
	);
	assert.deepEqual(r.deps.settings.customModels(), []);
});

test("load makes the model ready for the harness with the saved settings; release frees the engine", async () => {
	const r = rig();
	r.present.add(stock.engineModel);
	r.deps.settings.markVerified(stock.id, {
		bytes: stock.sizeBytes,
		sha256: stock.sha256 ?? "",
	});
	const m = createModelManager(r.deps);
	await m.refresh();
	assert.deepEqual(m.getModel(), { status: "none" });
	m.setSettings(stock.id, { thinking: false });
	await m.load();
	const ready = m.getModel();
	assert.equal(ready.status, "ready");
	assert.equal(ready.status === "ready" && ready.settings.thinking, false);
	assert.equal(
		r.calls.some((c) => c.startsWith("hash")),
		false,
		"already verified: no second hash",
	);
	await m.reset();
	await m.release();
	assert.deepEqual(r.calls.slice(-2), ["reset", "dispose"]);
	assert.equal(m.getSnapshot().statuses[stock.id]?.kind, "on-device");
	assert.deepEqual(m.getModel(), { status: "none" });
});

test("loading a file that was never hash-checked checks it first", async () => {
	const r = rig();
	r.present.add(stock.engineModel);
	const m = createModelManager(r.deps);
	await m.refresh();
	await m.load();
	assert.ok(
		r.calls.findIndex((c) => c.startsWith("hash")) <
			r.calls.findIndex((c) => c.startsWith("load")),
	);
	assert.equal(m.getModel().status, "ready");
});

test("remove deletes the files and the model reads as absent", async () => {
	const r = rig();
	r.present.add(stock.engineModel);
	const m = createModelManager(r.deps);
	await m.refresh();
	await m.remove(stock.id);
	assert.equal(m.getSnapshot().statuses[stock.id]?.kind, "absent");
	assert.equal(r.present.has(stock.engineModel), false);
});

test("subscribers hear every change and the snapshot is stable until one", async () => {
	const r = rig(true);
	const m = createModelManager(r.deps);
	let heard = 0;
	const off = m.subscribe(() => heard++);
	const a = m.getSnapshot();
	assert.equal(m.getSnapshot(), a);
	m.select(other.id);
	assert.equal(heard, 1);
	assert.notEqual(m.getSnapshot(), a);
	off();
	m.select(stock.id);
	assert.equal(heard, 1);
	assert.equal(createSettingsStore(fakeStorage()).selected(), stock.id);
});

async function loadedRig() {
	const r = rig();
	r.present.add(stock.engineModel);
	r.deps.settings.markVerified(stock.id, {
		bytes: stock.sizeBytes,
		sha256: stock.sha256 ?? "",
	});
	const m = createModelManager(r.deps);
	await m.refresh();
	return { m, r };
}

test("the model loads with the memory the device suits when the person has not chosen", async () => {
	const { m, r } = await loadedRig();
	// The probe in this rig reports no phone or desktop facts, so the device is not known: Standard.
	await m.load();
	assert.ok(r.calls.includes(`load ${stock.engineModel} 16384`));
	assert.equal(m.conversationMemory(stock.id), "standard");
	assert.equal(m.contextTokens(stock.id), 16_384);
});

test("choosing a longer memory loads the model again once, with the new length", async () => {
	const { m, r } = await loadedRig();
	await m.load();
	m.setSettings(stock.id, { conversationMemory: "long" });
	await tick();
	await tick();
	assert.deepEqual(
		r.calls.filter((c) => c === "unload" || c.startsWith("load ")),
		[
			`load ${stock.engineModel} 16384`,
			"unload",
			`load ${stock.engineModel} 32768`,
		],
	);
	assert.equal(m.contextTokens(stock.id), 32_768);
	assert.equal(m.getSnapshot().statuses[stock.id]?.kind, "ready");
	// The same choice again, or an unrelated setting, loads nothing.
	m.setSettings(stock.id, { conversationMemory: "long" });
	m.setSettings(stock.id, { thinking: false });
	await tick();
	assert.equal(r.calls.filter((c) => c.startsWith("load ")).length, 2);
});

test("a memory choice made during loading takes effect after loading", async () => {
	const { m, r } = await loadedRig();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const load = r.deps.host.load;
	r.deps.host.load = async (ref, options) => {
		if (options.contextLength === 16_384) {
			started.resolve();
			await finish.promise;
		}
		await load(ref, options);
	};
	const first = m.load();
	await started.promise;
	m.setSettings(stock.id, { conversationMemory: "long" });
	finish.resolve();
	await first;
	await tick();
	await tick();
	assert.deepEqual(r.calls.filter((c) => c === "unload" || c.startsWith("load ")), [
		`load ${stock.engineModel} 16384`, "unload", `load ${stock.engineModel} 32768`,
	]);
});

test("a memory chosen while the model is not loaded is used by the next load", async () => {
	const { m, r } = await loadedRig();
	m.setSettings(stock.id, { conversationMemory: "longest" });
	await m.load();
	assert.deepEqual(
		r.calls.filter((c) => c.startsWith("load ")),
		[`load ${stock.engineModel} 65536`],
	);
});
