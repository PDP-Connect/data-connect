// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Refusing an app's connection request from the console.
 *
 * Risk: the server answers a refusal with a redirect to the app's own return address, carrying
 * `access_denied`. The console sent that request with the default redirect handling, so the console
 * server fetched the app's address itself. A missing or unfriendly return page then showed the owner
 * "denial failed (404)" although the refusal was recorded, and the app was contacted from the wrong place.
 *
 * Oracle: the console's real deny builders send real HTTP requests to a local stand-in for the authorization
 * server that answers 302, and the stand-in's return target records every request it receives. The 302 shape
 * is the one the real server sends (pinned in reference-implementation/test/as-authorize-response-iss.test.ts).
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { mock } from "node:test";

type Approvals = typeof import("./operator-approvals.ts");

let approvals: Approvals;
let authorizationServer: Server;
let appReturnAddress: Server;
let authorizationServerUrl = "";
const appRequests: string[] = [];
const authorizationServerRequests: string[] = [];

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

test.before(async () => {
  // The app's return page does not exist, as for an app that has no page for a refusal.
  appReturnAddress = createServer((request, response) => {
    appRequests.push(`${request.method} ${request.url}`);
    response.statusCode = 404;
    response.end("not found");
  });
  const appUrl = await listen(appReturnAddress);

  authorizationServer = createServer((request, response) => {
    authorizationServerRequests.push(`${request.method} ${request.url}`);
    response.statusCode = 302;
    response.setHeader("Location", `${appUrl}/callback?error=access_denied&state=s1`);
    response.end();
  });
  authorizationServerUrl = await listen(authorizationServer);

  mock.module("server-only", { exports: {} });
  mock.module(new URL("./owner-token.ts", import.meta.url).href, {
    exports: {
      getAsInternalUrl: () => authorizationServerUrl,
      referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
      ReferenceServerUnreachableError: class extends Error {},
      withOwnerSessionCookie: async (init: RequestInit = {}) => init,
    },
  });
  approvals = await import("./operator-approvals.ts");
});

test.after(async () => {
  await Promise.all([close(authorizationServer), close(appReturnAddress)]);
});

test("refusing a staged app request succeeds on the server's redirect and never contacts the app", async () => {
  appRequests.length = 0;
  await approvals.denyConsentRequest("urn:request:staged");
  assert.equal(authorizationServerRequests.at(-1), "POST /consent/deny");
  assert.deepEqual(appRequests, [], "the console server must not open the app's return address");
});

test("refusing a pending app request from the approvals list succeeds on the server's redirect and never contacts the app", async () => {
  appRequests.length = 0;
  await approvals.denyPendingApproval({ approvalId: "approval-1", kind: "consent" });
  assert.equal(authorizationServerRequests.at(-1), "POST /consent/deny");
  assert.deepEqual(appRequests, [], "the console server must not open the app's return address");
});
