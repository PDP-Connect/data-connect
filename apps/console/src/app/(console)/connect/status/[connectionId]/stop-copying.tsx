"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { cancelRunAction } from "../../../syncs/[runId]/actions.ts";
import { NO_NAME_FALLBACK } from "../../../lib/connection-display-name.ts";
import { firstSyncWords as words } from "../../../lib/source-status-words.ts";
import { Button, buttonClass } from "../../../components/button.tsx";
export function StopCopying({
	name,
	runId,
	preview = false,
}: {
	name: string;
	runId: string;
	preview?: boolean;
}) {
	const router = useRouter();
	const [confirming, setConfirming] = useState(false);
	const [pending, startTransition] = useTransition();
	const [stopFailed, setStopFailed] = useState(false);
	function stop() {
		if (preview) {
			setConfirming(false);
			return;
		}
		startTransition(async () => {
			const result = await cancelRunAction(runId);
			if (
				!result.ok &&
				result.kind !== "already_terminal" &&
				result.kind !== "no_active_run"
			) {
				setStopFailed(true);
				return;
			}
			setConfirming(false);
			router.refresh();
		});
	}
	return (
		<div>
			{stopFailed ? <p role="alert">Couldn’t stop the sync. Try again.</p> : null}
			{confirming ? (
				<StopCopyingQuestion
					name={name}
					onKeepGoing={() => setConfirming(false)}
					onStop={stop}
					pending={pending}
				/>
			) : (
				<button
					className={buttonClass({ tone: "outlined" })}
					onClick={() => setConfirming(true)}
					type="button"
				>
					{words.stopCopying}
				</button>
			)}
		</div>
	);
}
export function StopCopyingQuestion({
	name,
	onKeepGoing,
	onStop,
	pending = false,
}: {
	name: string;
	onKeepGoing: () => void;
	onStop: () => void;
	pending?: boolean;
}) {
	const title = words.stopQuestion(name.trim() && name !== NO_NAME_FALLBACK ? name : null);
	return (
		<div
			aria-label={title}
			className="grid gap-3 rounded-md border border-border p-4"
			role="alertdialog"
		>
			<p>{title} DataConnect keeps the records already copied.</p>
			<div className="flex gap-2">
				<Button tone="danger"
					disabled={pending}
					onClick={onStop}
					type="button"
				>
					{pending ? "Stopping…" : "Stop"}
				</Button>
				<Button tone="outlined"
					disabled={pending}
					onClick={onKeepGoing}
					type="button"
				>
					Keep going
				</Button>
			</div>
		</div>
	);
}
