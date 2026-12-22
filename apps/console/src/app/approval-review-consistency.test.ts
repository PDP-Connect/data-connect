// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConsentApprovalReview, SingleConsentApprovalArtifact } from "./(console)/lib/ref-client.ts";

(globalThis as { React?: typeof React }).React = React;

const ARTIFACT: SingleConsentApprovalArtifact = {
  access_mode: "continuous",
  ai_training_consented: false,
  client: {
    client_display: { name: "Concert Finder", policy_uri: "https://concert.example/policy", tos_uri: "https://concert.example/terms" },
    client_id: "concert_finder",
    registration_mode: "pre_registered_public",
  },
  client_claims: null,
  expires_at: "2026-08-11T12:10:00.000Z",
  purpose_code: "https://pdpp.dev/purpose/ai_training",
  purpose_description: "Train a concert-ranking model.",
  resolved_streams: [{ fields: ["name"], instance_ids: ["cin_music_backup"], name: "top_artists" }],
  retention: { max_duration: "P30D", on_expiry: "delete" },
  selection_preset: null,
  source: { id: "spotify", kind: "connector" },
  source_declaration: { digest: "sha256:sourceDigest", version: "reference.source-declaration.v1" },
  subject: { id: "owner_local" },
  version: "reference.approval-review.v1",
};

const DETAIL: ConsentApprovalReview = {
  approval_id: "apr_review_safe",
  approval_review: ARTIFACT,
  approval_review_revision: "reference.approval-review.v1:sha256:reviewDigest",
  batch: false,
  kind: "consent",
  object: "approval_review",
  request_uri: "urn:pdpp:pending-consent:dc_reviewed",
};

function noAction(): void {}

test("a single-source review whose identity did not match offers no Allow, only refusal and deny", async () => {
  const { ApprovalReview } = await import("./(console)/apps/approvals/[approvalId]/approval-review.tsx");
  const render = (canAllow: boolean) =>
    renderToStaticMarkup(
      React.createElement(ApprovalReview, {
        approveAction: noAction,
        canAllow,
        requestedApprovalId: DETAIL.approval_id,
        denyAction: noAction,
        detail: DETAIL,
        now: Date.parse("2026-08-11T12:00:00Z"),
        person: { language: "en-US", zone: 0 },
      })
    );
  const refused = render(false);
  assert.doesNotMatch(refused, /Allow<\/button>/);
  assert.doesNotMatch(refused, /approval_confirmation|request_uri|approval_review_revision/);
  assert.match(refused, /can.t confirm which request this is/);
  assert.match(refused, /name="deny_confirmation"[^>]*value="yes"/);
  assert.match(render(true), /Allow<\/button>/, "control: a matching identity still offers Allow");
});

test("a single-group legacy label survives another entry carrying an id", async () => {
  const { reviewedConsent } = await import("./(console)/apps/approvals/[approvalId]/review-consent-model.ts");
  const detail: ConsentApprovalReview = {
    ...DETAIL,
    consent_display: {
      accounts: [
        { name: "Spotify · Personal", accountLabel: "Personal" },
        { connectionId: "cin_other", name: "Spotify · Other", accountLabel: "Other" },
      ],
      sourceName: "Spotify",
      streamLabels: {},
    },
  };
  const review = reviewedConsent({ connectorIcons: {}, detail, nameSource: () => "Spotify" });
  assert.equal(review?.model.sources[0]?.accountLabel, "Personal");
});

class Redirect extends Error {
  constructor(readonly target: string) {
    super(`redirect ${target}`);
  }
}

const revalidated: string[] = [];
mock.module("next/cache", { namedExports: { revalidatePath: (path: string) => revalidated.push(path) } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (target: string) => {
      throw new Redirect(target);
    },
    usePathname: () => "/apps/approvals/apr_review_safe",
    useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({}),
    notFound: () => { throw new Error("notFound"); },
  },
});
mock.module("./(console)/lib/dashboard-access.ts", { namedExports: { requireDashboardAccess: async () => {} } });
mock.module("./(console)/lib/owner-token.ts", {
  namedExports: {
    getAsInternalUrl: () => "http://as.internal",
    getOwnerToken: async () => "owner-token",
    referenceFetch: async () => new Response("{}", { status: 200 }),
  },
});
mock.module("./(console)/lib/ref-client.ts", {
  namedExports: {
    getGrantPackage: async (id: string) => ({ grant_package_id: id }),
    getGrantTimeline: async (id: string) => ({ id }),
    listAppAccess: async () => ({ data: [] }),
    revokeGrantPackage: async (packageId: string) => {
      if (packageId === "pkg-bad") throw new Error("revoke failed");
    },
  },
});

