"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Button } from "../../components/button.tsx";

/** Refresh the server-rendered setup plan after an unavailable read. */
export function RetrySourceSetup() {
	const router = useRouter();
	const [pending, startTransition] = useTransition();

	return (
		<Button
			disabled={pending}
			onClick={() =>
				startTransition(async () => {
					await router.refresh();
				})
			}
			tone="filled"
			type="button"
		>
			{pending ? "Checking…" : "Try again"}
		</Button>
	);
}
