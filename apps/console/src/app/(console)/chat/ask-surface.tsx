"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { CHAT_ACCESS_ENDED, CHAT_SIGN_IN_AGAIN } from "../../../lib/ask/harness/failure-words.ts";
import { Button } from "../components/button.tsx";
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { AskModelPrompt } from "@/components/ask/ask-model-prompt.tsx";
import { AskModelSettings } from "@/components/ask/ask-model-settings.tsx";
import { AskThread } from "@/components/ask/ask-thread.tsx";
import {
	type EngineModelProvider,
	releaseWhenHiddenLong,
} from "@/lib/ask/engine/index.ts";
import { runsOn } from "@/lib/ask/engine/device-check.ts";
import { createModelGate } from "@/lib/ask/engine/model-gate.ts";
import { createAskHarness } from "@/lib/ask/harness/harness.ts";
import { createMcpClient } from "@/lib/ask/harness/mcp-client.ts";
import { selectReadOnlyTools } from "@/lib/ask/harness/tool-set.ts";
import { estimateToolPromptTokens } from "@/lib/ask/harness/tool-prompt.ts";
import type { McpFetch } from "@/lib/ask/harness/types.ts";
import { ASK_MCP_ENDPOINT } from "@/lib/ask/mcp/transport.ts";
import { DATACONNECT_READ_TOOL_NAMES } from "@/lib/ask/records/read-tool-names.ts";
import { extractRecordRefs } from "@/lib/ask/records/record-refs.ts";

// On its own line so the tap target is 44px tall on a phone.
const LINK_CLASS = "block min-h-11 py-2.5 underline";
const SIGN_IN_HREF = `/owner/login?return_to=${encodeURIComponent("/chat")}`;

// The browser's own same-origin session authorises this; no credential is held here.
const mcpFetch: McpFetch = (url, init) =>
	fetch(url, { ...init, cache: "no-store", credentials: "same-origin" });

export function AskSurface({ provider }: { provider: EngineModelProvider }) {
	const gate = useMemo(() => createModelGate(provider), [provider]);
	const harness = useMemo(
		() =>
			createAskHarness({
				countRecords: (structured) => extractRecordRefs(structured).length,
				fallbackReadToolNames: DATACONNECT_READ_TOOL_NAMES,
				model: gate.model,
				settings: () => {
					const id = provider.getSnapshot().selectedId;
					return {
						...provider.getSettings(id),
						contextTokens: provider.contextTokens(id),
					};
				},
				transport: { fetch: mcpFetch, url: ASK_MCP_ENDPOINT },
			}),
		[gate, provider],
	);

	// Find out what this device can run and what is already on it; free the engine's memory when the page goes away.
	useEffect(() => {
		void provider.refresh();
		const stopWatching = releaseWhenHiddenLong(provider);
		return () => {
			stopWatching();
			harness.stop();
			void provider.release();
		};
	}, [provider, harness]);

	// The harness reports that the server ended Ask's access (signed out in
	// another tab, session expired). Clear everything it held and say so.
	const [accessEnded, setAccessEnded] = useState(false);
	const ended = useSyncExternalStore(
		harness.subscribe,
		() => harness.exchanges.some((e) => e.status === "access-ended"),
		() => false,
	);
	// Latched during render: resetting clears the exchange that said so, and the notice must outlast it.
	if (ended && !accessEnded) {
		setAccessEnded(true);
	}
	useEffect(() => {
		if (ended) {
			harness.reset();
		}
	}, [ended, harness]);

	const waiting = useSyncExternalStore(
		gate.subscribe,
		gate.getWaiting,
		() => false,
	);
	const snapshot = useSyncExternalStore(
		provider.subscribe,
		provider.getSnapshot,
		provider.getSnapshot,
	);
	const modelStatus = snapshot.statuses[snapshot.selectedId];
	const loadProgress = modelStatus?.kind === "loading" ? modelStatus.progress : null;
	const downloadForQuestion = useCallback(async () => {
		await provider.download(provider.getSnapshot().selectedId);
		const kind = provider.getSnapshot().statuses[provider.getSnapshot().selectedId]?.kind;
		return kind === "on-device" || kind === "ready";
	}, [provider]);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const toolTokenCounts = useToolTokenCounts(settingsOpen);

	return (
		<AskThread
			aboveComposer={
				<AskModelPrompt
					onNotNow={gate.decline}
					provider={provider}
					waiting={waiting}
				/>
			}
			awaitingDownload={waiting}
			blocked={accessEnded ? <AccessEnded /> : undefined}
			harness={harness}
			loadProgress={loadProgress}
			headerAction={
				<Button tone="link"
					aria-expanded={settingsOpen}
					className="min-h-11 text-primary text-sm"
					onClick={() => setSettingsOpen((open) => !open)}
					type="button"
				>
					{settingsOpen ? "Back to Chat" : "Model settings"}
				</Button>
			}
			onCompose={
				!(settingsOpen || accessEnded) &&
				snapshot.device &&
				snapshot.device.report.verdict !== "will-not-run" &&
				modelStatus?.kind === "on-device" &&
				modelStatus.verified &&
				!modelStatus.loadError
					? provider.load
					: undefined
			}
			onDownload={downloadForQuestion}
			runsOn={runsOn(snapshot.device?.facts)}
			panel={
				settingsOpen ? (
					<AskModelSettings
						provider={provider}
						toolTokenCounts={toolTokenCounts}
					/>
				) : undefined
			}
		/>
	);
}

function AccessEnded() {
	return (
		<>
			{CHAT_ACCESS_ENDED}{" "}
			<a className={LINK_CLASS} href={SIGN_IN_HREF}>
				{CHAT_SIGN_IN_AGAIN}
			</a>
		</>
	);
}

/** The size of the server's tool list in each mode, counted once the settings are first opened. */
function useToolTokenCounts(wanted: boolean) {
	const [counts, setCounts] = useState<{ full: number; short: number }>();
	useEffect(() => {
		if (!wanted || counts) return;
		const abort = new AbortController();
		createMcpClient({ fetch: mcpFetch, url: ASK_MCP_ENDPOINT })
			.listTools(abort.signal)
			.then((tools) => {
				const read = selectReadOnlyTools(tools, DATACONNECT_READ_TOOL_NAMES);
				setCounts({
					full: estimateToolPromptTokens(read, "full"),
					short: estimateToolPromptTokens(read, "short"),
				});
			})
			.catch(() => undefined);
		return () => abort.abort();
	}, [wanted, counts]);
	return counts;
}