async function revoke(packageIds: string[]): Promise<string> {
  revalidated.length = 0;
  const { revokeGrantAccessAction } = await import("./(console)/apps/[grantId]/revoke-action.ts");
  const form = new FormData();
  for (const id of packageIds) form.append("package_id", id);
  form.append("confirm_revoke", "yes");
  form.append("pdpp_disposition", "keep");
  form.append("return_to", "/apps/pkg");
  try {
    await revokeGrantAccessAction(form);
  } catch (err) {
    if (err instanceof Redirect) return err.target;
    throw err;
  }
  assert.fail("the action always ends in a redirect");
}

test("a partial removal failure revalidates the lists before returning", async () => {
  const target = await revoke(["pkg-ok", "pkg-bad"]);
  assert.match(target, /remove_error=/);
  assert.deepEqual(revalidated, ["/apps", "/connect-an-app"]);
});

test("a total removal failure revalidates the lists before returning", async () => {
  const target = await revoke(["pkg-bad"]);
  assert.match(target, /remove_error=/);
  assert.deepEqual(revalidated, ["/apps", "/connect-an-app"]);
});

const BATCH_DETAIL: ConsentApprovalReview = {
  ...DETAIL,
  approval_review: {
    access_mode: null,
    approved_source_indexes: [0],
    client: ARTIFACT.client,
    expires_at: "2026-08-11T12:10:00.000Z",
    parent_package_id: "pkg_1",
    source_narrowing: { "0": { streams: ["top_artists"] } },
    sources: [
      {
        access_mode: "continuous",
        client_claims: null,
        index: 0,
        purpose_code: "https://pdpp.dev/purpose/ai_training",
        purpose_description: "Train a concert-ranking model.",
        resolved_streams: ARTIFACT.resolved_streams,
        retention: { max_duration: "P30D" },
        selection_preset: null,
        source: { id: "spotify", kind: "connector" },
        source_declaration: { digest: "sha256:sourceDigest", version: "reference.source-declaration.v1" },
      },
    ],
    subject: { id: "owner_local" },
    version: "reference.batch-approval-review.v1",
  } as unknown as ConsentApprovalReview["approval_review"],
  batch: true,
};

async function renderMismatch(detail: ConsentApprovalReview | Record<string, unknown>, canAllow: boolean): Promise<string> {
  const { ApprovalReview } = await import("./(console)/apps/approvals/[approvalId]/approval-review.tsx");
  return renderToStaticMarkup(
    React.createElement(ApprovalReview, {
      approveAction: noAction,
      canAllow,
      denyAction: noAction,
      detail: detail as ConsentApprovalReview,
      now: Date.parse("2026-08-11T12:00:00Z"),
      person: { language: "en-US", zone: 0 },
      requestedApprovalId: "apr_opened",
      listedRequest: { approval_id: "apr_opened", kind: detail.kind === "owner_device" ? "owner_device" : "consent" },
    })
  );
}

test("saying no to a request that could not be confirmed answers the request that was opened", async () => {
  for (const detail of [
    DETAIL,
    BATCH_DETAIL,
    { approval_id: "apr_review_safe", client_id: "device_app", kind: "owner_device", object: "approval_review" },
  ]) {
    const html = await renderMismatch(detail, false);
    assert.match(html, /name="approval_id"[^>]*value="apr_opened"/);
    assert.doesNotMatch(html, /value="apr_review_safe"|consent\?approval_id=apr_review_safe/, "no action names the request the lookup returned instead");
  }
});

test("a batch request that could not be confirmed is not handed to the hosted page", async () => {
  const refused = await renderMismatch(BATCH_DETAIL, false);
  assert.doesNotMatch(refused, /\/consent\?approval_id=/);
  assert.match(refused, /can.t confirm which request this is/);
  assert.match(refused, /name="deny_confirmation"[^>]*value="yes"/);
  assert.match(await renderMismatch(BATCH_DETAIL, true), /\/consent\?approval_id=apr_review_safe/, "control: a matching batch request keeps its hand-off");
});
