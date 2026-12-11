// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { getOwnerToken, getRsInternalUrl, readDashboardOwnerSession } from "@/app/(console)/lib/owner-token.ts";
import { whenAskEnabled } from "@/lib/ask/ask-flag.ts";
import { handleConsoleMcp } from "@/lib/ask/mcp/console-mcp-handler.ts";
import { isAllowedConsoleRequestHost } from "@/lib/console-host.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = whenAskEnabled((request: Request) =>
  handleConsoleMcp(request, {
    getOwnerToken: () => getOwnerToken(),
    hasOwnerSession: () => readDashboardOwnerSession(),
    isAllowedHost: isAllowedConsoleRequestHost,
    log: (line) => console.info("pdpp_chat_mcp", JSON.stringify(line)),
    rsUrl: getRsInternalUrl(),
  })
);

// MCP clients may probe GET/DELETE; the handler answers 405 for anything but POST.
export const GET = POST;
export const DELETE = POST;
