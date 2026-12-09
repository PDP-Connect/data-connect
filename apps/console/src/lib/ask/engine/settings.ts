// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ToolDescriptionMode } from "../harness/tool-prompt.ts";
import type { ModelSettings } from "../harness/types.ts";
import type { ModelEntry } from "./models.ts";
import { DEFAULT_MODEL_ID } from "./models.ts";

export type { ToolDescriptionMode };

/** How much of the conversation the model holds at once. Longer keeps more but is slower to start answering. */
export type ConversationMemory = "standard" | "long" | "longest";

export const CONVERSATION_MEMORY_TOKENS: Record<ConversationMemory, number> = {
	longest: 65_536,
	long: 32_768,
	standard: 16_384,
};

const SMALL_SCREEN_PX = 600;

/**
 * The memory a device starts with: Standard on a phone-size touch screen and
 * wherever the device is not known, Long elsewhere. Only facts the browser
 * states plainly are used, since longer memory has not been measured on phones.
 */
export function defaultConversationMemory(device: {
	mobile?: boolean;
	screenShortSidePx?: number;
	touch?: boolean;
}): ConversationMemory {
	if (
		device.mobile !== false ||
		device.touch === undefined ||
		device.screenShortSidePx === undefined
	) {
		return "standard";
	}
	return device.touch && device.screenShortSidePx < SMALL_SCREEN_PX
		? "standard"
		: "long";
}

/** What the person can change per model. `ModelSettings` is what the harness reads; the mode is applied when the tool list is built. */
export interface EngineSettings extends ModelSettings {
	/** Left out until the person chooses: the device decides (see defaultConversationMemory). */
	conversationMemory?: ConversationMemory;
	maxTokens: number;
	repeatPenalty: number;
	temperature: number;
	toolDescriptionMode: ToolDescriptionMode;
	topK: number;
}

export const SETTINGS_KEY = "ask.model-settings.v1";

/** Only what is different from the model's defaults is stored, so a changed default reaches people who never touched it. */
export interface CustomModelRecord {
	sha256?: string;
	sizeBytes: number;
	url: string;
}

export interface VerifiedRecord {
	bytes: number;
	sha256: string;
}

type Stored = {
	custom?: CustomModelRecord[];
	models?: Record<string, Partial<EngineSettings>>;
	selected?: string;
	verified?: Record<string, VerifiedRecord>;
};

export function defaultSettings(entry: ModelEntry): EngineSettings {
	return {
		maxTokens: entry.maxTokens,
		repeatPenalty: entry.sampling.repeatPenalty,
		temperature: entry.sampling.temperature,
		thinking: entry.thinking.default,
		toolDescriptionMode: entry.toolDescriptionMode ?? "full",
		topK: entry.sampling.topK,
		...(entry.sampling.topP === undefined ? {} : { topP: entry.sampling.topP }),
	};
}

const finite = (v: unknown, min: number, max: number): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

/** Keeps only valid values; anything else falls back to the default. */
function sanitize(raw: unknown): Partial<EngineSettings> {
	const r = (typeof raw === "object" && raw ? raw : {}) as Record<
		string,
		unknown
	>;
	const out: Partial<EngineSettings> = {};
	if (typeof r.thinking === "boolean") out.thinking = r.thinking;
	if (
		r.conversationMemory === "standard" ||
		r.conversationMemory === "long" ||
		r.conversationMemory === "longest"
	) {
		out.conversationMemory = r.conversationMemory;
	}
	if (r.toolDescriptionMode === "full" || r.toolDescriptionMode === "short") {
		out.toolDescriptionMode = r.toolDescriptionMode;
	}
	if (finite(r.temperature, 0, 2)) out.temperature = r.temperature;
	if (finite(r.topP, 0.01, 1)) out.topP = r.topP;
	if (finite(r.topK, 1, 1000) && Number.isInteger(r.topK)) out.topK = r.topK;
	if (finite(r.repeatPenalty, 0.5, 2)) out.repeatPenalty = r.repeatPenalty;
	if (finite(r.maxTokens, 16, 32_768) && Number.isInteger(r.maxTokens)) {
		out.maxTokens = r.maxTokens;
	}
	return out;
}

function read(storage: Pick<Storage, "getItem">): Stored {
	try {
		const parsed = JSON.parse(storage.getItem(SETTINGS_KEY) ?? "{}");
		return typeof parsed === "object" && parsed ? parsed : {};
	} catch {
		return {};
	}
}

export interface SettingsStore {
	/** Models the person added by address; kept so they are still listed after a reload. */
	customModels(): CustomModelRecord[];
	forgetCustom(url: string): void;
	rememberCustom(record: CustomModelRecord): void;
	get(entry: ModelEntry): EngineSettings;
	/** Remembers which model the person chose. */
	selected(): string;
	select(id: string): void;
	/** The hash of the file that was checked when it was downloaded; kept so a reload need not hash a gigabyte again. */
	verified(id: string): VerifiedRecord | undefined;
	markVerified(id: string, record: VerifiedRecord | undefined): void;
	/** `undefined` for a field puts it back to the default. */
	set(
		entry: ModelEntry,
		patch: { [K in keyof EngineSettings]?: EngineSettings[K] | undefined },
	): void;
}

export function createSettingsStore(
	storage: Pick<Storage, "getItem" | "setItem">,
): SettingsStore {
	const write = (next: Stored) => {
		try {
			storage.setItem(SETTINGS_KEY, JSON.stringify(next));
		} catch {
			// Private mode or a full disk: settings last until the page closes.
		}
	};
	return {
		customModels() {
			const list = read(storage).custom;
			return Array.isArray(list)
				? list.filter((c) => typeof c?.url === "string")
				: [];
		},
		forgetCustom(url) {
			const stored = read(storage);
			write({
				...stored,
				custom: (stored.custom ?? []).filter((c) => c.url !== url),
			});
		},
		get(entry) {
			return {
				...defaultSettings(entry),
				...sanitize(read(storage).models?.[entry.id]),
			};
		},
		rememberCustom(record) {
			const stored = read(storage);
			const others = (stored.custom ?? []).filter((c) => c.url !== record.url);
			write({ ...stored, custom: [...others, record] });
		},
		markVerified(id, record) {
			const stored = read(storage);
			const rest = { ...stored.verified };
			delete rest[id];
			write({ ...stored, verified: record ? { ...rest, [id]: record } : rest });
		},
		select(id) {
			write({ ...read(storage), selected: id });
		},
		selected() {
			return read(storage).selected ?? DEFAULT_MODEL_ID;
		},
		verified(id) {
			const v = read(storage).verified?.[id];
			return v && typeof v.sha256 === "string" && typeof v.bytes === "number"
				? v
				: undefined;
		},
		set(entry, patch) {
			const stored = read(storage);
			const merged: Record<string, unknown> = { ...stored.models?.[entry.id] };
			for (const [key, value] of Object.entries(patch)) {
				if (value === undefined) delete merged[key];
				else merged[key] = value;
			}
			const kept = sanitize(merged) as Record<string, unknown>;
			const defaults = defaultSettings(entry) as unknown as Record<
				string,
				unknown
			>;
			for (const key of Object.keys(kept)) {
				if (kept[key] === defaults[key]) delete kept[key];
			}
			write({ ...stored, models: { ...stored.models, [entry.id]: kept } });
		},
	};
}
