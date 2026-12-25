// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The text of "Technical details" for the permission page, read when the person opens it there. It is what
 * `/consent?technical=1` shows, behind the same session check.
 */

import { loadGrantConnectorManifests } from "@/app/(console)/apps/load-grant-connector-manifests.ts";
import { verifyDashboardSession } from "@/app/(console)/lib/verify-session.ts";
import { offeredModel } from "@/components/consent-screen/consent-form-decision.ts";
import { withConsentStreamPresentation } from "@/components/consent-screen/consent-stream-presentation.ts";
import { loadChallenge } from "../load-challenge.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const challenge = new URL(request.url).searchParams.get("challenge") ?? "";
  await verifyDashboardSession(challenge ? `/consent?challenge=${encodeURIComponent(challenge)}` : "/consent");
  const model = challenge ? await loadChallenge(challenge) : null;
  if (!model) return new Response(null, { status: 404 });
  const { manifests } = await loadGrantConnectorManifests();
  return Response.json(offeredModel(withConsentStreamPresentation(model, manifests)), { headers: { "cache-control": "no-store" } });
}
