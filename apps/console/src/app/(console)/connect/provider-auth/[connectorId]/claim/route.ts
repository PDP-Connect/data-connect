// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { NextResponse } from "next/server";
import { requireDashboardAccess } from "../../../../lib/dashboard-access.ts";
import { rethrowControlFlow } from "../../../../lib/control-flow.ts";
import { claimProviderAuthorization } from "../../../../lib/ref-client.ts";
import { originMatchesHost } from "../../../../lib/same-origin-route.ts";
import { finishHeldSignIn } from "../finish-held-sign-in.ts";
import { isClaimSecret } from "./claim-link.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteParams {
  connectorId: string;
}

/**
 * Finishes the provider sign-in the desktop app handed to this window: this session's claim plus the one-time
 * secret from the app's deep link. The answer is the outcome, never the secret.
 */
export async function POST(request: Request, { params }: { params: Promise<RouteParams> }): Promise<NextResponse> {
  const { connectorId } = await params;
  await requireDashboardAccess(`/connect/provider-auth/${encodeURIComponent(connectorId)}`);
  if (!originMatchesHost(request)) {
    return new NextResponse("Forbidden", { status: 403 });
  }
  const body = (await request.json().catch(() => null)) as { secret?: unknown } | null;
  if (!isClaimSecret(body?.secret)) {
    return NextResponse.json({ kind: "nothing_waiting" });
  }
  const outcome = await finishHeldSignIn(connectorId, { claim: claimProviderAuthorization, rethrowControlFlow }, body.secret);
  return NextResponse.json(outcome);
}
