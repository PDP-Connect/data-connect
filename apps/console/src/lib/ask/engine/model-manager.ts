// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Model, ModelSettings } from "../harness/types.ts";
import type { DeviceFacts, DeviceReport } from "./device-check.ts";
import { assessDevice, storageShortfall } from "./device-check.ts";
import type { DeviceProbe } from "./device-client.ts";
import type { EngineHost } from "./engine-host.ts";
import { createEngineModel } from "./engine-model.ts";
import type { TurnStats } from "./engine-types.ts";
import type { ModelEntry } from "./models.ts";
import { customModelEntry, MODELS, modelById } from "./models.ts";
import type {
	ConversationMemory,
	EngineSettings,
	SettingsStore,
} from "./settings.ts";
import {
	CONVERSATION_MEMORY_TOKENS,
	defaultConversationMemory,
} from "./settings.ts";
import type { WeightResume } from "./resume-download.ts";
import { type checkedWeightCredit, weightsDiskNames } from "./storage-names.ts";

export type ModelStatus =
	| { kind: "absent" }
	| { kind: "paused"; loaded: number; total: number }
	| { kind: "checking-storage" }
	| { kind: "downloading"; loaded: number; total: number }
	| { kind: "verifying"; loaded: number; total: number; saved?: boolean }
	/** On this device. `verified: false` means no expected checksum was given, so the file could not be checked. */
	| { kind: "on-device"; verified: boolean; loadError?: string }
	| { kind: "loading"; progress: number }
	| { kind: "ready"; verified: boolean }
	| { kind: "error"; message: string };

/** The seam the page reads (`AskModelProvider`). */
export type AskModelState =
	| { status: "none" }
	| { progress: number; status: "loading" }
	| { model: Model; settings: ModelSettings; status: "ready" };

export interface ManagerSnapshot {
	device: { facts: DeviceFacts; report: DeviceReport } | undefined;
	entries: readonly ModelEntry[];
	lastTurn: TurnStats | undefined;
	statuses: Readonly<Record<string, ModelStatus>>;
	selectedId: string;
}

export interface EngineModelProvider {
	/** Stops a download or a load; a download keeps its bytes. */
	cancel(): void;
	/** Probes the device and finds which models are already on it. */
	refresh(): Promise<void>;
	addCustom(url: string, sha256: string | undefined): Promise<void>;
	download(id: string): Promise<void>;
	getModel(): AskModelState;
	getSnapshot(): ManagerSnapshot;
	/** Tokens the model holds at once for this model: the person's choice, else the device's default. */
	contextTokens(id: string): number;
	/** The person's choice, else what suits this device. */
	conversationMemory(id: string): ConversationMemory;
	getSettings(id: string): EngineSettings;
	/** Loads the selected model if it is on this device and not yet loaded. */
	load(): Promise<void>;
	remove(id: string): Promise<void>;
	/** Frees the engine's memory; downloaded files stay. */
	release(): Promise<void>;
	/** Clears the conversation in the engine, not the weights. */
	reset(): Promise<void>;
	select(id: string): void;
	setSettings(id: string, patch: Partial<EngineSettings>): void;
	subscribe(listener: () => void): () => void;
}

export interface ManagerDeps {
	checkedWeightCredit: typeof checkedWeightCredit;
	device: DeviceProbe;
	/** The size a server reports for a file (0 if unknown); for a model the person adds by address. */
	fetchSize: (url: string) => Promise<number>;
	/** Free bytes this browser will let the site store, if it says. */
	freeStorageBytes: () => Promise<number | undefined>;
	host: EngineHost;
	savedWeightBytes: (entry: ModelEntry) => Promise<number>;
	settings: SettingsStore;
}

/** Plain words for the usual failures of a download. */
function plainFailure(error: unknown): string {
	const code = (error as { code?: unknown })?.code;
	if (code === "storage-full")
		return "There is not enough storage on this device. Free some space and try again.";
	if (code === "model-not-supported")
		return "The engine cannot run this model. It needs a supported architecture and its tokenizer files beside the weights.";
	if (code === "download-failed")
		return "The download failed. Check your connection and try again; it will continue where it stopped.";
	const message = error instanceof Error ? error.message : String(error);
	return message || "Something went wrong with the model.";
}

const isAbort = (e: unknown) => (e as { name?: string })?.name === "AbortError";

