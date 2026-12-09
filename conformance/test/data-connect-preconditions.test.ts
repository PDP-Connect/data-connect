// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A precondition Data Connect's adapter could not arrange is Not verified, never a failure.
//
// Protected risk: the adapter once sent an unauthenticated revoke, ignored the 401, and the AS-8 cases
// then reported "revoked token still active", a false failure caused by the harness. The stub below
// issues grants normally but answers every revoke with 401, so the revocation cannot be arranged.
// Moved from the suite's precondition-honesty tests.

import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import type { SeededStream } from "@pdpp/conformance-suite";
import {
  AUTHORIZATION_SERVER_CASES,
  closeLoopback,
  GRANT_LIFECYCLE_CASES,
  listenLoopback,
  makeContext,
  QUERY_SURFACE_CASES,
  runCase,
} from "@pdpp/conformance-suite";
import { DataConnectAdapter } from "../src/data-connect-adapter.ts";

const STREAM: SeededStream = {
  cursorField: "updated_at",
  consentTimeField: "updated_at",
  consentTimeFieldFormat: "date-time",
  name: "repositories",
  fields: ["id", "name", "updated_at"],
  primaryKey: ["id"],
  semantics: "mutable_state",
  recordCount: 1,
};

const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** AS and RS in one stub. Revocation is always refused with 401; tokens never go inactive. */
async function startStub(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    req.resume();
    req.on("end", () => {
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        const origin = `http://${req.headers.host}`;
        return json(res, 200, { issuer: origin, introspection_endpoint: `${origin}/oauth/introspect` });
      }
      if (url.pathname === "/oauth/introspect") {
        return json(res, 200, { active: true, pdpp_token_kind: "client", grant_id: "grant_1" });
      }
      if (url.pathname.startsWith("/grants/") && url.pathname.endsWith("/revoke")) {
        return json(res, 401, { error: "revoke-denied-by-stub" });
      }
      if (url.pathname === "/oauth/register") {
        return json(res, 201, { client_id: "client_stub" });
      }
      if (url.pathname === "/oauth/device_authorization") {
        return json(res, 200, { device_code: "dev", user_code: "USER" });
      }
      if (url.pathname === "/device/approve") {
        return json(res, 200, {});
      }
      if (url.pathname === "/oauth/token") {
        return json(res, 200, { access_token: "owner_token" });
      }
      if (url.pathname === "/oauth/par") {
        return json(res, 201, { request_uri: "urn:stub:par" });
      }
      if (url.pathname === "/consent/review") {
        return json(res, 200, {
          approval_review: {
            version: "reference.approval-review.v1",
            client: { client_id: "client_stub" },
            subject: { id: "owner_stub" },
            resolved_streams: [{ name: STREAM.name }],
          },
          approval_review_revision: "rev1",
        });
      }
      if (url.pathname === "/consent/approve") {
        return json(res, 200, {
          token: "client_token",
          grant_id: "grant_1",
          // Deliberately no time_constraint: the AS "forgot" the requested window.
          grant: { streams: [{ name: STREAM.name, fields: [...STREAM.fields] }] },
        });
      }
      if (url.pathname.startsWith("/v1/streams/")) {
        res.setHeader("PDPP-Version", "0.1");
        return json(res, 200, {
          object: "list",
          // Two distinct times, so the window case has a bound with a record on each side.
          data: [
            { id: "r1", data: { updated_at: "2026-01-01T00:00:00Z" } },
            { id: "r0", data: { updated_at: "2025-01-01T00:00:00Z" } },
          ],
          has_more: false,
        });
      }
      return json(res, 404, { error: "not_found" });
    });
  });
  const { port } = await listenLoopback(server);
  return { server, url: `http://127.0.0.1:${port}` };
}

function stubAdapter(url: string): DataConnectAdapter {
  return new DataConnectAdapter({
    asUrl: url,
    rsUrl: url,
    capabilities: {
      separatedDeployment: true,
      ownerTokens: true,
      selfExport: true,
      incrementalSync: false,
      views: false,
      singleUseGrants: false,
      refreshTokens: false,
      blobs: false,
    },
    dcrInitialAccessToken: "dcr",
    roles: ["authorization-server", "resource-server"],
    source: { kind: "connector", id: "https://example.test/connectors/stub" },
    streams: [STREAM],
    subjectId: "subject_stub",
    targetId: "stub",
    targetVersion: "0",
  });
}

describe("harness steps that cannot arrange a precondition report Not run", () => {
  let stub: { server: Server; url: string };
  before(async () => {
    stub = await startStub();
  });
  after(async () => {
    if (stub) {
      await closeLoopback(stub.server);
    }
  });

  const cases = [
    ...AUTHORIZATION_SERVER_CASES.filter((c) => c.caseId === "AS-8/revoked-token-introspects-inactive"),
    ...GRANT_LIFECYCLE_CASES.filter((c) => c.caseId === "RS-19/revoked-grant-refused"),
  ];

  it("finds the AS introspection and RS revocation cases", () => {
    assert.equal(cases.length, 2);
  });

  function itSkipsWhenRevokeAnswers401(caseId: string): void {
    it(`${caseId} skips when revoke answers 401`, async () => {
      const conformanceCase = cases.find((c) => c.caseId === caseId);
      assert.ok(conformanceCase);
      const adapter = stubAdapter(stub.url);
      await adapter.setup();
      const result = await runCase(conformanceCase, makeContext(adapter, [STREAM]));
      assert.equal(result.outcome, "not-run", `got ${JSON.stringify(result)}`);
      assert.ok("reason" in result);
      // The product's answer reaches the suite unchanged; the report states the status, never the target-controlled body.
      assert.equal(result.reason.code, "product-answered:owner.revoke-grant");
      assert.match(result.reason.text, /HTTP 401/u);
    });
  }

  for (const caseId of ["AS-8/revoked-token-introspects-inactive", "RS-19/revoked-grant-refused"]) {
    itSkipsWhenRevokeAnswers401(caseId);
  }

  it("RS-2/time-constraint-enforced skips when the AS resolves the grant without the requested window", async () => {
    const conformanceCase = QUERY_SURFACE_CASES.find((c) => c.caseId === "RS-2/time-constraint-enforced");
    assert.ok(conformanceCase);
    const adapter = stubAdapter(stub.url);
    await adapter.setup();
    // The stub serves one record whatever the grant says, so a case that issued
    // an unconstrained grant and went on would report "overbroad access".
    const result = await runCase(conformanceCase, makeContext(adapter, [STREAM]));
    assert.equal(result.outcome, "not-run", `got ${JSON.stringify(result)}`);
    assert.ok("reason" in result);
    assert.equal(result.reason.code, "control:issueGrant.time-constraint");
    assert.match(result.reason.text, /without the requested time_constraint/u);
  });
});

