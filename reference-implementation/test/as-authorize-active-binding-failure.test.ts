// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
  encodeHostedMcpSelection,
  encodeHostedMcpStreamSelection,
  hostedMcpSourceKey,
  parseHostedMcpSelections,
  parseHostedMcpStreamSelections,
} from "../server/hosted-mcp-selection.ts";
import * as hostedUi from "../server/hosted-ui.ts";
import { computeHostedMcpDecisionDigest } from "../server/hosted-mcp-decision-digest.ts";
import { mountAsAuthorize } from "../server/routes/as-authorize.ts";
import {
  buildConsentClientDisplay,
  resolveHostedMcpPickerSnapshot,
  type ConsentPickerCapabilities,
} from "../server/routes/as-consent-ui-helpers.ts";
import { scopeFor } from "./helpers/scope-for.ts";

/** The digest the approval page would carry for this harness's client. */
async function reviewDigestFor(caps: ConsentPickerCapabilities): Promise<string> {
  const client = buildConsentClientDisplay({ registration_mode: "pre_registered_public" }, {} as never);
  return (await resolveHostedMcpPickerSnapshot(caps, scopeFor("owner_test"), client)).digest;
}

type CapturedRouteHandler = (...args: unknown[]) => unknown;

interface TestApp {
  get: (path: string, ...handlers: unknown[]) => TestApp;
  post: (path: string, ...handlers: unknown[]) => TestApp;
}

test("POST /oauth/authorize/mcp-package reports an active-binding storage failure as a safe server error", async () => {
  // A store outage used to become an empty binding list and then owner error
  // 400. This route-level harness injects that failed read and verifies the
  // OAuth error writer sees the established 500/server_error contract before
  // any package-creation effect can run.
  const postHandlers = new Map<string, CapturedRouteHandler>();
  let packageCreateCalls = 0;
  const oauthErrors: Array<{ code: string; message: string; status: number; extras?: Readonly<Record<string, unknown>> }> = [];
  const app: TestApp = {
    get: () => app,
    post: (_path: string, ...handlers: Array<unknown>) => {
      const handler = handlers.findLast((value): value is CapturedRouteHandler => typeof value === "function");
      if (handler) {
        postHandlers.set(_path, handler);
      }
      return app;
    },
  };

  const consentPickerCaps: ConsentPickerCapabilities = {
    canonicalConnectorKey: () => null,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async () => ({
      connector_id: "connector_under_test",
      source_declaration: {
        source: { id: "https://example.test/connectors/under-test", kind: "connector" },
      },
      streams: [{ name: "declared_stream" }],
    }),
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => {
      throw new Error("injected storage failure");
    },
    listRegisteredConnectorIds: async () => [],
    listKnownEmptyStreams: async () => [],
    projectBindingForWire: () => null,
  };
  mountAsAuthorize(app, {
    asPublicUrl: null,
    consentPickerCaps,
    consentStore: {} as never,
    consentUi: {} as never,
    createHostedMcpGrantPackage: async () => {
      packageCreateCalls += 1;
      throw new Error("must not create a package after a failed active-binding lookup");
    },
    ensureCsrfToken: () => "csrf_test",
    ensureRequestId: () => "req_test",
    getRegisteredClient: async () => ({ metadata: { redirect_uris: ["https://client.example/callback"] } }),
    ignoreAmbientPublicUrls: true,
    issueOAuthAuthorizationCodeForPackageDeviceCode: async () => null,
    nativeManifest: null,
    oauthError: (_res, status, code, message, extras) => {
      oauthErrors.push({ code, message, status, ...(extras ? { extras } : {}) });
    },
    providerName: "PDPP",
    requireCsrf: (() => undefined) as never,
    requireOwnerSession: (() => undefined) as never,
    resolveOwnerSubjectId: async () => "owner_local",
    resolveIssuer: () => "http://as.example",
    resolvePublicUrl: () => "http://as.example",
    selectionParsers: {
      parseHostedMcpSelections,
      parseHostedMcpStreamSelections,
    },
    stageOAuthAuthorizationCodeRequest: async () => undefined,
  });

  const postHandler = postHandlers.get("/oauth/authorize/mcp-package");
  assert.ok(postHandler, "mount must register the package POST handler");
  await postHandler(
    {
      body: { confirm_reviewed_decision: true,
        client_id: "client_test",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
        redirect_uri: "https://client.example/callback",
        response_type: "code",
        review_digest: await reviewDigestFor(consentPickerCaps),
        selection: encodeHostedMcpSelection({ connectionId: null, connectorId: "connector_under_test" }),
        stream: encodeHostedMcpStreamSelection({
          connectionId: null,
          connectorId: "connector_under_test",
          streamName: "declared_stream",
        }),
      },
      consentScope: scopeFor("owner_test"),
    },
    {}
  );

  assert.deepEqual(oauthErrors, [
    { code: "server_error", message: "Unable to verify active connection state", status: 500 },
  ]);
  assert.equal(packageCreateCalls, 0, "the outage must fail closed before package creation");
});

