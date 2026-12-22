// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";

let refClient: Promise<typeof import("./ref-client.ts")> | null = null;
let operatorApprovals: Promise<typeof import("./operator-approvals.ts")> | null = null;

function loadRefClient(): Promise<typeof import("./ref-client.ts")> {
  refClient ??= (async () => {
    mock.module("server-only", { exports: {} });
    mock.module("./verify-session.ts", {
      exports: { verifyDashboardSession: async () => undefined },
    });
    mock.module(new URL("./owner-token.ts", import.meta.url).href, {
      exports: {
        referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
        getAsInternalUrl: () => "http://as.example.test",
        withOwnerSessionCookie: async (init: RequestInit = {}) => init,
        ReferenceServerUnreachableError: class extends Error {},
      },
    });
    return import("./ref-client.ts");
  })();
  return refClient;
}

function loadOperatorApprovals(): Promise<typeof import("./operator-approvals.ts")> {
  operatorApprovals ??= (async () => {
    await loadRefClient();
    return import("./operator-approvals.ts");
  })();
  return operatorApprovals;
}

test("partial grant revocation reports the grouped count and names every remaining authorization", async (t) => {
  const { revokeGrantPackage } = await loadRefClient();
  t.mock.method(globalThis, "fetch", async () => Response.json({
    not_revoked_child_count: 2,
    not_revoked_child_grants: [
      { error: { code: "first_error", message: "First failure" }, grant_id: "first-grant" },
      { error: { code: "second_error", message: "Second failure" }, grant_id: "second-grant" },
    ],
    object: "grant_package_revoke_result",
    package_id: "package",
    revoked_at: null,
    revoked_child_count: 1234,
    revoked_child_grants: [],
    status: "partial_failure",
  }, { status: 409 }));
  await assert.rejects(revokeGrantPackage("package", "keep"), {
    message: "Partial revoke: 1,234 source authorizations revoked; 2 not revoked: first-grant (first_error) and second-grant (second_error). Access remains active.",
    name: "GrantPackageRevokePartialFailureError",
  });
});

test("listConnectorSummaries sends a bounded page request and returns its response", async (t) => {
  const client = await loadRefClient();
  const responseBody = { data: [{ id: "connection-a" }], has_more: true, next_cursor: "next-page" };
  const requests: URL[] = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET");
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.pathname, "/_ref/connectors");
    requests.push(url);
    return Response.json(responseBody);
  });

  const result = await client.listConnectorSummaries({
    connectorId: ["fitbit", "strava"],
    cursor: "opaque-cursor",
    limit: 25,
  });
  const defaultPage = await client.listConnectorSummaries();

  assert.equal(fetchMock.mock.callCount(), 2);
  assert.deepEqual(
    requests.map((url) => [...url.searchParams.entries()]),
    [
      [
        ["connector_id", "fitbit"],
        ["connector_id", "strava"],
        ["cursor", "opaque-cursor"],
        ["limit", "25"],
      ],
      [["limit", "100"]],
    ]
  );
  // Each row read by the owner's session is marked as read by the owner of its runs.
  const owned = { ...responseBody, data: responseBody.data.map((row) => ({ ...row, viewer_is_run_owner: true })) };
  assert.deepEqual(result, owned);
  assert.deepEqual(defaultPage, owned);
});

test("listConnectorSummaries scopes a known route id without pagination parameters", async (t) => {
  const client = await loadRefClient();
  const responseBody = { data: [{ id: "connection-a" }] };
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET");
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.pathname, "/_ref/connectors");
    assert.deepEqual([...url.searchParams.entries()], [["connection", "route-id"]]);
    return Response.json(responseBody);
  });

  const result = await client.listConnectorSummaries({ connectionRouteId: "route-id" });

  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(result, { data: [{ id: "connection-a", viewer_is_run_owner: true }] });
});

