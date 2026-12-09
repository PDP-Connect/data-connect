// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Input } from "@pdpp/operator-ui/ui/input";
import { Button } from "../../app/(console)/components/button.tsx";
import { formatCount } from "@pdpp/display/plain-words";
import { usePersonDate } from "../../app/(console)/history/person-date-context.tsx";
import { useState, useSyncExternalStore } from "react";
import type {
	EngineModelProvider,
	ModelStatus,
} from "../../lib/ask/engine/index.ts";
import { isCustom, type ModelEntry } from "../../lib/ask/engine/models.ts";
import { ProgressBar } from "./progress-bar.tsx";
import { downloadedGb, modelDownloadSize } from "./size-words.ts";

const VERDICT_WORDS = {
	"may-be-slow": "May be slow here",
	"should-run": "Should run here",
	"will-not-run": "Will not run here",
} as const;

/** Where a model comes from: "From LiquidAI on Hugging Face"; a custom address shows its host. */
const source = (engineModel: string) =>
	engineModel.startsWith("https://")
		? `From ${new URL(engineModel).host}`
		: `From ${engineModel.split("/")[0]} on Hugging Face`;
const percent = (loaded: number, total: number) =>
	total > 0 ? Math.min(100, Math.floor((loaded / total) * 100)) : 0;

const buttonClass =
	"inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-border px-4 text-sm disabled:opacity-50";

export interface AskModelSettingsProps {
	provider: EngineModelProvider;
	/** Tokens the tool list takes in each mode, when the page can count them (`estimateToolPromptTokens`). */
	toolTokenCounts?: { full: number; short: number };
}

/** Where the person picks, downloads and tunes the model that runs on this device. */
export function AskModelSettings({
	provider,
	toolTokenCounts,
}: AskModelSettingsProps) {
	const { language } = usePersonDate();
	const snap = useSyncExternalStore(
		provider.subscribe,
		provider.getSnapshot,
		provider.getSnapshot,
	);
	const entry =
		snap.entries.find((e) => e.id === snap.selectedId) ?? snap.entries[0];
	if (!entry) return null;
	const status: ModelStatus = snap.statuses[entry.id] ?? { kind: "absent" };
	const settings = provider.getSettings(entry.id);
	const working =
		status.kind === "checking-storage" ||
		status.kind === "downloading" ||
		status.kind === "verifying" ||
		status.kind === "loading";

	return (
		<section aria-label="On-device model" className="space-y-4 text-sm">
			<p className="text-muted-foreground">
				Chat runs a small model on this device. Your questions and records stay
				here; nothing is sent to a model provider.
			</p>

			{snap.entries.length === 1 ? (
				<div data-ask-model="">
					<p className="font-medium">Model</p>
					<ModelFacts entry={entry} />
				</div>
			) : (
				<fieldset className="space-y-2">
					<legend className="font-medium">Model</legend>
					{snap.entries.map((e) => (
						<label
							className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2"
							key={e.id}
						>
							<input
								checked={e.id === entry.id}
								className="mt-1 size-4"
								disabled={working}
								name="ask-model"
								onChange={() => provider.select(e.id)}
								type="radio"
							/>
							<span className="min-w-0 flex-1">
								<ModelFacts entry={e} />
							</span>
						</label>
					))}
				</fieldset>
			)}

			<StatusBlock
				entryId={entry.id}
				provider={provider}
				size={entry.sizeBytes}
				status={status}
			/>

			{snap.device ? (
				<p data-ask-device-check={snap.device.report.verdict}>
					<span className="font-medium">
						{VERDICT_WORDS[snap.device.report.verdict]}.
					</span>{" "}
					{snap.device.report.reason}
				</p>
			) : (
				<Button tone="outlined"
					className={buttonClass}
					onClick={() => void provider.refresh()}
					type="button"
				>
					Check this device
				</Button>
			)}

			<div className="space-y-3">
				{entry.thinking.switchable ? (
					<label className="flex min-h-11 items-center gap-3">
						<input
							checked={settings.thinking}
							className="size-4"
							onChange={(e) =>
								provider.setSettings(entry.id, { thinking: e.target.checked })
							}
							type="checkbox"
						/>
						<span>
							Let the model think before it answers
							<span className="block text-muted-foreground text-xs">
								Slower, and it finds the right tool more often on the stock
								model.
							</span>
						</span>
					</label>
				) : null}

				<fieldset className="rr-g-stack">
					<legend className="font-medium">Conversation memory</legend>
					{MEMORY_CHOICES.map(([choice, label, line]) => (
						<label className="flex min-h-11 items-center gap-3" key={choice}>
							<input
								checked={provider.conversationMemory(entry.id) === choice}
								className="size-4"
								name="ask-conversation-memory"
								onChange={() =>
									provider.setSettings(entry.id, { conversationMemory: choice })
								}
								type="radio"
							/>
							<span>
								{label}
								<span className="rr-g-second block">
									{line}
								</span>
							</span>
						</label>
					))}
					<p className="rr-g-second">
						Longer memory keeps more of the conversation but long chats take
						longer to start answering.
					</p>
					{snap.statuses[entry.id]?.kind === "loading" ? (
						<p className="rr-g-second" role="status">
							Loading the model again with the new memory.
						</p>
					) : null}
				</fieldset>

				<fieldset className="rr-g-stack">
					<legend className="font-medium">Tool descriptions</legend>
					{(["full", "short"] as const).map((mode) => (
						<label className="flex min-h-11 items-center gap-3" key={mode}>
							<input
								checked={settings.toolDescriptionMode === mode}
								className="size-4"
								name="ask-tool-mode"
								onChange={() =>
									provider.setSettings(entry.id, { toolDescriptionMode: mode })
								}
								type="radio"
							/>
							<span>
								{mode === "full" ? "Full" : "Short"}
								{toolTokenCounts ? (
									<span className="text-muted-foreground">
										{" "}
										(about {formatCount(toolTokenCounts[mode], language)} tokens)
									</span>
								) : null}
								<span className="block text-muted-foreground text-xs">
									{mode === "full"
										? "The server's own descriptions. Most reliable."
										: "First sentence only. Faster to start on a slow device."}
								</span>
							</span>
						</label>
					))}
				</fieldset>

				<details>
					<summary className="flex min-h-11 cursor-pointer items-center">
						Sampling
					</summary>
					<div className="grid grid-cols-2 gap-3 pb-2">
						<NumberField
							label="Temperature"
							min={0}
							onChange={(temperature) =>
								provider.setSettings(entry.id, { temperature })
							}
							step={0.05}
							value={settings.temperature}
						/>
						<NumberField
							label="Top k"
							min={0}
							onChange={(topK) => provider.setSettings(entry.id, { topK })}
							step={1}
							value={settings.topK}
						/>
						<NumberField
							label="Repeat penalty"
							min={1}
							onChange={(repeatPenalty) =>
								provider.setSettings(entry.id, { repeatPenalty })
							}
							step={0.05}
							value={settings.repeatPenalty}
						/>
						<NumberField
							label="Longest answer (tokens)"
							min={64}
							onChange={(maxTokens) =>
								provider.setSettings(entry.id, { maxTokens })
							}
							step={64}
							value={settings.maxTokens}
						/>
					</div>
				</details>
			</div>

			{snap.lastTurn ? (
				<p className="text-muted-foreground text-xs" data-ask-last-turn>
					Last turn:{" "}
					{snap.lastTurn.cachedPromptTokens !== undefined
						? `${snap.lastTurn.cachedPromptTokens} prompt tokens reused, `
						: ""}
					{snap.lastTurn.decodeTokensPerSecond !== undefined
						? `${snap.lastTurn.decodeTokensPerSecond.toFixed(1)} tokens/s writing`
						: "no speed reported"}
				</p>
			) : null}

			<CustomModelForm provider={provider} />
			{isCustom(entry) ? (
				<p className="text-muted-foreground text-xs">
					This model was added by address
					{entry.sha256 ? "" : " and has no checksum, so it is unverified"}.
				</p>
			) : null}
		</section>
	);
}

