// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button } from "../../app/(console)/components/button.tsx";
import { useSyncExternalStore } from "react";
import type { EngineModelProvider } from "../../lib/ask/engine/index.ts";
import { ProgressBar } from "./progress-bar.tsx";
import { modelDownloadSize } from "./size-words.ts";

const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;

/** Where the weights come from, in words: a Hugging Face repository, or the host of a custom address. */
function downloadHost(engineModel: string): string {
	try {
		return new URL(engineModel).host;
	} catch {
		return "Hugging Face";
	}
}

const button = "min-h-11 min-w-11 rounded-md border border-border px-4 text-sm";
const primary = `${button} bg-primary font-medium text-primary-foreground`;

/**
 * Above the composer when a question is waiting for the on-device model, or
 * while it downloads or loads. Nothing downloads until Download is tapped.
 */
export function AskModelPrompt({
	onNotNow,
	provider,
	waiting,
}: {
	onNotNow: () => void;
	provider: EngineModelProvider;
	/** A question is waiting for the download to be allowed. */
	waiting: boolean;
}) {
	const snap = useSyncExternalStore(
		provider.subscribe,
		provider.getSnapshot,
		provider.getSnapshot,
	);
	const entry = snap.entries.find((e) => e.id === snap.selectedId);
	const status = snap.statuses[snap.selectedId] ?? { kind: "absent" as const };
	if (!entry) return null;

	let body: React.ReactNode = null;
	if (status.kind === "downloading" || status.kind === "verifying") {
		const checking = status.kind === "verifying";
		const saved = status.kind === "verifying" && status.saved;
		body = (
			<>
				<p className="font-medium">
					{saved
						? "Checking the saved model"
						: checking
							? "Checking the download"
							: "Downloading for answers on this device"}
				</p>
				{checking ? null : (
					<p className="text-muted-foreground">
						{mb(status.loaded)} of {modelDownloadSize(entry.sizeBytes)} · Keep this page open
					</p>
				)}
				<ProgressBar
					label={saved ? "Saved model check progress" : "Download progress"}
					percent={
						checking && !saved
							? 100
							: status.total > 0
								? (status.loaded / status.total) * 100
								: 0
					}
				/>
				<div>
					<Button tone="outlined"
						className={button}
						onClick={() => provider.cancel()}
						type="button"
					>
						Cancel
					</Button>
				</div>
			</>
		);
	} else if (status.kind === "checking-storage") {
		body = (
			<>
				<p role="status">Checking storage…</p>
				<Button tone="outlined" className={button} onClick={() => provider.cancel()} type="button">
					Cancel
				</Button>
			</>
		);
	} else if (status.kind === "loading") {
		body = <p>Preparing Chat to answer…</p>;
	} else if (status.kind === "on-device" && status.loadError) {
		body = <p role="alert">{status.loadError}</p>;
	} else if (status.kind === "error" && !waiting) {
		body = <p role="alert">{status.message}</p>;
	} else if (waiting) {
		body = (
			<>
				<p className="text-muted-foreground">
					Answers are worked out on this device. Searches go to your
					DataConnect.
				</p>
				<p className="font-medium">
					Download for answers on this device · {modelDownloadSize(entry.sizeBytes)} · from{" "}
					{downloadHost(entry.engineModel)} · one time
				</p>
				{status.kind === "error" ? <p role="alert">{status.message}</p> : null}
				<div className="flex gap-2">
					<button
						className={primary}
						onClick={() => void provider.download(entry.id)}
						type="button"
					>
						{status.kind === "paused" ? "Resume download" : "Download"}
					</button>
					<Button tone="outlined" className={button} onClick={onNotNow} type="button">
						Not now
					</Button>
				</div>
			</>
		);
	}
	return body ? (
		<div
			className="mb-2 shrink-0 space-y-2 rounded-md border border-border bg-card p-3 text-sm"
			data-ask-model-prompt=""
		>
			{body}
		</div>
	) : null;
}
