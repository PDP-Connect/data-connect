// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The page's starting account comes from a server-side read of /owner/sessions?view=account. The browser
 * later reads the same endpoint and treats a different CSRF token as a different session, so the server
 * read must carry the token the browser holds. Real console module, real reference AS.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  asRequest,
  installNextRequestMocks,
  issueSessionCookie,
  OWNER_PASSWORD,
  OWNER_SESSION_COOKIE,
  startReference,
} from "./owner-token-admission.harness.ts";

type ScopeModule = typeof import("./owner-account-scope.ts");

let reference: Awaited<ReturnType<typeof startReference>>;
let ownerCookie: string;
let browserCsrf: string;
let readDashboardOwnerAccount: ScopeModule["readDashboardOwnerAccount"];

async function browserAnswer(): Promise<{ csrfToken: string }> {
  const response = await fetch(`${reference.asUrl}/owner/sessions?view=account`, {
    headers: { Accept: "application/json", Cookie: `${OWNER_SESSION_COOKIE}=${ownerCookie}; pdpp_owner_csrf=${browserCsrf}` },
  });
  assert.equal(response.status, 200);
  return (await response.json()) as { csrfToken: string };
}

test.before(async () => {
  installNextRequestMocks(test, { renderCache: true });
  delete process.env.PDPP_OWNER_PASSWORD;
  reference = await startReference({ ownerAuthPassword: OWNER_PASSWORD });
  ({ readDashboardOwnerAccount } = await import("./owner-account-scope.ts"));
  ownerCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
  const loginPage = await fetch(`${reference.asUrl}/owner/login`, { headers: { Accept: "text/html" }, redirect: "manual" });
  const pair = loginPage.headers.getSetCookie().find((value) => value.startsWith("pdpp_owner_csrf="));
  assert.ok(pair, "the login page sets the CSRF cookie");
  const token = pair.slice("pdpp_owner_csrf=".length).split(";", 1)[0];
  assert.ok(token, "the CSRF cookie carries a token");
  browserCsrf = token;
});

test.after(async () => {
  await reference.stop();
});

test("the server read hands the browser the CSRF token the browser holds", async () => {
  const { payload, scope } = await asRequest(ownerCookie, () => readDashboardOwnerAccount(), browserCsrf);
  assert.equal(scope?.kind, "signed");
  assert.equal((payload as { csrfToken: string }).csrfToken, browserCsrf);
  assert.equal((payload as { csrfToken: string }).csrfToken, (await browserAnswer()).csrfToken);
});

test("without a CSRF cookie the scope is known but no starting account is handed over", async () => {
  const { payload, scope } = await asRequest(ownerCookie, () => readDashboardOwnerAccount(), null);
  assert.equal(scope?.kind, "signed");
  assert.equal(payload, null, "a token the browser does not hold would read as a different session");
});
