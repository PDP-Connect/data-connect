// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// How Data Connect's adapter carries a token result to the AS-32 wildcard cases: each token response
// the authorization server could return, over Data Connect's review and approval routes, reaches the
// case unchanged, and a refused approval issues nothing. Moved from the suite's adapter-hook proofs.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALL_CASES,
  buildReport,
  buildRequirementsReport,
  CLAUSE_MATRIX,
  makeContext,
  ProductAnswer,
  readSpecText,
  runCase,
} from "@pdpp/conformance-suite";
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

describe("Data Connect's token results reach the wildcard cases unchanged", () => {
  const grantId = "fixture-grant";
  const fields = ["id", "title", "note"];
  const stream = { name: "notes", fields };
  const complete = { grant_id: grantId, streams: [stream] };
  const oauth = (grant: unknown) => ({
    authorization_details: [{ type: "https://pdpp.dev/data-access", grant }],
  });
  const countCase = "AS-32/wildcard-token-response-carries-one-result";
  const tokenCase = "AS-32/wildcard-token-grant-preserves-approved-fields";

  const tokenOnlyCases = CLAUSE_MATRIX.filter(({ clauseId }) => clauseId === "7.3-1" || clauseId === "7.3-2");
  const wrongType = [{ type: "https://fixture.invalid/not-data-access", grant: complete }];
  const tokenScenarios: readonly {
    readonly name: string;
    readonly body: unknown;
    readonly failure?: "7.3-1" | "7.3-2";
    readonly precondition?: boolean;
    readonly usable?: boolean;
  }[] = [
    { name: "missing details", body: { access_token: "fixture-token" }, failure: "7.3-1" },
    // Core 7.3-1 judges successful token responses; an empty 200 is not a decoded decision.
    { name: "null token body", body: null, precondition: true },
    {
      name: "wrong type without a grant ID fallback",
      body: { access_token: "fixture-token", authorization_details: wrongType },
      failure: "7.3-2",
    },
    {
      name: "wrong type with a grant ID fallback",
      body: { access_token: "fixture-token", grant_id: grantId, authorization_details: wrongType },
      usable: true,
      failure: "7.3-2",
    },
    {
      name: "missing result grant ID",
      body: { access_token: "fixture-token", ...oauth({ ...complete, grant_id: undefined }) },
      failure: "7.3-2",
    },
    {
      name: "wrong result streams type",
      body: { access_token: "fixture-token", ...oauth({ ...complete, streams: "notes" }) },
      usable: true,
      failure: "7.3-2",
    },
    {
      name: "missing access token with valid result shape",
      body: oauth(complete),
    },
    {
      name: "valid result shape",
      body: { access_token: "fixture-token", ...oauth(complete) },
      usable: true,
    },
    { name: "refused approval", body: undefined },
  ];
  for (const { name, body, failure, precondition, usable } of tokenScenarios) {
    it(`reports ${name} from the reference AS with one reviewed stream`, async (t) => {
      const url = "https://as.fixture.invalid";
      const fetchMock = t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        const request = new URL(input);
        assert.equal(request.origin, url);
        switch (request.pathname) {
          case "/oauth/register":
            return Response.json({ client_id: "fixture-client" }, { status: 201 });
          case "/oauth/authorize":
            return Response.redirect(`${url}/consent?request_uri=urn:fixture:wildcard`, 302);
          case "/consent/review":
            return Response.json({
              approval_review: {
                version: "reference.approval-review.v1",
                client: { client_id: "fixture-client" },
                subject: { id: "fixture-owner" },
                resolved_streams: [{ name: stream.name }],
              },
              approval_review_revision: "fixture-revision",
            });
          case "/consent/approve":
            assert.deepEqual(await new Request(input, init).json(), {
              request_uri: "urn:fixture:wildcard",
              approval_review_revision: "fixture-revision",
            });
            return body === undefined
              ? Response.json({ error: "access_denied" }, { status: 403 })
              : Response.redirect(`${url}/callback?code=fixture-code`, 302);
          case "/oauth/token":
            assert.equal(new URLSearchParams(String(init?.body)).get("code"), "fixture-code");
            return Response.json(body);
          default:
            assert.fail(`Unexpected request to ${request.pathname}`);
        }
      });
      const adapter = new DataConnectAdapter({
        asUrl: url,
        rsUrl: url,
        roles: ["authorization-server"],
        capabilities: CAPABILITIES,
        dcrInitialAccessToken: "fixture-dcr",
        source: { kind: "connector", id: "https://source.fixture.invalid" },
        streams: [
          {
            ...stream,
            primaryKey: ["id"],
            recordCount: 0,
            semantics: "mutable_state",
            expectedUnnarrowedWildcardFields: fields,
          },
        ],
        subjectId: "fixture-owner",
        targetId: "fixture",
        targetVersion: "0",
      });
      const { streams } = await adapter.setup();
      const staged = await adapter.stageApproval({ streams: [{ name: stream.name, fields: ["*"] }] });
      assert.ok(staged);
      if (precondition) {
        await assert.rejects(() => staged.approve(staged.reviewRevision), ProductAnswer);
        return;
      }
      const issued = await staged.approve(staged.reviewRevision);
      if (usable) {
        assert.equal(issued?.grantId, grantId);
        assert.equal(issued?.accessToken, "fixture-token");
      } else {
        assert.equal(issued, null);
      }

      const context = makeContext(adapter, streams);
      const cases = await Promise.all(
        [countCase, tokenCase].map((id) => {
          const conformanceCase = ALL_CASES.find(({ caseId }) => caseId === id);
          assert.ok(conformanceCase, id);
          return runCase(conformanceCase, context);
        })
      );
      const report = buildReport({
        suite: { name: "wildcard", version: "0" },
        target: { id: "fixture", version: "0", baseUrl: url, roles: ["authorization-server"] },
        run: { startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", timestampsFixed: true },
        cases,
      });
      const { must } = buildRequirementsReport(report, readSpecText(), tokenOnlyCases);
      assert.deepEqual(
        must.filter(({ result }) => result === "fail").map(({ clauseId }) => clauseId),
        failure ? [failure] : []
      );
      const countOutcome = failure === "7.3-1" ? "fail" : "pass";
      assert.equal(cases[0]?.outcome, body === undefined ? "not-run" : countOutcome, JSON.stringify(cases[0]));
      if (failure === "7.3-2") {
        assert.equal(cases[1]?.outcome, "fail", JSON.stringify(cases[1]));
      } else {
        // A case that could not observe the result decides nothing: never a pass, never a fail.
        assert.ok(["inconclusive", "not-run"].includes(cases[1]?.outcome ?? ""), JSON.stringify(cases[1]));
      }
      const tokenCalls = fetchMock.mock.calls.filter(
        ({ arguments: [input] }) => new URL(String(input)).pathname === "/oauth/token"
      );
      assert.equal(tokenCalls.length, body === undefined ? 0 : 3);
    });
  }
});