// Pages are about 650 tokens. What is left for the conversation is the memory minus the reply (6144) and the
// tool list and instructions (about 5,000 with full descriptions): about 5,000, 21,000 and 54,000 tokens.
const MEMORY_CHOICES = [
	["standard", "Standard", "About 8 pages of conversation. Best on a phone."],
	["long", "Long", "About four times as much."],
	[
		"longest",
		"Longest",
		"About ten times as much. Slowest to start on a long chat.",
	],
] as const;

/** A model's name and size, what it is, and where its file comes from. */
function ModelFacts({ entry }: { entry: ModelEntry }) {
	return (
		<>
			<span className="block">
				{entry.label}{" "}
				<span className="text-muted-foreground">({modelDownloadSize(entry.sizeBytes)})</span>
				{entry.sha256 ? null : <span className="ml-2 text-xs">unverified</span>}
			</span>
			<span className="block text-muted-foreground text-xs">
				{entry.description}
			</span>
			<span className="block text-muted-foreground text-xs">
				{source(entry.engineModel)} · {entry.weightsFile}
			</span>
		</>
	);
}

function StatusBlock({
	entryId,
	provider,
	size,
	status,
}: {
	entryId: string;
	provider: EngineModelProvider;
	size: number;
	status: ModelStatus;
}) {
	switch (status.kind) {
		case "absent":
		case "paused":
			return (
				<div className="space-y-1">
					<Button tone="outlined"
						className={buttonClass}
						onClick={() => void provider.download(entryId)}
						type="button"
					>
						{status.kind === "paused"
							? "Resume download"
							: `Download (${modelDownloadSize(size)})`}
					</Button>
					<p className="text-muted-foreground text-xs">
						Stored in this browser on this device. Nothing downloads until you
						tap.
					</p>
				</div>
			);
		case "checking-storage":
		case "downloading":
		case "verifying":
		case "loading": {
			const checkingStorage = status.kind === "checking-storage";
			const saved = status.kind === "verifying" && status.saved;
			const checkedDownload = status.kind === "verifying" && !saved;
			const pct = checkingStorage
				? 0
				: status.kind === "loading"
					? Math.round(status.progress * 100)
					: percent(status.loaded, status.total);
			const label = checkingStorage
				? "Checking storage…"
				: status.kind === "downloading"
					? "Downloading"
					: status.kind === "verifying"
						? saved
							? "Checking the saved model"
							: "Checking the file"
						: "Loading into memory";
			return (
				<div className="space-y-2">
					<p role={checkingStorage ? "status" : undefined}>
						{checkingStorage || checkedDownload ? label : `${label}: ${pct}%`}
						{status.kind === "downloading"
							? ` (${downloadedGb(status.loaded)} of ${modelDownloadSize(size)})`
							: ""}
					</p>
					{checkingStorage ? null : (
						<ProgressBar label={label} percent={checkedDownload ? 100 : pct} />
					)}
					<Button tone="outlined"
						className={buttonClass}
						onClick={() => provider.cancel()}
						type="button"
					>
						Cancel
					</Button>
				</div>
			);
		}
		case "on-device":
		case "ready":
			return (
				<div className="flex flex-wrap items-center gap-2">
					{status.kind === "on-device" && status.loadError ? (
						<p role="alert">{status.loadError}</p>
					) : null}
					<span>
						{status.verified
							? "Downloaded and checked."
							: "On this device. Not checked against a published checksum."}
					</span>
					{status.kind === "on-device" ? (
						<Button tone="outlined"
							className={buttonClass}
							onClick={() => void provider.load()}
							type="button"
						>
							Load
						</Button>
					) : (
						<Button tone="outlined"
							className={buttonClass}
							onClick={() => void provider.release()}
							type="button"
						>
							Free memory
						</Button>
					)}
					<Button tone="outlined"
						className={buttonClass}
						onClick={() => void provider.remove(entryId)}
						type="button"
					>
						Remove from this device
					</Button>
				</div>
			);
		case "error":
			return (
				<div className="space-y-2">
					<p role="alert">{status.message}</p>
					<Button tone="outlined"
						className={buttonClass}
						onClick={() => void provider.download(entryId)}
						type="button"
					>
						Try again
					</Button>
				</div>
			);
	}
}

