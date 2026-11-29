"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AskThread } from "@/components/ask/ask-thread.tsx";
import { createAskHarness } from "@/lib/ask/harness/harness.ts";
import type { Model, ModelSettings } from "@/lib/ask/harness/types.ts";
import { ASK_MCP_ENDPOINT } from "@/lib/ask/mcp/transport.ts";
import type { AskModelProvider } from "@/lib/ask/model-provider.ts";
import { DATACONNECT_READ_TOOL_NAMES } from "@/lib/ask/records/read-tool-names.ts";

// On its own line so the tap target is 44px tall on a phone.
const LINK_CLASS = "block min-h-11 py-2.5 underline";
const SIGN_IN_HREF = `/owner/login?return_to=${encodeURIComponent("/ask")}`;

/** Stands in until a model exists: the composer is disabled, so nothing reaches it. */
const noModel: Model = {
	generate: async function* generate() {
		yield {
			message: "Ask needs a model on this device.",
			type: "error" as const,
		};
	},
	name: "none",
};
const defaultSettings: ModelSettings = { thinking: false };

export function AskSurface({ provider }: { provider: AskModelProvider }) {
	const state = provider.getModel();
	const model = state.status === "ready" ? state.model : noModel;
	const settings = state.status === "ready" ? state.settings : defaultSettings;
	const harness = useMemo(
		() =>
			createAskHarness({
				fallbackReadToolNames: DATACONNECT_READ_TOOL_NAMES,
				model,
				settings: () => settings,
				// The browser's own same-origin session authorises this; no credential is held here.
				transport: {
					fetch: (url, init) =>
						fetch(url, {
							...init,
							cache: "no-store",
							credentials: "same-origin",
						}),
					url: ASK_MCP_ENDPOINT,
				},
			}),
		[model, settings],
	);

	// The harness reports that the server ended Ask's access (signed out in
	// another tab, session expired). Clear everything it held and say so.
	const [accessEnded, setAccessEnded] = useState(false);
	const ended = useSyncExternalStore(
		harness.subscribe,
		() => harness.exchanges.some((e) => e.status === "access-ended"),
		() => false,
	);
	useEffect(() => {
		if (ended) {
			harness.reset();
			setAccessEnded(true);
		}
	}, [ended, harness]);

	return (
		<AskThread
			blocked={blockedMessage(state.status, accessEnded)}
			harness={harness}
		/>
	);
}

function blockedMessage(
	status: "none" | "loading" | "ready",
	accessEnded: boolean,
) {
	if (accessEnded) {
		return (
			<>
				Ask's access ended.{" "}
				<a className={LINK_CLASS} href={SIGN_IN_HREF}>
					Sign in again to keep going.
				</a>
			</>
		);
	}
	switch (status) {
		case "none":
			return (
				<>
					Ask needs a model on this device.{" "}
					<a className={LINK_CLASS} href="/settings">
						Choose one in Settings
					</a>
				</>
			);
		case "loading":
			return "Getting Ask's model ready…";
		default:
			return null;
	}
}
