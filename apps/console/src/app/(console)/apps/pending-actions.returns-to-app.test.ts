// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Allow in the console's review (/apps/approvals/<id>) must finish the
 * request the way the server's own approval page does.
 *
 * Runs the real console Server Action against a real reference server
 * started in-process (see owner-token-admission.harness.ts). The app's
 * redirect_uri is a small HTTP server here, so a request that reaches it
 * from the console's own process is recorded.
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  asRequest,
  installNextRequestMocks,
  RedirectSignal,
  startReference,
} from "../lib/owner-token-admission.harness.ts";

type PendingActions = typeof import("./pending-actions.ts");
type RefClient = typeof import("../lib/ref-client.ts");

// Non-literal specifiers keep the reference server out of the console's
// type-check program; it is type-checked under its own tsconfig.
const riDir: string = "../../../../../../reference-implementation";

let reference: Awaited<ReturnType<typeof startReference>>;
let app: { calls: string[]; server: Server; url: string };
let denyPendingApprovalAction: PendingActions["denyPendingApprovalAction"];
let approveReviewedPendingApprovalAction: PendingActions["approveReviewedPendingApprovalAction"];
let getPendingApprovalReview: RefClient["getPendingApprovalReview"];
let listPendingApprovals: RefClient["listPendingApprovals"];
let rawConnectorId: string;
let manifest: { connector_id: string; source_declaration?: { source?: { id?: string } }; streams: Array<{ name: string }> };

async function startApp(): Promise<typeof app> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("app callback");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { calls, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function json(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const resp = await fetch(url, init);
  const body = (await resp.json()) as Record<string, unknown>;
  assert.ok(resp.ok, `${url} -> ${resp.status} ${JSON.stringify(body)}`);
  return body;
}

test.before(async () => {
  installNextRequestMocks(test);
  delete process.env.PDPP_OWNER_PASSWORD;
  reference = await startReference({});
  app = await startApp();
  ({ approveReviewedPendingApprovalAction, denyPendingApprovalAction } = await import("./pending-actions.ts"));
  ({ getPendingApprovalReview, listPendingApprovals } = await import("../lib/ref-client.ts"));

  const { canonicalConnectorKeyFromManifest } = (await import(`${riDir}/server/connector-key.ts`)) as {
    canonicalConnectorKeyFromManifest: (m: unknown) => string | null;
  };
  const { createRequestConnectorInstanceStore } = (await import(`${riDir}/server/request-store-factories.ts`)) as {
    createRequestConnectorInstanceStore: () => { upsert: (row: Record<string, unknown>) => Promise<unknown> };
  };
  const raw = JSON.parse(
    readFileSync(new URL(`${riDir}/fixtures/seed-manifests/spotify.json`, import.meta.url), "utf8")
  ) as typeof manifest;
  rawConnectorId = raw.connector_id;
  const canonical = canonicalConnectorKeyFromManifest(raw);
  manifest = canonical ? { ...raw, connector_id: canonical } : raw;
  await json(`${reference.asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const now = new Date().toISOString();
  const connectorInstanceId = `cin_console_${manifest.connector_id}`;
  await createRequestConnectorInstanceStore().upsert({
    connectorId: manifest.connector_id,
    connectorInstanceId,
    createdAt: now,
    displayName: "test account",
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
});

test.after(async () => {
  app.server.closeAllConnections();
  await new Promise<void>((resolve) => app.server.close(() => resolve()));
  await reference.stop();
});

async function approvalIdFor(requestUri: string): Promise<string> {
  const pending = await asRequest(null, () => listPendingApprovals());
  for (const row of pending.data) {
    if (row.kind !== "consent") continue;
    const review = await asRequest(null, () => getPendingApprovalReview(row.approval_id));
    if (review.kind === "consent" && review.request_uri === requestUri) {
      return row.approval_id;
    }
  }
  throw new Error(`no pending approval for ${requestUri}`);
}

/** The form the review posts for Allow; the tick is the person's own and is sent only when set. */
async function allowForm(approvalId: string, ticked = true): Promise<FormData> {
  const review = await asRequest(null, () => getPendingApprovalReview(approvalId));
  assert.equal(review.kind, "consent");
  const form = new FormData();
  if (ticked) form.set("confirm_reviewed_decision", "1");
  form.set("approval_id", approvalId);
  form.set("approval_review_revision", review.approval_review_revision);
  form.set("kind", "consent");
  form.set("request_uri", review.request_uri);
  return form;
}

/** Press Allow in the console review, exactly as the form posts it. */
async function allowInConsole(approvalId: string, ticked = true, form?: FormData): Promise<string> {
  const posted = form ?? await allowForm(approvalId, ticked);
  try {
    await asRequest(null, () => approveReviewedPendingApprovalAction(posted));
  } catch (err) {
    if (err instanceof RedirectSignal) return err.url;
    throw err;
  }
  assert.fail("the action must end in a redirect");
}

async function requestAppAccess() {
  const redirectUri = `${app.url}/callback`;
  const client = await json(`${reference.asUrl}/oauth/register`, {
    body: JSON.stringify({
      application_type: "native",
      client_name: "Callback App",
      grant_types: ["authorization_code"],
      redirect_uris: [redirectUri],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const clientId = String(client.client_id);
  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URL(`${reference.asUrl}/oauth/authorize`);
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("redirect_uri", redirectUri);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("state", "app-state-1");
  authorize.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  authorize.searchParams.set("code_challenge_method", "S256");
  authorize.searchParams.set(
    "authorization_details",
    JSON.stringify([
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
        purpose_description: "Read listening history.",
        source: {
          id:
            manifest.source_declaration?.source?.id ??
            `https://registry.pdpp.dev/connectors/${encodeURIComponent(manifest.connector_id)}`,
          kind: "connector",
        },
        streams: [{ name: "*" }],
        type: "https://pdpp.dev/data-access",
      },
    ])
  );
  const handoff = await fetch(authorize, { redirect: "manual" });
  assert.equal(handoff.status, 302, await handoff.clone().text());
  const requestUri = new URL(handoff.headers.get("location") ?? "", reference.asUrl).searchParams.get("request_uri");
  assert.ok(requestUri, "authorize hands off to /consent with a request_uri");

  const approvalId = await approvalIdFor(requestUri);
  const pending = await asRequest(null, () => listPendingApprovals());
  const clientFacts = pending.data.find((item) => item.approval_id === approvalId)?.client;
  assert.equal(clientFacts?.display_name, "Callback App");
  assert.equal(clientFacts?.return_host, "this computer");
  return { approvalId, clientId, redirectUri, verifier };
}