test("listConnectorSummaries keeps a server's explicit viewer_is_run_owner, and marks only rows that say nothing", async (t) => {
  const client = await loadRefClient();
  const rows = [
    { id: "says-false", viewer_is_run_owner: false },
    { id: "says-true", viewer_is_run_owner: true },
    { id: "says-nothing" },
    { id: "says-junk", viewer_is_run_owner: "no" },
    { id: "says-null", viewer_is_run_owner: null },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: rows }));

  for (const result of [
    await client.listConnectorSummaries({ connectionRouteId: "route-id" }),
    await client.listConnectorSummaries({ limit: 10 }),
  ]) {
    const byId = new Map((result.data as unknown as { id: string; viewer_is_run_owner?: unknown }[]).map((row) => [row.id, row.viewer_is_run_owner]));
    assert.equal(byId.get("says-false"), false, "an explicit false is not overwritten");
    assert.equal(byId.get("says-true"), true);
    // Single-person fallback: the owner session owns a run the server did not attribute.
    assert.equal(byId.get("says-nothing"), true);
    assert.equal(byId.get("says-null"), true, "null is absent, not an invalid value");
    assert.equal(byId.get("says-junk"), false, "a value that is not a boolean is unknown, which is not the viewer's run");
  }
});

test("listConnectionsByConnector binds the full connector-scoped response", async (t) => {
  const client = await loadRefClient();
  const rows = [{ connector_id: "fitbit", connector_instance_id: "instance-a" }];
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method ?? "GET", "GET");
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.pathname, "/_ref/connections");
    assert.deepEqual([...url.searchParams.entries()], [["connector_id", "fitbit"]]);
    return Response.json({ data: rows, object: "list" });
  });

  const result = await client.listConnectionsByConnector("fitbit");

  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(result, rows);
});

test("getPendingApprovalReview posts the opaque id and binds the materialized review response", async (t) => {
  const client = await loadRefClient();
  const approvalId = "approval/opaque-7";
  const artifact = { client: { client_id: "client-1" }, requested_scopes: ["records.read"] };
  const reviewResponse = {
    approval_review: artifact,
    approval_review_revision: "revision-4",
    batch: true,
    request_uri: "urn:request:4",
  };
  const requests: Array<{ body: string | undefined; method: string | undefined; url: URL }> = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({ body: init?.body?.toString(), method: init?.method, url });
    return requests.length === 1
      ? Response.json({ approval_id: approvalId, kind: "consent" })
      : Response.json(reviewResponse);
  });

  const result = await client.getPendingApprovalReview(approvalId);

  assert.equal(fetchMock.mock.callCount(), 2);
  assert.deepEqual(
    requests.map(({ method, url }) => [method ?? "GET", `${url.pathname}${url.search}`]),
    [
      ["GET", "/_ref/approvals/approval%2Fopaque-7"],
      ["POST", "/consent/review"],
    ]
  );
  assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { approval_id: approvalId });
  assert.deepEqual(result, {
    approval_id: approvalId,
    approval_review: artifact,
    approval_review_revision: "revision-4",
    batch: true,
    kind: "consent",
    object: "approval_review",
    request_uri: "urn:request:4",
  });
});

test("approvePendingApproval posts only the reviewed revision and request URI", async (t) => {
  const approvals = await loadOperatorApprovals();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));

  assert.deepEqual(
    await approvals.approvePendingApproval({
      approvalId: "approval-9",
      approvalReviewRevision: "review-revision-2",
      confirmed: true,
      kind: "consent",
      requestUri: "urn:request:9",
    }),
    { ok: true }
  );

  assert.equal(fetchMock.mock.callCount(), 1);
  const [input, init] = fetchMock.mock.calls[0]?.arguments ?? [];
  assert.equal(new URL(input instanceof Request ? input.url : String(input)).pathname, "/consent/approve");
  assert.equal(init?.method, "POST");
  assert.deepEqual(JSON.parse(String(init?.body)), {
    approval_review_revision: "review-revision-2",
    confirm_reviewed_decision: true,
    request_uri: "urn:request:9",
  });
});

test("approvePendingApproval never sends the confirmation unless the person ticked it", async (t) => {
  const approvals = await loadOperatorApprovals();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  for (const confirmed of [undefined, false]) {
    await approvals.approvePendingApproval({
      approvalId: "approval-9",
      approvalReviewRevision: "review-revision-2",
      kind: "consent",
      requestUri: "urn:request:9",
      ...(confirmed === undefined ? {} : { confirmed }),
    });
  }
  for (const call of fetchMock.mock.calls) {
    assert.equal(JSON.parse(String(call.arguments[1]?.body)).confirm_reviewed_decision, false);
  }
});

