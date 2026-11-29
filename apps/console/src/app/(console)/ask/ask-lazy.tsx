"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import dynamic from "next/dynamic";
import { noModelProvider } from "@/lib/ask/model-provider.ts";

/**
 * Loads the Ask surface when this page opens, so the chat library is not part
 * of any other console page. The browser tests build with
 * `NEXT_PUBLIC_ASK_E2E=1` to swap in a scripted model; a normal build drops
 * that branch and the scripted model with it.
 */
const AskSurface = dynamic(
	async () => {
		const { AskSurface: Surface } = await import("./ask-surface.tsx");
		const provider =
			process.env.NEXT_PUBLIC_ASK_E2E === "1"
				? (await import("./ask-e2e-provider.ts")).scriptedProvider
				: noModelProvider;
		return function AskWithProvider() {
			return <Surface provider={provider} />;
		};
	},
	{
		loading: () => (
			<p className="p-6 text-muted-foreground text-sm">Opening Ask…</p>
		),
		ssr: false,
	},
);

export function AskLazy() {
	return <AskSurface />;
}
