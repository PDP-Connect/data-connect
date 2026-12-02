"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, useTransition } from "react";
import { Button, buttonClass } from "../../components/button.tsx";
import { gettingReadyCopy } from "./connect-copy.ts";

/** Refresh the server-rendered setup plan after an unavailable read. */
export function RetrySourceSetup({
	autoCheck = false,
	label = gettingReadyCopy.checkAgain,
	tone = "outlined",
	retryCatalog = false,
}: {
	autoCheck?: boolean;
	label?: string;
	tone?: "outlined" | "plain";
	retryCatalog?: boolean;
}) {
	const router = useRouter();
	const [pending, startTransition] = useTransition();
	const refresh = useCallback(() => startTransition(() => router.refresh()), [router]);
	const retry = useCallback(() => {
		if (!retryCatalog) { refresh(); return; }
		const url = new URL(window.location.href);
		url.searchParams.set("catalog_retry", globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);
		startTransition(() => router.replace(`${url.pathname}${url.search}${url.hash}`));
	}, [refresh, retryCatalog, router]);
	const [remainingChecks, setRemainingChecks] = useState(12);
	useEffect(() => {
		if (!autoCheck || pending || remainingChecks === 0) return;
		const timer = setTimeout(() => {
			setRemainingChecks((remaining) => remaining - 1);
			refresh();
		}, 500);
		return () => clearTimeout(timer);
	}, [autoCheck, pending, refresh, remainingChecks]);
	if (autoCheck && (remainingChecks > 0 || pending)) return null;
	if (tone === "plain") {
		return (
			<button
				className={`${buttonClass({ tone: "link" })} inline-flex min-h-11 items-center underline underline-offset-4`}
				disabled={pending}
				onClick={retry}
				type="button"
			>
				{pending ? "Checking…" : label}
			</button>
		);
	}
	return (
		<Button tone="outlined" disabled={pending} onClick={retry} type="button">
			{pending ? "Checking…" : label}
		</Button>
	);
}
