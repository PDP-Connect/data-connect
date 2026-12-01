// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { refFetch } from "../../(console)/lib/ref-client.ts";
import { rethrowControlFlow } from "../../(console)/lib/control-flow.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get("request") || "";
  try {
    const outcome = await refFetch(`/_ref/approvals/${encodeURIComponent(id)}/outcome`);
    return Response.json(outcome, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    rethrowControlFlow(error);
    return Response.json({ error: "Request unavailable" }, { status: 404, headers: { "cache-control": "no-store" } });
  }
}
