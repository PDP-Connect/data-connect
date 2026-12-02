// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { selectedAssistant } from "../../(console)/connect/assistants.ts";
import { loadAppsForConnect } from "../../(console)/connect/load-connect-status.ts";
import { rethrowControlFlow } from "../../(console)/lib/control-flow.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const appId = new URL(request.url).searchParams.get("app");
  if (!(appId && selectedAssistant(appId))) {
    return Response.json({ error: "Unknown assistant" }, { status: 400, headers: { "cache-control": "no-store" } });
  }
  try {
    // The ref-client reads verify the current owner's session on every request.
    return Response.json(await loadAppsForConnect(appId, new URL(request.url).searchParams.get("request")), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    rethrowControlFlow(error);
    return Response.json(
      { error: "Connection status unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }
}
