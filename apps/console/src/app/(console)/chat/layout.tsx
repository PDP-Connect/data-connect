// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { isAskEnabled } from "@/lib/ask/ask-flag.ts";

/** With Chat off in Settings > Early features, or when the switches cannot be read, every page under /chat is a 404. */
export default async function AskLayout({ children }: { children: ReactNode }) {
	if (!(await isAskEnabled())) {
		notFound();
	}
	return children;
}