test("an owner-device approval posts the code the owner typed, and sends nothing without one", async (t) => {
  const approvals = await loadOperatorApprovals();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));

  for (const userCode of [undefined, null, "", "   "]) {
    await assert.rejects(approvals.approvePendingApproval({ approvalId: "approval-dev", kind: "owner_device", userCode }), /code/i);
  }
  assert.equal(fetchMock.mock.callCount(), 0, "no request is made without a code");

  await approvals.approvePendingApproval({ approvalId: "approval-dev", kind: "owner_device", userCode: " WDJB-MJHT " });
  assert.equal(fetchMock.mock.callCount(), 1);
  const [input, init] = fetchMock.mock.calls[0]?.arguments ?? [];
  assert.equal(new URL(input instanceof Request ? input.url : String(input)).pathname, "/device/approve");
  assert.equal(new Headers(init?.headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(init?.body)), { approval_id: "approval-dev", user_code: "WDJB-MJHT" });
});

test("an owner-device decline sends only the approval identifier", async (t) => {
  const approvals = await loadOperatorApprovals();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));

  await approvals.denyPendingApproval({ approvalId: "approval-dev", kind: "owner_device" });

  assert.equal(fetchMock.mock.callCount(), 1);
  const [input, init] = fetchMock.mock.calls[0]?.arguments ?? [];
  assert.equal(new URL(input instanceof Request ? input.url : String(input)).pathname, "/device/deny");
  assert.equal(init?.method, "POST");
  assert.equal(new Headers(init?.headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(init?.body)), { approval_id: "approval-dev" });
});

test("approveConsentRequest uses the signed-in owner for staged consent review", async (t) => {
  const approvals = await loadOperatorApprovals();
  const review = {
    approval_review: { client: { client_id: "client-staged" } },
    approval_review_revision: "revision-staged",
    request_uri: "urn:request:staged",
  };
  const requests: Array<{ body: string | undefined; method: string | undefined; path: string }> = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({ body: init?.body?.toString(), method: init?.method, path: url.pathname });
    return requests.length === 1 ? Response.json(review) : Response.json({ ok: true });
  });

  assert.deepEqual(await approvals.approveConsentRequest("urn:request:staged", true, "revision-staged"), { ok: true });

  assert.equal(fetchMock.mock.callCount(), 2);
  assert.deepEqual(requests.map(({ path, method }) => [path, method]), [
    ["/consent/review", "POST"],
    ["/consent/approve", "POST"],
  ]);
  assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {
    request_uri: "urn:request:staged",
  });
  assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), {
    approval_review_revision: "revision-staged",
    confirm_reviewed_decision: true,
    request_uri: "urn:request:staged",
  });
});

test("an approval of a staged request sends false unless the person ticked, and the server's refusal is an error, not a grant", async (t) => {
  const approvals = await loadOperatorApprovals();
  const sent: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === "/consent/review") {
      return Response.json({
        approval_review: { client: { client_id: "client-staged" } },
        approval_review_revision: "revision-staged",
        request_uri: "urn:request:staged",
      });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    // The authorization server grants nothing unless the field is true.
    return body.confirm_reviewed_decision === true
      ? Response.json({ ok: true })
      : Response.json({ error: "invalid_request" }, { status: 400 });
  });
  await assert.rejects(approvals.approveConsentRequest("urn:request:staged", false, "revision-staged"), /Consent approval failed \(400\)/);
  assert.equal(sent[0]?.confirm_reviewed_decision, false, "an unticked approval is a false on the wire");
  assert.deepEqual(await approvals.approveConsentRequest("urn:request:staged", true, "revision-staged"), { ok: true });
  assert.equal(sent[1]?.confirm_reviewed_decision, true, "only the ticked approval sends true");
});

