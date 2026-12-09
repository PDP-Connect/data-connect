// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";

/**
 * A signed-out owner must be sent to sign-in on the server, before anything throws a plain error:
 * in a production build an error that reaches a page's error boundary has lost everything but its
 * digest, so the signed-out case cannot be told apart there. These tests use the real Next
 * `redirect()` and check the error a boundary would never see: a NEXT_REDIRECT control-flow error.
 */
let modules: Promise<{
  refClient: typeof import("./ref-client.ts");
  verify: typeof import("./verify-session.ts");
}> | null = null;
let sessionValid = false;

function load() {
  modules ??= (async () => {
    mock.module("server-only", { exports: {} });
    mock.module("next/headers", {
      namedExports: { headers: async () => new Headers({ "x-pdpp-return-to": "/settings" }) },
    });
    mock.module(new URL("./owner-token.ts", import.meta.url).href, {
      namedExports: {
        referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
        getAsInternalUrl: () => "http://as.example.test",
        withOwnerSessionCookie: async (init: RequestInit = {}) => init,
        readDashboardOwnerSession: async () => sessionValid,
        ReferenceServerUnreachableError: class extends Error {},
      },
    });
    const verify = await import("./verify-session.ts");
    const refClient = await import("./ref-client.ts");
    return { refClient, verify };
  })();
  return modules;
}

function isSignInRedirect(thrown: unknown): boolean {
  const digest = (thrown as { digest?: unknown })?.digest;
  return typeof digest === "string" && digest.startsWith("NEXT_REDIRECT;") && digest.includes("/owner/login?return_to=");
}

const signedOutBody = JSON.stringify({ error: { code: "owner_session_required", message: "secret detail" } });

test("production: a session that ends during a protected read redirects to sign-in instead of throwing a plain error", async (t) => {
  const { refClient } = await load();
  sessionValid = true;
  t.mock.method(globalThis, "fetch", async () => new Response(signedOutBody, { status: 401 }));
  await assert.rejects(refClient.listConnectorSummaries(), isSignInRedirect);
});

test("production: a session that ends between the failure and Try again redirects on the retry too", async (t) => {
  const { refClient } = await load();
  sessionValid = true;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    // First read: the reference server is down. Retry: it is up but the session is gone.
    return calls === 1 ? new Response("{}", { status: 500 }) : new Response(signedOutBody, { status: 401 });
  });
  await assert.rejects(refClient.listConnectorSummaries(), (thrown) => !isSignInRedirect(thrown));
  await assert.rejects(refClient.listConnectorSummaries(), isSignInRedirect);
});

test("production: the page guard redirects to sign-in when there is no session, and lets a valid one through", async () => {
  const { verify } = await load();
  sessionValid = false;
  await assert.rejects(verify.verifyDashboardSession("/settings"), isSignInRedirect);
  sessionValid = true;
  await assert.doesNotReject(verify.verifyDashboardSession("/explore"));
});