test("an app's request allowed in the console sends the browser back to the app with an unused code", async () => {
  const { approvalId, clientId, redirectUri, verifier } = await requestAppAccess();
  const destination = await allowInConsole(approvalId);

  assert.deepEqual(app.calls, [], "nothing but the person's browser may open the app's redirect_uri");
  const back = new URL(destination);
  assert.equal(`${back.origin}${back.pathname}`, redirectUri, `browser goes back to the app, not ${destination}`);
  assert.equal(back.searchParams.get("state"), "app-state-1");
  const code = back.searchParams.get("code");
  assert.ok(code, "the redirect carries the authorization code");

  const token = await fetch(`${reference.asUrl}/oauth/token`, {
    body: new URLSearchParams({
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }).toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  assert.equal(token.status, 200, `the app can still redeem its code: ${await token.clone().text()}`);
});

test("Allow pressed without the tick shares nothing; the tick alone lets the same request through", async () => {
  const { approvalId } = await requestAppAccess();
  const refused = new URL(await allowInConsole(approvalId, false), "http://console.test");
  // The page's own words say why (the Allow button is enabled before the page's scripts load).
  assert.equal(refused.pathname, `/apps/approvals/${approvalId}`);
  assert.equal(refused.searchParams.get("problem"), "unconfirmed");
  const pending = await json(`${reference.asUrl}/_ref/approvals/${approvalId}/outcome`);
  assert.equal(pending.state, "waiting", "no grant is created by Allow alone");
  const allowed = new URL(await allowInConsole(approvalId));
  assert.ok(allowed.searchParams.get("code"), "the same request is allowed once the person ticks");
});

test("Allow pressed twice sends the browser to the same address both times, and the one code works once", async () => {
  const { approvalId, clientId, redirectUri, verifier } = await requestAppAccess();
  // The second press is the same form posted again: the page is not read a second time.
  const form = await allowForm(approvalId);
  const first = await allowInConsole(approvalId, true, form);
  const second = await allowInConsole(approvalId, true, form);
  assert.equal(second, first, "the second press gets the first press's redirect, with the same code");
  const code = new URL(first).searchParams.get("code");
  assert.ok(code);
  const redeem = () =>
    fetch(`${reference.asUrl}/oauth/token`, {
      body: new URLSearchParams({ client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
  assert.equal((await redeem()).status, 200, "the app can redeem the code it was sent");
  assert.notEqual((await redeem()).status, 200, "a code is still single use");
});

test("denying a request from review redirects to Apps with its refusal confirmation", async () => {
  const { approvalId } = await requestAppAccess();
  const form = new FormData();
  form.set("approval_id", approvalId);
  form.set("kind", "consent");
  form.set("deny_confirmation", "yes");
  await assert.rejects(asRequest(null, () => denyPendingApprovalAction(form)), {
    url: `/apps?refused_request=${approvalId}`,
  });
  const outcome = await json(`${reference.asUrl}/_ref/approvals/${approvalId}/outcome`);
  assert.equal(outcome.state, "refused");
  assert.equal(outcome.refusedByOwner, true);
  assert.equal(outcome.name, "Callback App");
  assert.deepEqual(app.calls, []);
});

test("an agent's request allowed in the console hands the waiting agent its access", async () => {
  const flow = (await import(`${riDir}/examples/third-party-app/lib/flow.ts`)) as {
    buildParRequest: (input: Record<string, unknown>) => unknown;
    registerClient: (input: Record<string, unknown>) => Promise<{ client_id: string }>;
    stageParRequest: (input: { asUrl: string; request: unknown }) => Promise<{ request_uri: string }>;
  };
  const { DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN } = (await import(`${riDir}/server/reference-local-defaults.ts`)) as {
    DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN: string;
  };
  const registered = await flow.registerClient({
    asUrl: reference.asUrl,
    initialAccessToken: DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN,
    metadata: { client_name: "Waiting Agent", token_endpoint_auth_method: "none" },
  });
  const staged = await flow.stageParRequest({
    asUrl: reference.asUrl,
    request: flow.buildParRequest({
      accessMode: "single_use",
      clientId: registered.client_id,
      clientName: "Waiting Agent",
      purposeCode: "https://pdpp.dev/purpose/personal_assistant",
      purposeDescription: "Answer questions.",
      sourceId: rawConnectorId,
      sourceKind: "connector",
      streamName: manifest.streams[0]?.name,
    }),
  });
  const start = await json(`${reference.asUrl}/agent-connect`, {
    body: JSON.stringify({ client_id: registered.client_id, request_uri: staged.request_uri }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });

  await allowInConsole(await approvalIdFor(staged.request_uri));

  const poll = await fetch(String(start.token_url), {
    body: JSON.stringify({ polling_code: start.polling_code }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const body = (await poll.json()) as Record<string, unknown>;
  assert.equal(poll.status, 200, JSON.stringify(body));
  assert.equal(typeof body.access_token, "string", "the agent receives its access by polling");
});

test("only an app's authorization response is handed to the browser", async () => {
  const { appAuthorizationResponse } = await import("../lib/operator-approvals.ts");
  assert.equal(
    appAuthorizationResponse("https://app.example/cb?code=c1&state=s&iss=x"),
    "https://app.example/cb?code=c1&state=s&iss=x"
  );
  assert.equal(appAuthorizationResponse("http://127.0.0.1:8080/cb?code=c1"), "http://127.0.0.1:8080/cb?code=c1");
  assert.equal(appAuthorizationResponse("http://[::1]:8080/cb?code=c1"), "http://[::1]:8080/cb?code=c1");
  for (const refused of [
    null,
    "",
    "/apps?code=c1",
    "javascript:alert(1)//?code=c1",
    "data:text/html,x?code=c1",
    "http://app.example/cb?code=c1",
    "https://app.example/cb",
    "https://app.example/cb?error=access_denied",
  ]) {
    assert.throws(() => appAuthorizationResponse(refused), `${refused} must be refused`);
  }
});
