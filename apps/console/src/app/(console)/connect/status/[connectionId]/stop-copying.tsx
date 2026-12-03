"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { cancelRunAction } from "../../../syncs/[runId]/actions.ts";
import { NO_NAME_FALLBACK } from "../../../lib/connection-display-name.ts";
import { WentWrong } from "../../../sources/add/connect-parts.tsx";
import { firstSyncWords as words } from "../../../lib/source-status-words.ts";
import { Button, buttonClass } from "../../../components/button.tsx";
export function StopCopying({
	intent = "sync",
	name,
	runId,
	preview = false,
}: {
	intent?: "copy" | "sync";
	name: string;
	runId: string;
	preview?: boolean;
}) {
	const router = useRouter();
	const [confirming, setConfirming] = useState(false);
	const [pending, startTransition] = useTransition();
	const [message, setMessage] = useState<string | null>(null);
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
				setMessage(result.message);
				return;
			}
			setConfirming(false);
			router.refresh();
		});
	}
	return (
		<div>
			{message ? (
				<>
					<p role="alert">Couldn’t stop the sync. Try again.</p>
					{intent === "sync" ? <WentWrong message={message} /> : null}
				</>
			) : null}
			{confirming ? (
				<StopCopyingQuestion
					intent={intent}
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
					{intent === "copy" ? words.stopCopying : "Stop"}
				</button>
			)}
		</div>
	);
}
export function StopCopyingQuestion({
	intent = "sync",
	name,
	onKeepGoing,
	onStop,
	pending = false,
}: {
	intent?: "copy" | "sync";
	name: string;
	onKeepGoing: () => void;
	onStop: () => void;
	pending?: boolean;
}) {
	const source = name.trim() && name !== NO_NAME_FALLBACK ? name : null;
	const title = intent === "copy" ? words.stopQuestion(source) : `Stop syncing ${source ?? NO_NAME_FALLBACK}?`;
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
