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
import { getReferencePublicOrigin } from "@/app/(console)/lib/owner-token.ts";
import { verifyDashboardSession } from "@/app/(console)/lib/verify-session.ts";
import { ConsentScreen, ConsentUnavailable, ConsentFinished, ConsentInterrupted } from "@/components/consent-screen/consent-screen-client.tsx";
import { loadGrantConnectorManifests } from "@/app/(console)/apps/load-grant-connector-manifests.ts";
import { withConsentStreamPresentation } from "@/components/consent-screen/consent-stream-presentation.ts";
import { resolveConsentDemoState } from "@/components/consent-screen/consent-screen-demo.ts";
import type {
  ConsentActionResult,
  ConsentDecision,
} from "@/components/consent-screen/consent-screen-model.ts";
import { acceptConsentChallenge, rejectConsentChallenge } from "./actions.ts";
import { acceptConsentForm, denyConsentForm } from "./form-actions.ts";
import { pickerSources, pickProblemMessage } from "@/components/consent-screen/consent-form-decision.ts";
import { navTrail } from "@/app/(console)/components/navigation-trail.ts";
import { TechnicalPage } from "@/app/(console)/components/page-kinds.tsx";
import { loadChallenge } from "./load-challenge.ts";
import { RefreshOnFocus } from "./refresh-on-focus.tsx";
import { TechnicalRequest } from "./technical-request.tsx";

// A consent decision is per-request and carries the requesting client's
// identity; it must never be indexed, cached, or followed.
export const metadata: Metadata = {
  robots: { follow: false, index: false, nocache: true },
};

// The model reflects the owner's connections at the moment they look, and a
// challenge is single-use. Nothing here may come from a cache.
export const dynamic = "force-dynamic";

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
    // Not the server's page builder: it reads its stylesheets from disk and cannot load in this build.
    const { approvalHeldDataDisclosure, approvalRetention } = await import("@pdpp/display");
    const basicDemoModel = buildConsentDemoModel(demo);
    const demoModel = { ...basicDemoModel, afterGrant: approvalHeldDataDisclosure(basicDemoModel.client.name, approvalRetention(basicDemoModel.client.name, null)) };
    async function acceptDemoAction(): Promise<ConsentActionResult> {
      "use server";
      return demo === "picker-error" ? {ok:false,message:"This request has expired. Go back to the app and connect again."} : { ok: true, redirectUrl: "" };
    }
    async function rejectDemoAction(): Promise<ConsentActionResult> {
      "use server";
      return { ok: true, redirectUrl: "" };
    }
    if (demo === "review" || demo === "review-unverified") {
      const { buildConsentDemoReviewFacts } = await import("@/components/consent-screen/consent-screen-demo.ts");
      async function demoForm(): Promise<void> {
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

  if (!challenge) return <ConsentUnavailable kind="unavailable" />;
  if (params.problem === "interrupted") {
    const address = await getReferencePublicOrigin();
    return <ConsentInterrupted address={address ?? undefined} />;
  }
  const model = await loadChallenge(challenge);
  // The AS collapses an unknown, expired and already-answered challenge into one 404, so this page cannot tell them
  // apart. It says one plain thing for all three, and offers no link back: nothing here has verified one.
  if (!model) return <ConsentUnavailable kind="unavailable" />;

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
  // The same two choices as plain form posts, for a browser whose scripts have not loaded.
  async function allowForm(formData: FormData): Promise<void> {
    "use server";
    await acceptConsentForm(challenge, formData);
  }
  async function denyForm(): Promise<void> {
    "use server";
    await denyConsentForm(challenge);
  }

  const [origin, { manifests }] = await Promise.all([getReferencePublicOrigin(), loadGrantConnectorManifests()]);
  const presentedModel = withConsentStreamPresentation(model, manifests);
  // The request as sent lives on its own page. Inline it would be sent with every visit, and the page's first bytes
  // cross whatever link the person has.
  const offered = pickerSources(presentedModel.sources);
  const consentHref = `/consent?challenge=${encodeURIComponent(challenge)}`;
  if (params.technical === "1") {
    return (
      <TechnicalPage title="Technical details" trail={navTrail("/apps", { href: consentHref, label: "Permission request" }, { label: "Technical details" })}>
        <TechnicalRequest value={{ ...presentedModel, sources: pickerSources(presentedModel.sources) }} />
      </TechnicalPage>
    );
  }
  return (
    <>
      {offered.length === 0 ? <RefreshOnFocus /> : null}
      {/* With nothing to choose from there is nothing to choose, so the way to choose elsewhere is not offered. */}
      {offered.length > 0 ? <noscript><a href={`/oauth/authorize/mcp-package?consent_challenge=${encodeURIComponent(challenge)}&native=1`}>Choose what to share</a></noscript> : null}
      {/* Keyed by what is offered: when a source arrives and the page is read again, the choices start from it. */}
      <ConsentScreen
        key={offered.map(source => source.id).join("|")}
        acceptAction={acceptAction}
        allowFormAction={allowForm}
        dataConnectAddress={origin ?? undefined}
        denyFormAction={denyForm}
        model={presentedModel}
        problem={pickProblemMessage(typeof params.problem === "string" ? params.problem : undefined) ?? undefined}
        rejectAction={rejectAction}
        technicalHref={`${consentHref}&technical=1`}
      />
    </>
  );
}
