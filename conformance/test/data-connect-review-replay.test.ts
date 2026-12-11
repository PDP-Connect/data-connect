// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Data Connect's consent review format as the AS-10 and AS-15 cases read it. Moved from the suite's
// oracle-discrimination tests.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConformanceCase } from "@pdpp/conformance-suite";
import { ALL_CASES, makeContext, runCase } from "@pdpp/conformance-suite";
import { DataConnectAdapter } from "../src/data-connect-adapter.ts";

const CAPABILITIES = {
  separatedDeployment: false,
  ownerTokens: true,
  selfExport: true,
  incrementalSync: true,
  views: true,
  singleUseGrants: false,
  refreshTokens: false,
  blobs: false,
};
const SINGLE_USE_CAPABILITIES = {
  separatedDeployment: false,
  ownerTokens: true,
  selfExport: true,
  incrementalSync: true,
  views: true,
  singleUseGrants: true,
  refreshTokens: false,
  blobs: false,
};

function caseById(caseId: string): ConformanceCase {
  const found = ALL_CASES.find((c) => c.caseId === caseId);
  assert.ok(found, `No case with id ${caseId}`);
  return found;
}

describe("AS-10 against Data Connect's consent replay", () => {
  it("marks pinned reference consent replay inconclusive without calling the endpoint", async () => {
    const adapter = new DataConnectAdapter({
      asUrl: "http://127.0.0.1:1",
      rsUrl: "http://127.0.0.1:1",
      capabilities: SINGLE_USE_CAPABILITIES,
      dcrInitialAccessToken: "unused",
      roles: ["authorization-server"],
      source: { kind: "connector", id: "https://fixture.invalid/connector" },
      streams: [],
      subjectId: "synthetic-owner",
      targetId: "pinned-reference-adapter-guard",
      targetVersion: "synthetic",
    });
    assert.equal((await adapter.reissueAgainstConsumedGrant()).kind, "inconclusive");
  });
});

describe("AS-15 claim binding in the reference consent review response", () => {
  // Reduced replay of the single-review wire contract in DataConnect
  // 59a3fb480e7f3e2d68d46b1e4ee2cb23d505d113 (auth.ts and routes/as-consent.ts).
  // Fixture digests were prepared separately from the check. The response never
  // copies values from the live request, even where the fixture should agree.
  const clientId = "registered-client";
  const requestUri = "urn:fixture:pending-consent";
  const commitments = [
    "Data used only for this study and deleted at its conclusion.",
    "No third-party sharing of any record retrieved under this grant.",
  ];
  const review = {
    version: "reference.approval-review.v1",
    client: { registration_mode: "dynamic", client_id: clientId },
    client_claims: { commitments },
    resolved_streams: [{ name: "items" }],
    subject: { id: "fixture-owner" },
  };
  const response = {
    approval_review: review,
    approval_review_revision: "reference.approval-review.v1:sha256:MRYIXj2tY1QOyWHijTr3QchtB3SrQCfTn_sTl6-sGJk",
    batch: false,
    request_uri: requestUri,
  };

  const { client_claims: _claims, ...reviewWithoutClaims } = review;
  // Core 6.3-2 and 7.2-10 require evidence of final presentation before a
  // contradiction here can establish a clause failure. This replay only sees
  // the staged JSON, so a mismatch and an absent binding both leave a gap.
  for (const replay of [
    { name: "accepts the exact attributed commitments", body: response, detail: null },
    {
      name: "leaves binding unverified when the matching review has null claims",
      body: {
        ...response,
        approval_review: { ...review, client_claims: null },
        approval_review_revision: "reference.approval-review.v1:sha256:6wSnMunowgsBnGzlokr63Ik5q3IjqCVTyvcC_tNPccY",
      },
      detail: "no client claims",
    },
    {
      name: "leaves binding unverified when the matching review omits claims",
      body: {
        ...response,
        approval_review: reviewWithoutClaims,
        approval_review_revision: "reference.approval-review.v1:sha256:Z3bP12xIGE17VxwpZTqFLWHGAerbdqrlT3I_I4j-kVk",
      },
      detail: "no client claims",
    },
    {
      name: "leaves binding unverified for another pending request",
      body: { ...response, request_uri: "urn:fixture:other-consent" },
      detail: "pending request",
    },
    {
      name: "leaves binding unverified when the revision does not digest the returned commitments",
      body: {
        ...response,
        approval_review_revision: "reference.approval-review.v1:sha256:2rH37lUSXHCRZmzj9NBGXG0plThIX-YB31AeBWcLnKc",
      },
      detail: "does not digest",
    },
    {
      name: "leaves binding unverified with an extra commitment and a matching digest",
      body: {
        ...response,
        approval_review: { ...review, client_claims: { commitments: [...commitments, "An unsubmitted commitment."] } },
        approval_review_revision: "reference.approval-review.v1:sha256:dMxtPnXlRqFmpvUYx3Jp-Ak6SmG992lTMV70kfyoYww",
      },
      detail: "exact submitted client commitments",
    },
    {
      name: "leaves binding unverified with a different artifact client and a matching digest",
      body: {
        ...response,
        approval_review: { ...review, client: { ...review.client, client_id: "unrelated-client" } },
        approval_review_revision: "reference.approval-review.v1:sha256:Hf9xEWWV78OfQFWeesp6WPsC0OI60Bje0RiLjyKq3nA",
      },
      detail: "different client",
    },
  ]) {
    it(replay.name, async (t) => {
      const fetch = t.mock.method(globalThis, "fetch", (input: URL | string, init?: RequestInit) => {
        const url = new URL(input);
        switch (url.pathname) {
          case "/oauth/register":
            return Promise.resolve(Response.json({ client_id: clientId }, { status: 201 }));
          case "/oauth/authorize": {
            assert.equal(url.searchParams.get("client_id"), clientId);
            const [detail] = JSON.parse(url.searchParams.get("authorization_details") ?? "[]");
            assert.deepEqual(detail?.client_claims, { commitments });
            return Promise.resolve(
              Response.redirect(`http://fixture.invalid/consent?request_uri=${encodeURIComponent(requestUri)}`)
            );
          }
          case "/consent/review":
            assert.equal(init?.method, "POST");
            assert.deepEqual(JSON.parse(String(init?.body)), { request_uri: requestUri, subject_id: "fixture-owner" });
            return Promise.resolve(Response.json(replay.body));
          default:
            assert.fail(`Unexpected request to ${url.pathname}`);
        }
      });
      const adapter = new DataConnectAdapter({
        asUrl: "http://fixture.invalid",
        rsUrl: "http://fixture.invalid",
        capabilities: CAPABILITIES,
        dcrInitialAccessToken: "fixture-dcr-token",
        roles: ["authorization-server"],
        source: { kind: "connector", id: "https://fixture.invalid/connector" },
        streams: [{ name: "items", fields: ["id"], primaryKey: ["id"], semantics: "mutable_state", recordCount: 1 }],
        subjectId: "fixture-owner",
        targetId: "fixture",
        targetVersion: "fixture",
      });
      const { streams } = await adapter.setup();
      const result = await runCase(
        caseById("AS-15/rendered-client-claims-bound-with-attribution"),
        makeContext(adapter, streams)
      );
      assert.equal(fetch.mock.callCount(), 3);
      assert.equal(result.outcome, replay.detail ? "not-verified" : "pass", result.detail ?? "(no detail)");
      if (replay.detail) {
        assert.ok(result.detail?.includes(replay.detail), result.detail ?? "(no detail)");
      }
    });
  }
});

