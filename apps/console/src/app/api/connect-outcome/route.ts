// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { findApprovalOutcome } from "../../(console)/lib/ref-client.ts";
import { rethrowControlFlow } from "../../(console)/lib/control-flow.ts";
import { isConnectRequestId } from "../../(console)/lib/connect-request-id.ts";

export const dynamic = "force-dynamic";

// One not-found response for a malformed id and for an unknown one, so the
// caller cannot tell them apart and a malformed id never reaches the server.
function requestUnavailable(): Response {
  return Response.json({ error: "Request unavailable" }, { status: 404, headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get("request");
  if (!isConnectRequestId(id)) return requestUnavailable();
  try {
    const outcome = await findApprovalOutcome(id);
    if (!outcome) return requestUnavailable();
    return Response.json(outcome, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    rethrowControlFlow(error);
    return requestUnavailable();
  }
}