test("staged consent review does not expose authorization-server error details", async (t) => {
  const approvals = await loadOperatorApprovals();
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error_description: "Synthetic authorization-server detail" },
      { status: 403 },
    ),
  );

  await assert.rejects(
    approvals.approveConsentRequest("urn:request:staged", true, "revision-staged"),
    { message: "Consent review failed (403)." },
  );
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("malformed staged consent review does not expose response text", async (t) => {
  const approvals = await loadOperatorApprovals();
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response('{"error_description":"Synthetic response excerpt', {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
  );

  await assert.rejects(
    approvals.approveConsentRequest("urn:request:staged", true, "revision-staged"),
    { message: "Consent review returned an invalid response." },
  );
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("staged consent approval and denial failures do not expose response text", async (t) => {
  const approvals = await loadOperatorApprovals();
  const review = {
    approval_review: { client: { client_id: "client-staged" } },
    approval_review_revision: "revision-staged",
    request_uri: "urn:request:staged",
  };
  let responses: Response[] = [];
  let requestIndex = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    const response = responses[requestIndex];
    requestIndex += 1;
    assert.ok(response);
    return response;
  });
  const jsonFailure = (status: number) =>
    Response.json(
      { error_description: "Synthetic authorization-server detail" },
      { status },
    );
  const malformedSuccess = () =>
    new Response('{"error_description":"Synthetic response excerpt', {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });

  responses = [Response.json(review), jsonFailure(403)];
  requestIndex = 0;
  await assert.rejects(
    approvals.approveConsentRequest("urn:request:staged", true, "revision-staged"),
    { message: "Consent approval failed (403)." },
  );

  responses = [Response.json(review), malformedSuccess()];
  requestIndex = 0;
  await assert.rejects(
    approvals.approveConsentRequest("urn:request:staged", true, "revision-staged"),
    { message: "Consent approval returned an invalid response." },
  );

  responses = [jsonFailure(403)];
  requestIndex = 0;
  await assert.rejects(
    approvals.denyConsentRequest("urn:request:staged"),
    { message: "Consent denial failed (403)." },
  );

  responses = [malformedSuccess()];
  requestIndex = 0;
  await assert.rejects(
    approvals.denyConsentRequest("urn:request:staged"),
    { message: "Consent denial returned an invalid response." },
  );
  assert.equal(fetchMock.mock.callCount(), 6);
});

test("listConnectorSummaries serializes scalar and large repeated connector scopes without a count cap", async (t) => {
  const client = await loadRefClient();
  const requests: URL[] = [];
  t.mock.method(globalThis, "fetch", (input: string | URL | Request) => {
    requests.push(new URL(input instanceof Request ? input.url : input));
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  });
  const ids = Array.from({ length: 1001 }, (_, index) => index.toString(36));
  await client.listConnectorSummaries({ connectorId: "goodreads", profile: "retained_count_summary" });
  await client.listConnectorSummaries({ connectorId: ids, limit: 1, profile: "retained_count_summary" });
  assert.deepEqual(requests[0]?.searchParams.getAll("connector_id"), ["goodreads"]);
  assert.deepEqual(requests[1]?.searchParams.getAll("connector_id"), ids);
  assert.equal(requests[1]?.searchParams.get("limit"), "1");
  assert.equal(requests[1]?.searchParams.get("profile"), "retained_count_summary");
});

test("owner client inventory rejects unexpected pagination and malformed envelopes", async (t) => {
  const client = await loadRefClient();
  let body: unknown = { object: "list", data: [], has_more: true, next_cursor: "ignored-by-owner-route" };
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  await assert.rejects(client.listOwnerIssuedClients(), /inventory/);
  body = { object: "list", data: null };
  await assert.rejects(client.listOwnerIssuedClients(), /inventory/);
  for (const invalid of [null, { data: [], has_more: false }, { object: "other", data: [], has_more: false }, { object: "list", data: [] }, { object: "list", data: [], has_more: "false" }]) {
    body = invalid;
    await assert.rejects(client.listOwnerIssuedClients(), /inventory/);
  }
  body = { object: "list", has_more: false, data: [{ client_id: "active", active_token_count: 1 }] };
  assert.deepEqual((await client.listOwnerIssuedClients()).data, [{ client_id: "active", active_token_count: 1 }]);
});

test("getRunStatus keeps an unknown status; it is not read as a run still in progress", async (t) => {
  const client = await loadRefClient();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      completed_at: null,
      connector_id: null,
      connector_instance_id: null,
      failure: null,
      links: { timeline: "/_ref/runs/run_old/timeline" },
      object: "run_status",
      record_outcomes: { permanently_rejected: null, unaccounted_by_stream: {} },
      run_id: "run_old",
      started_at: "2026-06-10T19:05:40.000Z",
      status: "unknown",
      terminal_reason: null,
      trace_id: null,
    })
  );

  const status = await client.getRunStatus("run_old");

  assert.equal(status?.status, "unknown");
});
