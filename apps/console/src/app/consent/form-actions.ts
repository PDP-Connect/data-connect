// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use server";

/**
 * The consent page's two choices as plain form posts, for a browser whose scripts have not loaded.
 * They end in the same accept and reject the scripted page sends (`actions.ts`); what they add is reading the
 * form's ticks and sending the person back to the page, with the reason, when the form cannot be approved.
 */

import { redirect } from "next/navigation";
import { loadGrantConnectorManifests } from "@/app/(console)/apps/load-grant-connector-manifests.ts";
import { verifyDashboardSession } from "@/app/(console)/lib/verify-session.ts";
import { decisionFromFields, pickerSources, type PickProblem } from "@/components/consent-screen/consent-form-decision.ts";
import { withConsentStreamPresentation } from "@/components/consent-screen/consent-stream-presentation.ts";
import { acceptConsentChallenge, rejectConsentChallenge } from "./actions.ts";
import { loadChallenge } from "./load-challenge.ts";

/** The same page again, with fixed words for what went wrong. No text from the request or the AS travels in the URL. */
function backToPage(challenge: string, problem: PickProblem): never {
  redirect(`/consent?challenge=${encodeURIComponent(challenge)}&problem=${problem}`);
}

/**
 * Allow, as a plain form post. This is the path a browser takes when the page's scripts have not loaded: the
 * form's ticks arrive as fields, are read against the kinds the AS offers now, and either become the same accept
 * the scripted page sends or send the person back to the page with the reason. The challenge comes from the
 * bound action, never from a field.
 */
export async function acceptConsentForm(challenge: string, formData: FormData): Promise<void> {
  await verifyDashboardSession(`/consent?challenge=${encodeURIComponent(challenge)}`);
  const [model, { manifests }] = await Promise.all([loadChallenge(challenge), loadGrantConnectorManifests()]);
  // Gone, answered or expired: the page says so, as it does for a scripted visit.
  if (!model) redirect(`/consent?challenge=${encodeURIComponent(challenge)}`);
  const presented = withConsentStreamPresentation(model, manifests);
  const offered = { ...presented, sources: pickerSources(presented.sources) };
  const read = decisionFromFields(offered, formData);
  if (!read.ok) return backToPage(challenge, read.problem);
  const result = await acceptConsentChallenge(challenge, model.client.id, read.decision);
  if (!result.ok) return backToPage(challenge, "refused");
  // The OAuth flow ends at the app's own address, so this leaves the console.
  redirect(result.redirectUrl);
}

/** Deny, as a plain form post. */
export async function denyConsentForm(challenge: string): Promise<void> {
  await verifyDashboardSession(`/consent?challenge=${encodeURIComponent(challenge)}`);
  const result = await rejectConsentChallenge(challenge);
  if (!result.ok) return backToPage(challenge, "refused");
  redirect(result.redirectUrl);
}