export function createModelManager(deps: ManagerDeps): EngineModelProvider {
	const { device, host, settings: store } = deps;
	const listeners = new Set<() => void>();
	let customEntries: ModelEntry[] = store
		.customModels()
		.map((c) => customModelEntry(c.url, c.sha256, c.sizeBytes));
	const statuses = new Map<string, ModelStatus>();
	let deviceFacts: DeviceFacts | undefined;
	let lastTurn: TurnStats | undefined;
	let busy: AbortController | undefined;
	let loading: { id: string; done: Promise<void> } | undefined;
	let discovery: Promise<void> | undefined;
	let activeDownload: { id: string; promise: Promise<void> } | undefined;
	let loaded: string | undefined;
	/** The memory the loaded model was loaded with. */
	let loadedContext = 0;

	const memoryOf = (entry: ModelEntry): ConversationMemory =>
		store.get(entry).conversationMemory ??
		defaultConversationMemory(deviceFacts ?? {});
	const contextTokensOf = (entry: ModelEntry) =>
		CONVERSATION_MEMORY_TOKENS[memoryOf(entry)];

	/** Loads the model again with a new memory length. The conversation in the engine is not kept. */
	function reload(entry: ModelEntry) {
		if (
			busy ||
			loaded !== entry.id ||
			contextTokensOf(entry) === loadedContext
		) {
			return;
		}
		setStatus(entry.id, { kind: "on-device", verified: !!entry.sha256 });
		void load();
	}
	let snapshot: ManagerSnapshot | undefined;

	const entries = (): ModelEntry[] => [...MODELS, ...customEntries];
	const entryById = (id: string) =>
		modelById(id) ?? customEntries.find((e) => e.id === id);
	const emit = () => {
		snapshot = undefined;
		for (const l of listeners) l();
	};
	const setStatus = (id: string, status: ModelStatus) => {
		statuses.set(id, status);
		emit();
	};
	/** True when progress moved at least half a percent since the last emit (or finished), so the page re-renders about 200 times, not once per chunk. */
	const lastStep = new Map<string, number>();
	const progressMoved = (key: string, fraction: number) => {
		const step = Math.floor(fraction * 200);
		if (fraction < 1 && lastStep.get(key) === step) return false;
		lastStep.set(key, step);
		return true;
	};
	const statusOf = (id: string): ModelStatus =>
		statuses.get(id) ?? { kind: "absent" };

	function hasMatchingRecord(entry: ModelEntry) {
		const record = store.verified(entry.id);
		return !!record && (!entry.sha256 || record.sha256 === entry.sha256);
	}

	/** Detects what is already on the device: the engine says it is there, and the hash check was done before. */
	async function detect(entry: ModelEntry) {
		if (
			["checking-storage", "downloading", "verifying", "loading", "ready"].includes(
				statusOf(entry.id).kind,
			)
		)
			return;
		const previous = statuses.get(entry.id);
		let status: ModelStatus;
		try {
			if (await host.isDownloaded(entry.engineModel)) {
				const record = store.verified(entry.id);
				status = {
					kind: "on-device",
					verified: !!entry.sha256 && hasMatchingRecord(entry),
				};
			} else {
				const bytes = await deps.savedWeightBytes(entry);
				status = bytes > 0
					? { kind: "paused", loaded: bytes, total: entry.sizeBytes }
					: { kind: "absent" };
			}
		} catch (error) {
			status = { kind: "error", message: plainFailure(error) };
		}
		if (statuses.get(entry.id) === previous) setStatus(entry.id, status);
	}

	function hashWeights(
		id: string,
		names: string[],
		total: number,
		signal: AbortSignal,
		saved = false,
	) {
		const key = `v:${id}`;
		lastStep.delete(key);
		setStatus(id, { kind: "verifying", loaded: 0, saved, total });
		signal.throwIfAborted();
		return device.hashFile(
			names,
			(bytes) => {
				if (signal.aborted) return;
				statuses.set(id, { kind: "verifying", loaded: bytes, saved, total });
				if (progressMoved(key, total ? bytes / total : 1)) emit();
			},
			signal,
		);
	}

	async function verify(entry: ModelEntry, signal: AbortSignal, saved = false) {
		const result = await hashWeights(
			entry.id,
			weightsDiskNames(entry),
			entry.sizeBytes,
			signal,
			saved,
		);
		signal.throwIfAborted();
		if (entry.sha256 && result.sha256 !== entry.sha256) {
			await host.remove(entry.engineModel);
			store.markVerified(entry.id, undefined);
			setStatus(entry.id, {
				kind: "error",
				message:
					"The downloaded file did not match its expected checksum, so it was deleted. Try again; if it happens again, the file at the source has changed.",
			});
			return false;
		}
		store.markVerified(entry.id, {
			bytes: result.bytes,
			sha256: result.sha256,
		});
		return true;
	}

	function download(id: string): Promise<void> {
		if (activeDownload?.id === id) return activeDownload.promise;
		const entry = entryById(id);
		if (!entry || busy) return Promise.resolve();
		const run = new AbortController();
		busy = run;
		const previous = statusOf(id);
		const promise = Promise.resolve().then(() => runDownload(entry, previous, run));
		activeDownload = { id, promise };
		setStatus(id, { kind: "checking-storage" });
		return promise;
	}

	async function runDownload(entry: ModelEntry, previous: ModelStatus, run: AbortController) {
		const { id } = entry;
		try {
			run.signal.throwIfAborted();
			const free = await deps.freeStorageBytes();
			run.signal.throwIfAborted();
			let resume: WeightResume | undefined;
			if (storageShortfall(free, entry.sizeBytes)) {
				const credit = await deps.checkedWeightCredit(
					entry,
					(name, size) => hashWeights(id, [name], size, run.signal, true),
					run.signal,
				);
				run.signal.throwIfAborted();
				const shortfall = storageShortfall(free, entry.sizeBytes - credit.bytes);
				if (shortfall) {
					setStatus(id, { kind: "error", message: shortfall });
					return;
				}
				resume = credit.resume;
			}
			setStatus(id, { kind: "downloading", loaded: 0, total: entry.sizeBytes });
			run.signal.throwIfAborted();
			await host.download(entry.engineModel, {
				onProgress: (p) => {
					const total = p.total || entry.sizeBytes;
					statuses.set(id, { kind: "downloading", loaded: p.loaded, total });
					if (progressMoved(`d:${id}`, total ? p.loaded / total : 0)) emit();
				},
				...(resume && { resume }),
				signal: run.signal,
			});
			if (await verify(entry, run.signal)) {
				setStatus(id, { kind: "on-device", verified: !!entry.sha256 });
			}
		} catch (error) {
			if (isAbort(error) || run.signal.aborted) {
				const s = statusOf(id);
				if (s.kind === "downloading") {
					setStatus(id, { kind: "paused", loaded: s.loaded, total: s.total });
				} else if (s.kind === "checking-storage" || (s.kind === "verifying" && s.saved)) {
					setStatus(
						id,
						previous.kind === "error" ? { kind: "absent" } : previous,
					);
				} else if (s.kind === "verifying") {
					setStatus(id, { kind: "on-device", verified: false });
				}
			} else {
				setStatus(id, { kind: "error", message: plainFailure(error) });
			}
		} finally {
			activeDownload = undefined;
			busy = undefined;
		}
	}

	function forgetLoaded() {
		if (!loaded) {
			return;
		}
		const id = loaded;
		loaded = undefined;
		const previous = statusOf(id);
		if (previous.kind === "ready") {
			setStatus(id, { kind: "on-device", verified: previous.verified });
		}
	}

	function load(): Promise<void> {
		const entry = entryById(store.selected());
		if (loading && loading.id === entry?.id) {
			return loading.done;
		}
		if (!entry || busy) {
			return Promise.resolve();
		}
		const current = statusOf(entry.id);
		if (current.kind !== "on-device") {
			return Promise.resolve();
		}
		const run = new AbortController();
		busy = run;
		// Publish the shared operation before any progress notification can re-enter load().
		const done = Promise.resolve().then(() => loadEntry(entry, current.verified, run));
		loading = { id: entry.id, done };
		return done;
	}

	async function loadEntry(entry: ModelEntry, wasVerified: boolean, run: AbortController) {
		let verified = wasVerified;
		try {
			run.signal.throwIfAborted();
			if (!hasMatchingRecord(entry)) {
				if (!(await verify(entry, run.signal, true))) {
					return;
				}
				verified = !!entry.sha256;
			}
			setStatus(entry.id, { kind: "loading", progress: 0 });
			if (loaded) {
				await host.unload();
				forgetLoaded();
			}
			run.signal.throwIfAborted();
			while (true) {
				const contextLength = contextTokensOf(entry);
				await host.load(entry.engineModel, {
					contextLength,
					onProgress: (progress) => {
						if (run.signal.aborted) return;
						statuses.set(entry.id, { kind: "loading", progress });
						if (progressMoved(`l:${entry.id}`, progress)) emit();
					},
					signal: run.signal,
				});
				run.signal.throwIfAborted();
				if (contextLength === contextTokensOf(entry)) {
					loaded = entry.id;
					loadedContext = contextLength;
					setStatus(entry.id, { kind: "ready", verified: !!entry.sha256 });
					if (contextLength === contextTokensOf(entry)) break;
				}
				await host.unload();
				run.signal.throwIfAborted();
				loaded = undefined;
				setStatus(entry.id, { kind: "loading", progress: 0 });
			}
		} catch (error) {
			if (error instanceof DOMException && error.name === "NotFoundError") {
				store.markVerified(entry.id, undefined);
				setStatus(entry.id, { kind: "absent" });
			} else {
				setStatus(entry.id, {
					kind: "on-device",
					verified,
					...(run.signal.aborted ? {} : { loadError: plainFailure(error) }),
				});
			}
		} finally {
			loading = undefined;
			busy = undefined;
		}
	}

	function deviceReport(): ManagerSnapshot["device"] {
		if (!deviceFacts) return undefined;
		const selected = entryById(store.selected());
		const size = selected?.sizeBytes ?? 0;
		const status = statusOf(store.selected());
		let remaining = 0;
		if (status.kind === "absent") remaining = size;
		// Refresh only reads disk. The download checks paused bytes against the source
		// before budgeting, so the device report leaves that decision to the download.
		if (status.kind === "downloading") {
			remaining = Math.max(0, size - status.loaded);
		}
		return { facts: deviceFacts, report: assessDevice(deviceFacts, remaining) };
	}

	const provider: EngineModelProvider = {
		async addCustom(url, sha256) {
			const probe = customModelEntry(url, sha256);
			const size = await deps.fetchSize(probe.engineModel);
			const entry = customModelEntry(url, sha256, size);
			customEntries = [
				...customEntries.filter((e) => e.id !== entry.id),
				entry,
			];
			store.rememberCustom({
				...(entry.sha256 ? { sha256: entry.sha256 } : {}),
				sizeBytes: size,
				url: entry.engineModel,
			});
			store.select(entry.id);
			await detect(entry);
			emit();
		},
		cancel() {
			busy?.abort();
		},
		download,
		getModel() {
			const id = store.selected();
			const entry = entryById(id);
			const status = statusOf(id);
			if (!entry) return { status: "none" };
			if (status.kind === "loading")
				return { progress: status.progress, status: "loading" };
			if (status.kind !== "ready") return { status: "none" };
			const settings = store.get(entry);
			return {
				model: createEngineModel({
					chat: host.chat,
					entry,
					onTurn: (stats) => {
						lastTurn = stats;
						emit();
					},
					settings: () => store.get(entry),
				}),
				settings,
				status: "ready",
			};
		},
		conversationMemory(id) {
			const entry = entryById(id) ?? MODELS[0];
			if (!entry) throw new Error("No models are listed.");
			return memoryOf(entry);
		},
		contextTokens(id) {
			const entry = entryById(id) ?? MODELS[0];
			if (!entry) throw new Error("No models are listed.");
			return loaded === entry.id ? loadedContext : contextTokensOf(entry);
		},
		getSettings(id) {
			const entry = entryById(id) ?? MODELS[0];
			if (!entry) throw new Error("No models are listed.");
			return store.get(entry);
		},
		getSnapshot() {
			snapshot ??= {
				device: deviceReport(),
				entries: entries(),
				lastTurn,
				selectedId: store.selected(),
				statuses: Object.fromEntries(statuses),
			};
			return snapshot;
		},
		load,
		refresh() {
			if (discovery) {
				return discovery;
			}
			const done = device.probe().then(async (facts) => {
				if (discovery !== done) {
					return;
				}
				deviceFacts = facts;
				emit();
				await Promise.all(entries().map(detect));
			}).catch((error: unknown) => {
				if (discovery === done) {
					setStatus(store.selected(), { kind: "error", message: plainFailure(error) });
				}
			}).finally(() => {
				if (discovery === done) {
					discovery = undefined;
				}
			});
			discovery = done;
			return done;
		},
		async release() {
			discovery = undefined;
			busy?.abort();
			host.dispose();
			forgetLoaded();
		},
		async remove(id) {
			const entry = entryById(id);
			if (!entry) return;
			busy?.abort();
			await loading?.done;
			if (loaded === id) {
				await host.unload();
				loaded = undefined;
			}
			await host.remove(entry.engineModel);
			store.markVerified(id, undefined);
			if (customEntries.some((e) => e.id === id)) {
				customEntries = customEntries.filter((e) => e.id !== id);
				store.forgetCustom(entry.engineModel);
				if (store.selected() === id) store.select(MODELS[0]?.id ?? id);
				statuses.delete(id);
				emit();
			} else {
				setStatus(id, { kind: "absent" });
			}
		},
		async reset() {
			await host.resetConversation();
		},
		select(id) {
			if (!entryById(id) || busy) return;
			store.select(id);
			emit();
		},
		setSettings(id, patch) {
			const entry = entryById(id);
			if (!entry) return;
			store.set(entry, patch);
			emit();
			if ("conversationMemory" in patch) {
				void reload(entry);
			}
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return provider;
}
