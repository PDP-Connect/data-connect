// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The consent page's two choices as plain form posts, for a browser whose scripts have not loaded.
 * They end in the same accept and reject the scripted page sends (`actions.ts`); what they add is reading the
 * form's ticks and sending the person back to the page, with the reason, when the form cannot be approved.
 *
 * These are plain server helpers, not Server Actions of their own: the page's bound closures (`page.tsx`) are the
 * only entry points, so the challenge always comes from the page and never from a caller.
 */

import { redirect } from "next/navigation";
import { loadGrantConnectorManifests } from "@/app/(console)/apps/load-grant-connector-manifests.ts";
import { getOwnerSessionCookieHeader } from "@/app/(console)/lib/owner-token.ts";
import { verifyDashboardSession } from "@/app/(console)/lib/verify-session.ts";
import { decisionFromFields, pickerSources, type PickProblem } from "@/components/consent-screen/consent-form-decision.ts";
import { withConsentStreamPresentation } from "@/components/consent-screen/consent-stream-presentation.ts";
import { acceptConsentChallenge, rejectConsentChallenge } from "./actions.ts";
import { loadChallenge } from "./load-challenge.ts";
import { createReplayMemo, formTicks, pressKey } from "./replay-memo.ts";

/** What one press of Allow came to. Only `go` is remembered: see `replay-memo.ts`. */
type Answer = { go: string } | { back: PickProblem | "interrupted" } | { gone: true };

const allowAnswers = createReplayMemo<Answer>({ max: 64, ttlMs: 2 * 60_000 });

/** The same page again, with fixed words for what went wrong. No text from the request or the AS travels in the URL. */
function backToPage(challenge: string, problem: PickProblem | "interrupted"): never {
  redirect(`/consent?challenge=${encodeURIComponent(challenge)}&problem=${problem}`);
}

async function answerAllow(challenge: string, formData: FormData): Promise<Answer> {
  const [model, { manifests }] = await Promise.all([loadChallenge(challenge), loadGrantConnectorManifests()]);
  // Gone, answered or expired: the page says so, as it does for a scripted visit.
  if (!model) return { gone: true };
  const presented = withConsentStreamPresentation(model, manifests);
  const offered = { ...presented, sources: pickerSources(presented.sources) };
  const read = decisionFromFields(offered, formData);
  if (!read.ok) return { back: read.problem };
  const result = await acceptConsentChallenge(challenge, model.client.id, read.decision);
  if (result.ok) return { go: result.redirectUrl };
  return { back: result.terminal ? "interrupted" : result.retryable ? "retry" : "refused" };
}

/**
 * Allow, as a plain form post. This is the path a browser takes when the page's scripts have not loaded: the
 * form's ticks arrive as fields, are read against the kinds the AS offers now, and either become the same accept
 * the scripted page sends or send the person back to the page with the reason. The challenge comes from the
 * bound action, never from a field.
 *
 * Pressed twice (nothing greys Allow before the scripts run), the second press gets the first's answer: the same
 * redirect to the app, with the same code. Anything else about the second press (other ticks, another request,
 * another person) is decided on its own.
 */
export async function acceptConsentForm(challenge: string, formData: FormData): Promise<void> {
  await verifyDashboardSession(`/consent?challenge=${encodeURIComponent(challenge)}`);
  const key = pressKey(await getOwnerSessionCookieHeader(), challenge, formTicks(formData));
  const answer = await allowAnswers.run(key, () => answerAllow(challenge, formData), kept => "go" in kept);
  // The OAuth flow ends at the app's own address, so this leaves the console.
  if ("go" in answer) redirect(answer.go);
  if ("back" in answer) return backToPage(challenge, answer.back);
  redirect(`/consent?challenge=${encodeURIComponent(challenge)}`);
}

/** Deny, as a plain form post. */
export async function denyConsentForm(challenge: string): Promise<void> {
  await verifyDashboardSession(`/consent?challenge=${encodeURIComponent(challenge)}`);
  const result = await rejectConsentChallenge(challenge);
  if (!result.ok) return backToPage(challenge, "refused");
  redirect(result.redirectUrl);
}
