// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { verifyDashboardSession } from "../lib/verify-session.ts";
import { AskLazy } from "./ask-lazy.tsx";

export const dynamic = "force-dynamic";

/** Ask: experimental chat over the signed-in person's own records. Off unless `PDPP_ENABLE_CHAT=1` (see layout.tsx). */
export default async function AskPage() {
	await verifyDashboardSession("/chat");
	return (
		<RecordroomShellWithPalette host="this server">
			<ListPage fill title="Chat">
				<AskLazy />
			</ListPage>
		</RecordroomShellWithPalette>
	);
}
