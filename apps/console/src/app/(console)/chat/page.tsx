// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { verifyDashboardSession } from "../lib/verify-session.ts";
import { AskLazy } from "./ask-lazy.tsx";

export const dynamic = "force-dynamic";

/** Chat is shown only when the server's Early features setting allows it. */
export default async function AskPage() {
	await verifyDashboardSession("/chat");
	return (
		<RecordroomShellWithPalette host="this server">
			<ListPage fill title={<>Chat <span className="text-muted-foreground">Early</span></>}>
				<AskLazy />
			</ListPage>
		</RecordroomShellWithPalette>
	);
}