function NumberField({
	label,
	min,
	onChange,
	step,
	value,
}: {
	label: string;
	min: number;
	onChange: (n: number) => void;
	step: number;
	value: number;
}) {
	return (
		<label className="space-y-1">
			<span className="block text-xs">{label}</span>
			<Input
				className="min-h-11 w-full rounded-md border border-border bg-background px-2"
				min={min}
				onChange={(e) => {
					const n = e.target.valueAsNumber;
					if (Number.isFinite(n)) onChange(n);
				}}
				step={step}
				type="number"
				value={value}
			/>
		</label>
	);
}

function CustomModelForm({ provider }: { provider: EngineModelProvider }) {
	const [url, setUrl] = useState("");
	const [sha, setSha] = useState("");
	const [error, setError] = useState<string | undefined>();
	return (
		<details>
			<summary className="flex min-h-11 cursor-pointer items-center">
				Add a model by address
			</summary>
			<form
				className="space-y-2 pb-2"
				onSubmit={(e) => {
					e.preventDefault();
					setError(undefined);
					provider
						.addCustom(url.trim(), sha.trim() || undefined)
						.then(() => {
							setUrl("");
							setSha("");
						})
						.catch((err: unknown) =>
							setError(err instanceof Error ? err.message : String(err)),
						);
				}}
			>
				<label className="block space-y-1">
					<span className="block text-xs">
						Address of a .gguf file (https only)
					</span>
					<span className="block text-muted-foreground text-xs">
						Works with LFM2, LFM3 and Qwen 3.5 family files, with the tokenizer
						files in the same folder as the .gguf file. Other kinds of model do
						not load.
					</span>
					<Input
						className="min-h-11 w-full rounded-md border border-border bg-background px-2"
						inputMode="url"
						onChange={(e) => setUrl(e.target.value)}
						placeholder="https://example.com/model.gguf"
						value={url}
					/>
				</label>
				<label className="block space-y-1">
					<span className="block text-xs">
						SHA-256 checksum (optional; without it the model is shown as
						unverified)
					</span>
					<Input
						className="min-h-11 w-full rounded-md border border-border bg-background px-2 font-mono"
						onChange={(e) => setSha(e.target.value)}
						value={sha}
					/>
				</label>
				{error ? <p role="alert">{error}</p> : null}
				<Button tone="outlined" className={buttonClass} disabled={!url.trim()} type="submit">
					Add
				</Button>
			</form>
		</details>
	);
}
