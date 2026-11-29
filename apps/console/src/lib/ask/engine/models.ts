// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The models Ask offers: the one list. Everything else (the picker, the
 * download check, the defaults) reads it. Add a model by adding an entry; the
 * engine must run its architecture (see the PR for what was tried).
 */

export interface SamplingDefaults {
	repeatPenalty: number;
	temperature: number;
	topK: number;
	/** Left out where the model card sets none. */
	topP?: number;
}

export interface ModelEntry {
	description: string;
	/** What the engine loads: a Hugging Face repository, or an https URL to a .gguf file. */
	engineModel: string;
	id: string;
	label: string;
	/** Default max tokens per model turn (thinking counts). */
	maxTokens: number;
	sampling: SamplingDefaults;
	/** Lower-case hex, 64 characters. Absent for a custom model: it is then shown as unverified. */
	sha256?: string;
	sizeBytes: number;
	/** Whether the model can switch thinking, and whether it starts on. */
	thinking: { default: boolean; switchable: boolean };
	/** The weights file the engine picks from the repository. */
	weightsFile: string;
}

export const MODELS: readonly ModelEntry[] = [
	{
		description:
			"Liquid LFM3 1.7B, quantization-aware 4-bit build. Best first-call reliability measured so far.",
		engineModel: "LiquidAI/LFM3-1.7B-GGUF",
		id: "liquid-lfm3-1.7b-qad-q4_0",
		label: "Liquid LFM3 1.7B (QAD Q4_0)",
		maxTokens: 2048,
		sampling: { repeatPenalty: 1.1, temperature: 0.1, topK: 50 },
		sha256: "43a7d09a0e9cba91b63eb7052488b9564569bddfd65754d2e426465e572a7452",
		sizeBytes: 1_049_615_680,
		thinking: { default: true, switchable: true },
		weightsFile: "LFM3-1.7B-QAD-Q4_0.gguf",
	},
	{
		description:
			"LiraNuna's tool-calling refinement of LFM3 1.7B, 4-bit K-quant. Its published score is with thinking off; with thinking on it wandered in 2 of 3 trial runs.",
		engineModel: "LiraNuna/LFM3-1.7B-GGUF",
		id: "liranuna-lfm3-1.7b-q4_k_m",
		label: "LiraNuna LFM3 1.7B (Q4_K_M)",
		maxTokens: 2048,
		sampling: { repeatPenalty: 1.1, temperature: 0.1, topK: 50 },
		sha256: "22ad792396e9579d84b65637cee58543c182548373a626c7f2d9c734c02a89d3",
		sizeBytes: 1_099_627_072,
		thinking: { default: false, switchable: true },
		weightsFile: "LFM3-1.7B-Q4_K_M.gguf",
	},
];

export const DEFAULT_MODEL_ID = "liquid-lfm3-1.7b-qad-q4_0";

export const CUSTOM_ID_PREFIX = "custom:";

export function modelById(id: string): ModelEntry | undefined {
	return MODELS.find((m) => m.id === id);
}

export class CustomModelError extends Error {}

/**
 * A model the person typed in: the URL of a .gguf file over https, with the
 * tokenizer files in the same folder (the engine's rule). The hash is optional;
 * without it nothing can be checked and the picker says "unverified".
 */
export function customModelEntry(
	rawUrl: string,
	sha256: string | undefined,
	sizeBytes = 0,
): ModelEntry {
	let url: URL;
	try {
		url = new URL(rawUrl.trim());
	} catch {
		throw new CustomModelError("That is not a web address.");
	}
	if (url.protocol !== "https:") {
		throw new CustomModelError("The address must start with https://.");
	}
	if (url.username || url.password) {
		throw new CustomModelError("The address must not contain a password.");
	}
	const weightsFile = decodeURIComponent(url.pathname.split("/").pop() ?? "");
	if (!weightsFile.toLowerCase().endsWith(".gguf")) {
		throw new CustomModelError("The address must point to a .gguf file.");
	}
	const hash = sha256?.trim().toLowerCase();
	if (hash && !/^[0-9a-f]{64}$/.test(hash)) {
		throw new CustomModelError(
			"The checksum must be 64 hexadecimal characters, or left empty.",
		);
	}
	url.hash = "";
	return {
		description: "A model from an address you entered.",
		engineModel: url.toString(),
		id: `${CUSTOM_ID_PREFIX}${url.toString()}`,
		label: weightsFile,
		maxTokens: 2048,
		sampling: { repeatPenalty: 1.1, temperature: 0.1, topK: 50 },
		...(hash ? { sha256: hash } : {}),
		sizeBytes,
		thinking: { default: false, switchable: true },
		weightsFile,
	};
}

export function isCustom(entry: ModelEntry): boolean {
	return entry.id.startsWith(CUSTOM_ID_PREFIX);
}
