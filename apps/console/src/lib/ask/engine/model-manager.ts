// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Model, ModelSettings } from "../harness/types.ts";
import type { DeviceFacts, DeviceReport } from "./device-check.ts";
import { assessDevice } from "./device-check.ts";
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
import { weightsDiskNames } from "./storage-names.ts";

export type ModelStatus =
	| { kind: "absent" }
	| { kind: "paused"; loaded: number; total: number }
	| { kind: "downloading"; loaded: number; total: number }
	| { kind: "verifying"; loaded: number; total: number }
	/** On this device. `verified: false` means no expected checksum was given, so the file could not be checked. */
	| { kind: "on-device"; verified: boolean }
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
	device: DeviceProbe;
	/** The size a server reports for a file (0 if unknown); for a model the person adds by address. */
	fetchSize: (url: string) => Promise<number>;
	/** Free bytes this browser will let the site store, if it says. */
	freeStorageBytes: () => Promise<number | undefined>;
	host: EngineHost;
	settings: SettingsStore;
}

const GIB_HEADROOM = 1.05;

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
	let deviceInfo: ManagerSnapshot["device"];
	let lastTurn: TurnStats | undefined;
	let busy: AbortController | undefined;
	let loaded: string | undefined;
	/** The memory the loaded model was loaded with. */
	let loadedContext = 0;

	const memoryOf = (entry: ModelEntry): ConversationMemory =>
		store.get(entry).conversationMemory ??
		defaultConversationMemory(deviceInfo?.facts ?? {});
	const contextTokensOf = (entry: ModelEntry) =>
		CONVERSATION_MEMORY_TOKENS[memoryOf(entry)];

	/** Loads the model again with a new memory length. The conversation in the engine is not kept. */
	async function reload(entry: ModelEntry) {
		if (
			busy ||
			loaded !== entry.id ||
			contextTokensOf(entry) === loadedContext
		) {
			return;
		}
		await host.unload();
		loaded = undefined;
		setStatus(entry.id, { kind: "on-device", verified: !!entry.sha256 });
		await load();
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

	/** Detects what is already on the device: the engine says it is there, and the hash check was done before. */
	async function detect(entry: ModelEntry) {
		if (
			["downloading", "verifying", "loading", "ready"].includes(
				statusOf(entry.id).kind,
			)
		)
			return;
		const present = await host
			.isDownloaded(entry.engineModel)
			.catch(() => false);
		const record = store.verified(entry.id);
		setStatus(
			entry.id,
			present
				? {
						kind: "on-device",
						verified: !!record && record.sha256 === entry.sha256,
					}
				: { kind: "absent" },
		);
	}

	async function verify(
		entry: ModelEntry,
		signal: AbortSignal,
	): Promise<boolean> {
		setStatus(entry.id, {
			kind: "verifying",
			loaded: 0,
			total: entry.sizeBytes,
		});
		const result = await device.hashFile(
			weightsDiskNames(entry),
			(bytes) => {
				statuses.set(entry.id, {
					kind: "verifying",
					loaded: bytes,
					total: entry.sizeBytes,
				});
				if (
					progressMoved(
						`v:${entry.id}`,
						entry.sizeBytes ? bytes / entry.sizeBytes : 1,
					)
				)
					emit();
			},
			signal,
		);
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

	async function download(id: string) {
		const entry = entryById(id);
		if (!entry || busy) return;
		const free = await deps.freeStorageBytes();
		if (
			free !== undefined &&
			entry.sizeBytes > 0 &&
			free < entry.sizeBytes * GIB_HEADROOM
		) {
			setStatus(id, {
				kind: "error",
				message: `This browser has room for ${(free / 1e9).toFixed(1)} GB more on this device and the model needs ${(entry.sizeBytes / 1e9).toFixed(1)} GB. Free some space first.`,
			});
			return;
		}
		const run = new AbortController();
		busy = run;
		try {
			setStatus(id, { kind: "downloading", loaded: 0, total: entry.sizeBytes });
			await host.download(entry.engineModel, {
				onProgress: (p) => {
					const total = p.total || entry.sizeBytes;
					statuses.set(id, { kind: "downloading", loaded: p.loaded, total });
					if (progressMoved(`d:${id}`, total ? p.loaded / total : 0)) emit();
				},
				signal: run.signal,
			});
			if (await verify(entry, run.signal)) {
				setStatus(id, { kind: "on-device", verified: !!entry.sha256 });
			}
		} catch (error) {
			if (isAbort(error) || run.signal.aborted) {
				const s = statusOf(id);
				setStatus(
					id,
					s.kind === "downloading"
						? { kind: "paused", loaded: s.loaded, total: s.total }
						: { kind: "on-device", verified: false },
				);
			} else {
				setStatus(id, { kind: "error", message: plainFailure(error) });
			}
		} finally {
			busy = undefined;
		}
	}

	async function load() {
		const entry = entryById(store.selected());
		if (!entry || busy) return;
		const current = statusOf(entry.id);
		if (current.kind === "ready" || current.kind === "loading") return;
		if (current.kind !== "on-device") return;
		const run = new AbortController();
		busy = run;
		try {
			if (
				!store.verified(entry.id) ||
				(entry.sha256 && store.verified(entry.id)?.sha256 !== entry.sha256)
			) {
				if (!(await verify(entry, run.signal))) return;
			}
			setStatus(entry.id, { kind: "loading", progress: 0 });
			if (loaded && loaded !== entry.id) await host.unload();
			const contextLength = contextTokensOf(entry);
			await host.load(entry.engineModel, {
				contextLength,
				onProgress: (progress) => {
					statuses.set(entry.id, { kind: "loading", progress });
					if (progressMoved(`l:${entry.id}`, progress)) emit();
				},
				signal: run.signal,
			});
			loaded = entry.id;
			loadedContext = contextLength;
			setStatus(entry.id, { kind: "ready", verified: !!entry.sha256 });
		} catch (error) {
			setStatus(
				entry.id,
				isAbort(error) || run.signal.aborted
					? { kind: "on-device", verified: !!entry.sha256 }
					: { kind: "error", message: plainFailure(error) },
			);
		} finally {
			busy = undefined;
		}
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
				device: deviceInfo,
				entries: entries(),
				lastTurn,
				selectedId: store.selected(),
				statuses: Object.fromEntries(statuses),
			};
			return snapshot;
		},
		load,
		async refresh() {
			const facts = await device.probe();
			const selected = entryById(store.selected()) ?? MODELS[0];
			deviceInfo = {
				facts,
				report: assessDevice(facts, selected?.sizeBytes ?? 0),
			};
			emit();
			await Promise.all(entries().map(detect));
		},
		async release() {
			busy?.abort();
			host.dispose();
			if (loaded)
				setStatus(loaded, {
					kind: "on-device",
					verified: !!entryById(loaded)?.sha256,
				});
			loaded = undefined;
		},
		async remove(id) {
			const entry = entryById(id);
			if (!entry) return;
			busy?.abort();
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
			const entry = entryById(id);
			if (entry && deviceInfo) {
				deviceInfo = {
					facts: deviceInfo.facts,
					report: assessDevice(deviceInfo.facts, entry.sizeBytes),
				};
			}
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
