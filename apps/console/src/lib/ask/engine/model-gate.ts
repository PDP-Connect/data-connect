// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Model, ModelEvent } from "../harness/types.ts";
import type { EngineModelProvider } from "./model-manager.ts";

/**
 * The one `Model` the Ask page gives its harness. Each question goes through
 * it: with the on-device model ready it answers; with the model on the device
 * but not loaded it loads it first; with the model not on the device the
 * question waits until the person has chosen to download it (nothing downloads
 * by itself) and is answered when the model is ready. Because the object never
 * changes, choosing, downloading or loading a model does not start a new chat.
 */
/** What a question ends with when the person chose "Not now" to the download. The thread offers a Download button under it. */
export const DOWNLOAD_DECLINED_MESSAGE = "Chat needs the download to answer.";

export interface ModelGate {
	/** Not now: the waiting question ends without an answer. */
	decline(): void;
	getWaiting(): boolean;
	model: Model;
	/** True while a question waits for the download to be allowed or to finish. */
	subscribe(listener: () => void): () => void;
}

export function createModelGate(provider: EngineModelProvider): ModelGate {
	const listeners = new Set<() => void>();
	let waiting = false;
	let decline: (() => void) | undefined;
	const setWaiting = (value: boolean) => {
		if (waiting === value) return;
		waiting = value;
		for (const l of listeners) l();
	};
	const status = () => {
		const snap = provider.getSnapshot();
		return snap.statuses[snap.selectedId] ?? { kind: "absent" as const };
	};

	/** Resolves to a reason when the model will not become ready. */
	function untilOnDevice(
		signal: AbortSignal,
	): Promise<{ message: string; source: "diagnostic" | "provider" } | undefined> {
		return new Promise((resolve) => {
			const initial = status();
			let started = false;
		const finish = (reason?: { message: string; source: "diagnostic" | "provider" }) => {
				off();
				signal.removeEventListener("abort", onAbort);
				decline = undefined;
				resolve(reason);
			};
		const onAbort = () => finish({ message: "Stopped.", source: "diagnostic" });
			const check = () => {
				const s = status();
				if (s.kind === "checking-storage" || s.kind === "downloading" || s.kind === "verifying") started = true;
				if (s.kind === "on-device" || s.kind === "ready") finish();
				else if (s.kind === "error" && s !== initial) {
					finish({ message: s.message, source: "provider" });
				}
				else if (started && (s.kind === "paused" || s.kind === "absent")) {
					finish({
						message: "The download stopped. Send your question again to continue.",
						source: "diagnostic",
					});
				}
			};
			const off = provider.subscribe(check);
			signal.addEventListener("abort", onAbort, { once: true });
			decline = () =>
				finish({ message: DOWNLOAD_DECLINED_MESSAGE, source: "diagnostic" });
			check();
		});
	}

	type NotReady = { message: string; source: "diagnostic" | "provider" };
	const stopped: NotReady = { message: "Stopped.", source: "diagnostic" };

	async function ensureReady(signal: AbortSignal): Promise<NotReady | undefined> {
		const initial = provider.getSnapshot();
		if (!(initial.device && initial.statuses[initial.selectedId])) {
			await provider.refresh();
		}
		if (signal.aborted) {
			return stopped;
		}
		const report = provider.getSnapshot().device?.report;
		if (report?.verdict === "will-not-run") {
			return {
				message: `This device can't work out answers. ${report.reason}`,
				source: "diagnostic",
			};
		}
		const before = status();
		if (before.kind !== "on-device" && before.kind !== "ready" && before.kind !== "loading") {
			setWaiting(true);
			try {
				const reason = await untilOnDevice(signal);
				if (reason) return reason;
			} finally {
				setWaiting(false);
			}
		}
		if (signal.aborted) {
			return stopped;
		}
		const { selectedId } = provider.getSnapshot();
		if (status().kind === "ready") {
			return;
		}
		signal.addEventListener("abort", provider.cancel, { once: true });
		try {
			await provider.load();
		} finally {
			signal.removeEventListener("abort", provider.cancel);
		}
		if (signal.aborted) {
			return stopped;
		}
		if (provider.getSnapshot().selectedId !== selectedId) {
			return { message: "The selected model changed. Send your question again.", source: "diagnostic" };
		}
		const current = status();
		if (current.kind === "error") return { message: current.message, source: "provider" };
		if (current.kind === "absent") {
			return { message: "A saved model file is missing. Send your question again to download it.", source: "diagnostic" };
		}
		if (current.kind === "on-device" && current.loadError) {
			return { message: current.loadError, source: "provider" };
		}
		return provider.getModel().status === "ready"
			? undefined
			: {
					message: "Chat's model is still getting ready. Try again in a moment.",
					source: "diagnostic",
				};
	}

	return {
		decline: () => decline?.(),
		getWaiting: () => waiting,
		model: {
			generate: async function* generate(input): AsyncGenerator<ModelEvent> {
				const reason = await ensureReady(input.signal);
				const state = provider.getModel();
				if (reason || state.status !== "ready") {
					yield {
						message: reason?.message ?? "Chat has no model.",
						source: reason?.source ?? "diagnostic",
						type: "error",
					};
					return;
				}
				yield* state.model.generate(input);
			},
			name: "on-device",
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}
