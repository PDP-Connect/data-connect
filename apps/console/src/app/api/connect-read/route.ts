// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { rethrowControlFlow } from "../../(console)/lib/control-flow.ts";
import { loadLatestAppRead } from "../../(console)/lib/load-app-records.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const grantIds = new URL(request.url).searchParams.getAll("grant");
  const headers = { "cache-control": "no-store" };
  if (!grantIds.length || grantIds.length > 100 || grantIds.some(id => !id || id.includes(","))) {
    return Response.json({ error: "A grant is required" }, { status: 400, headers });
  }
  try {
    return Response.json(await loadLatestAppRead({ grant_ids: grantIds }), { headers });
  } catch (error) {
    rethrowControlFlow(error);
    return Response.json({ error: "Reading activity unavailable" }, { status: 503, headers });
  }
}
