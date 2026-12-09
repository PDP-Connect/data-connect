"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import dynamic from "next/dynamic";
import { BoundedLoading } from "../components/bounded-loading.tsx";

/**
 * Loads the Ask surface when this page opens, so the chat library and the
 * on-device engine are not part of any other console page. The browser tests
 * build with `NEXT_PUBLIC_ASK_E2E=1` to swap in a scripted model; a normal
 * build drops that branch and the scripted model with it.
 */
const AskSurface = dynamic(
	async () => {
		const { AskSurface: Surface } = await import("./ask-surface.tsx");
		const provider =
			process.env.NEXT_PUBLIC_ASK_E2E === "1"
				? (await import("./ask-e2e-provider.ts")).scriptedProvider()
				: (await import("@/lib/ask/engine/index.ts")).createEngineModelProvider();
		return function AskWithProvider() {
			return <Surface provider={provider} />;
		};
	},
	{
		loading: () => (
			<BoundedLoading><p className="p-6 text-muted-foreground text-sm" role="status">Opening Chat…</p></BoundedLoading>
		),
		ssr: false,
	},
);

export function AskLazy() {
	return <AskSurface />;
}