test("a failed mint can reopen the approval, but a code issuance failure leaves it spent", async () => {
  const postHandlers = new Map<string, CapturedRouteHandler>();
  const oauthErrors: Array<{ code: string; message: string; status: number; extras?: Readonly<Record<string, unknown>> }> = [];
  const app: TestApp = {
    get: () => app,
    post: (_path: string, ...handlers: Array<unknown>) => {
      const handler = handlers.findLast((value): value is CapturedRouteHandler => typeof value === "function");
      if (handler) {
        postHandlers.set(_path, handler);
      }
      return app;
    },
  };
  let consumed = 0;
  let failMint = true;
  let released = 0;
  let packageCreateCalls = 0;
  let revokedPackage: string | null = null;
  let revokedReason: string | undefined;
  const sourceKey = hostedMcpSourceKey({ connectionId: null, connectorId: "connector_under_test" });

  const consentPickerCaps: ConsentPickerCapabilities = {
    canonicalConnectorKey: () => null,
    encodeHostedMcpSelection,
    encodeHostedMcpStreamSelection,
    getConnectorManifest: async () => ({
      connector_id: "connector_under_test",
      source_declaration: {
        source: { id: "https://example.test/connectors/under-test", kind: "connector" },
      },
      streams: [{ name: "declared_stream" }],
    }),
    hostedMcpSourceKey,
    isInternalConnectorId: () => false,
    listActiveBindingsForGrant: async () => [{ connector_id: "connector_under_test", status: "active" }],
    listRegisteredConnectorIds: async () => [],
    listKnownEmptyStreams: async () => [],
    projectBindingForWire: () => null,
  };
  mountAsAuthorize(app, {
    asPublicUrl: null,
    consentChallengeStore: {
      saveNativeReview: async () => true,
      create: async () => undefined,
      expireDue: async () => 0,
      readPending: async () => ({
        authorizeParams: {
          client_id: "client_test",
          code_challenge: "a".repeat(43),
          code_challenge_method: "S256",
          redirect_uri: "https://client.example/callback",
          response_type: "code",
          state: "cleanup-test",
        },
        client: { metadata: { redirect_uris: ["https://client.example/callback"] } },
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        id: "cc_cleanup",
        ownerSubjectId: "owner_test",
        renderModelInputs: {} as never,
      }),
      consume: async () => {
        consumed += 1;
        return {
          authorizeParams: {
            client_id: "client_test",
            code_challenge: "a".repeat(43),
            code_challenge_method: "S256",
            redirect_uri: "https://client.example/callback",
            response_type: "code",
            state: "cleanup-test",
          },
          client: { metadata: { redirect_uris: ["https://client.example/callback"] } },
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          id: "cc_cleanup",
          ownerSubjectId: "owner_test",
          renderModelInputs: {} as never,
        };
      },
      release: async () => {
        released += 1;
        return true;
      },
    },
    consentPickerCaps,
    consentStore: {} as never,
    consentUi: {
      ...hostedUi,
      renderResultState: ({ title, body }) => hostedUi.renderResultState({ title, body }),
    },
    createHostedMcpGrantPackage: async () => {
      packageCreateCalls += 1;
      if (failMint) throw new Error("injected mint failure");
      return { package_id: "pkg_cleanup", token: "tok_cleanup" };
    },
    ensureCsrfToken: () => "csrf_test",
    ensureRequestId: () => "req_test",
    getRegisteredClient: async () => ({ metadata: { redirect_uris: ["https://client.example/callback"] } }),
    ignoreAmbientPublicUrls: true,
    issueOAuthAuthorizationCodeForPackageDeviceCode: async () => null,
    nativeManifest: null,
    oauthError: (_res, status, code, message, extras) => {
      oauthErrors.push({ code, message, status, ...(extras ? { extras } : {}) });
    },
    providerName: "PDPP",
    requireCsrf: (() => undefined) as never,
    requireOwnerSession: (() => undefined) as never,
    resolveOwnerSubjectId: async () => "owner_local",
    resolveIssuer: () => "http://as.example",
    resolvePublicUrl: () => "http://as.example",
    revokeGrantPackage: async (id, opts) => {
      revokedPackage = id;
      revokedReason = opts?.endedReason;
    },
    selectionParsers: {
      parseHostedMcpSelections,
      parseHostedMcpStreamSelections,
    },
    stageOAuthAuthorizationCodeRequest: async () => undefined,
  });

  const postHandler = postHandlers.get("/oauth/authorize/mcp-package");
  assert.ok(postHandler, "mount must register the package POST handler");
  let html = "";
  let httpStatus = 0;
  const browserResponse = {
    send(body: string) { html = body; },
    status(status: number) { httpStatus = status; return browserResponse; },
  };
  const approve = async (browser = false) => await postHandler(
    {
      body: { confirm_reviewed_decision: true,
        consent_challenge: "cc_cleanup",
        decision_digest: computeHostedMcpDecisionDigest({
          accessMode: "continuous",
          clientId: "client_test",
          grantExpiry: "",
          sources: [{ sourceKey, streamNames: ["declared_stream"] }],
        }),
        review_digest: await reviewDigestFor(consentPickerCaps),
        selection: encodeHostedMcpSelection({ connectionId: null, connectorId: "connector_under_test" }),
        stream: encodeHostedMcpStreamSelection({
          connectionId: null,
          connectorId: "connector_under_test",
          streamName: "declared_stream",
        }),
      },
      consentScope: scopeFor("owner_test"),
      headers: browser ? { accept: "text/html" } : {},
      wantsJson: !browser,
    },
    browser ? browserResponse : {}
  );

  await approve();
  assert.equal(released, 1, "a failed mint releases the claim");
  assert.equal(revokedPackage, null, "no package was created");
  failMint = false;
  await approve();

  assert.equal(consumed, 2, "both attempts claimed the owner-bound challenge");
  assert.equal(packageCreateCalls, 2);
  assert.equal(released, 1, "the code issuance failure does not release the challenge");
  assert.equal(revokedPackage, "pkg_cleanup", "the created package is cleaned up after issue failure");
  assert.equal(revokedReason, "approval_not_completed");
  assert.deepEqual(oauthErrors, [
    { code: "invalid_request", extras: { retryable: true }, message: "injected mint failure", status: 400 },
    { code: "server_error", extras: { retryable: false }, message: "Failed to issue authorization code for package", status: 500 },
  ]);

  await approve(true);
  assert.equal(httpStatus, 500);
  assert.match(html, /<header[^>]*>[\s\S]*?DataConnect/);
  assert.match(html, /This request could not be completed\./);
  assert.match(html, /Go back to the app that asked and try again\./);
  assert.doesNotMatch(html, /<button|Back to Apps/);
  assert.equal(released, 1, "the browser's spent request is also kept closed");
  assert.equal(oauthErrors.length, 2, "the browser received the page instead of an OAuth error");
});
