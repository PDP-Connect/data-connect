// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NextRequest } from "next/server";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";
import { hostedApprovalHref } from "./app/(console)/apps/approvals/[approvalId]/approval-review.tsx";
import { GET as getOwnerRoute, POST as postOwnerRoute } from "./app/owner/[...path]/route.ts";
import proxy from "./proxy.ts";

const PASSWORD = "test-only-batch-review-password";
const CLIENT_ID = "batch-review-test-client";
const LOGIN_CSRF = /name="_csrf" value="([^"]+)"/;
const LOGIN_RETURN_TO = /name="return_to" value="([^"]+)"/;
const BATCH_HEADING = /Choose data sources/;

function cookiePair(response: Response, name: string): string {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, `expected ${name} cookie from sign-in (${response.status})`);
  return cookie.split(";", 1)[0] ?? cookie;
}

async function signIn(url: URL): Promise<{ cookie: string; returnTo: string }> {
  const context = { params: Promise.resolve({ path: ["login"] }) };
  const form = await getOwnerRoute(new Request(url, { headers: { accept: "text/html" } }), context);
  assert.equal(form.status, 200);
  const html = await form.text();
  const csrf = html.match(LOGIN_CSRF)?.[1];
  const returnTo = html.match(LOGIN_RETURN_TO)?.[1];
  assert.ok(csrf && returnTo, "sign-in form must keep its return path");
  const signedIn = await postOwnerRoute(
    new Request(url, {
      body: new URLSearchParams({ _csrf: csrf, password: PASSWORD, return_to: returnTo }),
      headers: { accept: "text/html", cookie: cookiePair(form, "pdpp_owner_csrf") },
      method: "POST",
    }),
    context
  );
  assert.equal(signedIn.status, 302);
  const location = signedIn.headers.get("location");
  assert.ok(location);
  return { cookie: cookiePair(signedIn, OWNER_AUTH_COOKIE_NAME), returnTo: location };
}

test("a batch approval opens for the owner and survives a return from sign-in", async (t) => {
  // The reference server graph has top-level await, so the console loads it dynamically in tests.
  const reference = "../../../reference-implementation";
  const [{ startServer }, auth, { getDb }, { createSqliteConnectorInstanceStore }, { closeTestServer }] =
    await Promise.all([
      import(`${reference}/server/index.ts`),
      import(`${reference}/server/auth.ts`),
      import(`${reference}/server/db.ts`),
      import(`${reference}/server/stores/connector-instance-store.ts`),
      import(`${reference}/test/helpers/close-test-server.ts`),
    ]);
  const server = await startServer({ asPort: 0, dbPath: ":memory:", ownerAuthPassword: PASSWORD, quiet: true, rsPort: 0 });
  t.after(() => closeTestServer(server));
  const previousAsUrl = process.env.PDPP_AS_URL;
  process.env.PDPP_AS_URL = `http://localhost:${server.asPort}`;
  t.after(() => {
    if (previousAsUrl === undefined) {
      delete process.env.PDPP_AS_URL;
    } else {
      process.env.PDPP_AS_URL = previousAsUrl;
    }
  });
  await auth.seedPreRegisteredClients([
    { client_id: CLIENT_ID, client_name: "Batch Review Test", registration_mode: "pre_registered_public" },
  ]);
  const now = new Date().toISOString();
  const authorizationDetails = await Promise.all(
    [["spotify", "top_artists"], ["reddit", "posts"]].map(async ([connectorId, stream]) => {
      const manifest = JSON.parse(
        readFileSync(new URL(`${reference}/fixtures/seed-manifests/${connectorId}.json`, import.meta.url), "utf8")
      );
      await auth.registerConnector(manifest);
      await createSqliteConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: `cin_${connectorId}`,
        createdAt: now,
        displayName: `${connectorId} test account`,
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: connectorId },
        sourceBindingKey: connectorId,
        sourceKind: "account",
        status: "active",
        updatedAt: now,
      });
      return {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: manifest.connector_id, kind: "connector" },
        streams: [{ fields: ["*"], name: stream }],
        type: "https://pdpp.dev/data-access",
      };
    })
  );
  const staged = await fetch(`http://localhost:${server.asPort}/oauth/par`, {
    body: JSON.stringify({ authorization_details: authorizationDetails, client_id: CLIENT_ID }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(staged.status, 201, await staged.clone().text());
  const { request_uri: requestUri } = (await staged.json()) as { request_uri: string };
  const deviceCode = auth.parsePendingConsentRequestUri(requestUri);
  assert.ok(deviceCode);
  const row = getDb()
    .prepare("SELECT approval_id FROM pending_consents WHERE device_code = ?")
    .get(deviceCode) as { approval_id: string } | undefined;
  assert.ok(row?.approval_id);
  const href = hostedApprovalHref(row.approval_id);

  for (const origin of ["https://console.example", "http://127.0.0.1:3001"]) {
    // biome-ignore lint/performance/noAwaitInLoops: Exercise each origin in order against the same owner session store.
    await t.test(origin, async () => {
      const open = (path: string, cookie: string) =>
        proxy(new NextRequest(new URL(path, origin), { headers: { accept: "text/html", cookie } }));
      const assertReview = async (path: string, cookie: string) => {
        const review = await open(path, cookie);
        assert.equal(review.status, 200);
        const html = await review.text();
        assert.match(html, BATCH_HEADING);
        assert.ok(html.includes(`name="request_uri" value="${requestUri}"`), "review is for the staged batch");
      };

      const signedIn = await signIn(new URL("/owner/login", origin));
      await assertReview(href, signedIn.cookie);

      const expired = await open(href, `${OWNER_AUTH_COOKIE_NAME}=expired-test-session`);
      assert.equal(expired.status, 302);
      const loginLocation = expired.headers.get("location");
      assert.ok(loginLocation);
      const loginUrl = new URL(loginLocation, origin);
      assert.equal(loginUrl.pathname, "/owner/login");
      assert.equal(loginUrl.searchParams.get("return_to"), href);
      const reauthenticated = await signIn(loginUrl);
      assert.equal(reauthenticated.returnTo, href);
      await assertReview(reauthenticated.returnTo, reauthenticated.cookie);
    });
  }
});
