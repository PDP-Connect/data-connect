// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `/consent` — where the owner decides what an app may read.
 *
 * The authorization server pauses the authorize request, parks it under an
 * opaque challenge id, and redirects here; this page loads the challenge's
 * render model, presents it, and posts the decision back. The AS keeps the
 * protocol — every validation, the grant creation, and the audit trail stay
 * on its side of the wire. This is the Ory-Hydra login-and-consent-app shape:
 * the UI is a separate application that the authorization server delegates to
 * and never trusts.
 *
 * Unauthenticated visitors go to owner login and return to THIS challenge:
 * `verifyDashboardSession` is given the full path, so the round trip lands
 * back on the same decision rather than the dashboard.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getAsInternalUrl, getReferencePublicOrigin, referenceFetch, withOwnerSessionCookie } from "@/app/(console)/lib/owner-token.ts";
import { verifyDashboardSession } from "@/app/(console)/lib/verify-session.ts";
import { ConsentScreen, ConsentUnavailable, ConsentFinished } from "@/components/consent-screen/consent-screen-client.tsx";
import { loadGrantConnectorManifests } from "@/app/(console)/apps/load-grant-connector-manifests.ts";
import { withConsentStreamPresentation } from "@/components/consent-screen/consent-stream-presentation.ts";
import { resolveConsentDemoState } from "@/components/consent-screen/consent-screen-demo.ts";
import type {
  ConsentActionResult,
  ConsentDecision,
  ConsentScreenModel,
} from "@/components/consent-screen/consent-screen-model.ts";
import { acceptConsentChallenge, rejectConsentChallenge } from "./actions.ts";

// A consent decision is per-request and carries the requesting client's
// identity; it must never be indexed, cached, or followed.
export const metadata: Metadata = {
  robots: { follow: false, index: false, nocache: true },
};

// The model reflects the owner's connections at the moment they look, and a
// challenge is single-use. Nothing here may come from a cache.
export const dynamic = "force-dynamic";

async function loadChallenge(challenge: string): Promise<ConsentScreenModel | null> {
  const response = await referenceFetch(
    `${getAsInternalUrl()}/oauth/authorize/consent-challenges/${encodeURIComponent(challenge)}`,
    {
      ...(await withOwnerSessionCookie({ headers: { accept: "application/json" } })),
      cache: "no-store",
    }
  );
  // Unknown, expired, and already-consumed are one answer from the AS, and
  // one answer here: this decision is no longer available to make.
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Consent challenge fetch failed (${response.status})`);
  }
  return (await response.json()) as ConsentScreenModel;
}

export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const demo = resolveConsentDemoState(params.demo, process.env.NODE_ENV);
  if (demo === "answered") return <ConsentUnavailable kind="answered" />;
  if (demo === "allowed" || demo === "denied") return <ConsentFinished appName="ChatGPT" allowed={demo === "allowed"} />;
  if (demo === "expired") {
    return <ConsentUnavailable kind="expired" />;
  }
  if (demo === "error") {
    return <ConsentUnavailable kind="error" />;
  }
  if (demo) {
    const { buildConsentDemoModel } = await import("@/components/consent-screen/consent-screen-demo.ts");
    const { buildHostedMcpHeldDataDisclosure } = await import("../../../../../reference-implementation/server/routes/as-consent-ui-helpers.ts");
    const basicDemoModel = buildConsentDemoModel(demo);
    const demoModel = { ...basicDemoModel, afterGrant: buildHostedMcpHeldDataDisclosure(basicDemoModel.client.name) };
    async function acceptDemoAction(_decision: ConsentDecision): Promise<ConsentActionResult> {
      "use server";
      return demo === "picker-error" ? {ok:false,message:"This request has expired. Go back to the app and connect again."} : { ok: true, redirectUrl: "" };
    }
    async function rejectDemoAction(): Promise<ConsentActionResult> {
      "use server";
      return { ok: true, redirectUrl: "" };
    }
    if (demo === "review" || demo === "review-unverified") {
      const { buildConsentDemoReviewFacts } = await import("@/components/consent-screen/consent-screen-demo.ts");
      async function demoForm(_formData: FormData): Promise<void> {
        "use server";
      }
      return (
        <ConsentScreen
          model={demoModel}
          review={{
            approveAction: demoForm,
            denyAction: demoForm,
            facts: buildConsentDemoReviewFacts(demoModel),
            technical: <pre>{JSON.stringify(demoModel, null, 2)}</pre>,
          }}
        />
      );
    }
    return (
      <ConsentScreen
        acceptAction={acceptDemoAction}
        demoOnly={demo !== "picker-error"}
        openKinds={demo === "kinds-open"}
        model={demoModel}
        rejectAction={rejectDemoAction}
      />
    );
  }
  const challenge = typeof params.challenge === "string" ? params.challenge : "";

  // Authoritative session check BEFORE the challenge is read, with a returnTo
  // that preserves the challenge across the login round trip.
  await verifyDashboardSession(challenge ? `/consent?challenge=${encodeURIComponent(challenge)}` : "/consent");

  if (!challenge) {
    notFound();
  }
  const model = await loadChallenge(challenge);
  if (!model) {
    notFound();
  }

  // Bound here so the challenge id and client identity travel with the action
  // itself and are never re-read from a form field the browser could alter.
  const clientId = model.client.id;
  async function acceptAction(decision: ConsentDecision): Promise<ConsentActionResult> {
    "use server";
    return acceptConsentChallenge(challenge, clientId, decision);
  }
  async function rejectAction(): Promise<ConsentActionResult> {
    "use server";
    return rejectConsentChallenge(challenge);
  }

  const [origin, { manifests }] = await Promise.all([getReferencePublicOrigin(), loadGrantConnectorManifests()]);
  const presentedModel = withConsentStreamPresentation(model, manifests);
  return (
    <>
      <noscript><a href={`/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}&native=1`}>Choose what to share</a></noscript>
      <ConsentScreen acceptAction={acceptAction} model={presentedModel} rejectAction={rejectAction} dataConnectHost={origin ? new URL(origin).host : undefined} />
    </>
  );
}
