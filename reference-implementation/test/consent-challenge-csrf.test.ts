// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { countGrantPackagesForOwner } from "../server/auth.ts";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import {
  computeHostedMcpDecisionDigest,
  type HostedMcpConsentChallengeModel,
} from "../server/routes/as-consent-ui-helpers.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { scopeFor } from "./helpers/scope-for.ts";

test("password-enabled consent challenges enforce CSRF for browser form media types and accept owner JSON", async (t) => {
  const password = "consent-csrf-test-password";
  const server = await startServer({
    asPort: 0,
    rsPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: password,
    quiet: true,
    ...TEST_INTROSPECTION_SERVER_OPTS,
  });
  const origin = `http://127.0.0.1:${server.asPort}`;
  try {
    const login = await fetch(`${origin}/owner/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
      redirect: "manual",
    });
    assert.equal(login.status, 302);
    const session = login.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("pdpp_owner_session="))
      ?.split(";")[0];
    assert.ok(session, "the test must exercise an authenticated owner with password protection enabled");

    const manifest = JSON.parse(
      readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8"),
    );
    manifest.connector_id = canonicalConnectorKeyFromManifest(manifest);
    const registered = await fetch(`${origin}/connectors`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: session },
      body: JSON.stringify(manifest),
    });
    assert.equal(registered.status, 201, await registered.text());
    const now = new Date().toISOString();
    await createSqliteConnectorInstanceStore().upsert({
      connectorId: manifest.connector_id,
      connectorInstanceId: "cin_csrf_spotify",
      createdAt: now,
      updatedAt: now,
      displayName: "Spotify CSRF test account",
      ownerSubjectId: "owner_local",
      sourceBinding: { fixture: "consent-csrf" },
      sourceBindingKey: "consent-csrf",
      sourceKind: "account",
      status: "active",
    });
    const registration = await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        application_type: "web",
        client_name: "Consent CSRF test client",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: ["https://client.example/callback"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(registration.status, 201);
    const client = (await registration.json()) as { client_id: string };
    const authorize = new URL("/oauth/authorize", origin);
    authorize.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "https://client.example/callback",
      response_type: "code",
      state: "consent-csrf-state",
      code_challenge: createHash("sha256")
        .update("consent-csrf-verifier-value-long-enough-for-pkce")
        .digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    const handoff = await fetch(authorize, { headers: { cookie: session }, redirect: "manual" });
    assert.equal(handoff.status, 302);
    const location = handoff.headers.get("location");
    assert.ok(location);
    const challenge = new URL(location).searchParams.get("challenge");
    assert.ok(challenge);
    const endpoint = `${origin}/oauth/authorize/consent-challenges/${challenge}`;
    const modelResponse = await fetch(endpoint, { headers: { cookie: session } });
    assert.equal(modelResponse.status, 200);
    const model = (await modelResponse.json()) as HostedMcpConsentChallengeModel;
    await t.test("both pickers disclose identifiers when choosing fields", async () => {
      assert.match((model as { recordIdentifiers?: string }).recordIdentifiers ?? "", /Each record also shows its ID, its type and which data source it came from, even when you hide fields\./);
      const fallback = await fetch(`${origin}/oauth/authorize/mcp-package`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/html", cookie: session },
        body: JSON.stringify({ confirm_reviewed_decision: true, ...Object.fromEntries(authorize.searchParams), consent_challenge: challenge }),
      });
      assert.equal(fallback.status, 400);
      assert.match(await fallback.text(), /Each record also shows its ID, its type and which data source it came from, even when you hide fields\./);
    });
    assert.equal((model.client as { nameNotice?: string | null }).nameNotice ?? null, null);
    await t.test("an unnamed app keeps its client identity and explains the missing name", async () => {
      const unnamedRegistration = await fetch(`${origin}/oauth/register`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ application_type: "web", grant_types: ["authorization_code"], redirect_uris: ["https://client.example/callback"], response_types: ["code"], token_endpoint_auth_method: "none" }),
      });
      assert.equal(unnamedRegistration.status, 201);
      const unnamedClient = await unnamedRegistration.json() as { client_id: string };
      const unnamedAuthorize = new URL(authorize);
      unnamedAuthorize.searchParams.set("client_id", unnamedClient.client_id);
      const unnamedHandoff = await fetch(unnamedAuthorize, { headers: { cookie: session }, redirect: "manual" });
      assert.equal(unnamedHandoff.status, 302);
      const unnamedChallenge = new URL(unnamedHandoff.headers.get("location")!).searchParams.get("challenge");
      assert.ok(unnamedChallenge);
      const unnamedResponse = await fetch(`${origin}/oauth/authorize/consent-challenges/${unnamedChallenge}`, { headers: { cookie: session } });
      assert.equal(unnamedResponse.status, 200);
      const unnamedModel = await unnamedResponse.json() as HostedMcpConsentChallengeModel;
      assert.equal(unnamedModel.client.name, unnamedClient.client_id);
      assert.match((unnamedModel.client as { nameNotice?: string | null }).nameNotice ?? "", /did not provide a name/);
      const fallback = await fetch(`${origin}/oauth/authorize/mcp-package`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "text/html", cookie: session },
        body: JSON.stringify({ confirm_reviewed_decision: true, ...Object.fromEntries(unnamedAuthorize.searchParams), consent_challenge: unnamedChallenge }),
      });
      assert.equal(fallback.status, 400);
      assert.match(await fallback.text(), /did not provide a name/);
    });
    const source = model.sources[0];
    assert.ok(source, "registered active source must appear in the real model");
    const stream = source.streams.find((candidate) => candidate.name === "saved_tracks");
    assert.ok(stream);
    const body = {
      access_mode: "single_use",
      grant_expiry: model.grantExpiry.defaultId,
      review_digest: model.reviewDigest,
      decision_digest: computeHostedMcpDecisionDigest({
        clientId: client.client_id,
        accessMode: "single_use",
        grantExpiry: model.grantExpiry.defaultId,
        sources: [{ sourceKey: source.id, streamNames: [stream.name] }],
      }),
      source_id: [source.id],
      stream: [stream.id],
    };
    const initialCount = await countGrantPackagesForOwner(scopeFor("owner_local"));

    await t.test("tampered decision digests cannot issue grants or consume the challenge", async () => {
      for (const decision of [
        { accessMode: "continuous", sources: [{ sourceKey: source.id, streamNames: [stream.name] }] },
        { accessMode: "single_use", sources: [] },
      ]) {
        const response = await fetch(`${endpoint}/accept`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", cookie: session },
          body: JSON.stringify({ confirm_reviewed_decision: true,
            ...body,
            decision_digest: computeHostedMcpDecisionDigest({ clientId: client.client_id, grantExpiry: model.grantExpiry.defaultId, ...decision }),
          }),
        });
        assert.equal(response.status, 400);
        assert.match(await response.text(), /This request changed since you reviewed it/);
        assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), initialCount);
        assert.equal(getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge)?.status, "pending");
      }
    });

    for (const accessMode of ["one_time", "banana"]) {
      await t.test(`unsupported access mode ${accessMode} cannot issue a grant`, async () => {
        const response = await fetch(`${endpoint}/accept`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", cookie: session },
          body: JSON.stringify({ confirm_reviewed_decision: true,
            ...body,
            access_mode: accessMode,
            decision_digest: computeHostedMcpDecisionDigest({
              clientId: client.client_id,
              accessMode,
              grantExpiry: model.grantExpiry.defaultId,
              sources: [{ sourceKey: source.id, streamNames: [stream.name] }],
            }),
          }),
        });
        assert.equal(response.status, 400, await response.clone().text());
        const error = await response.json() as { error: string; error_description: string };
        assert.equal(error.error, "invalid_request");
        assert.equal(error.error_description, "access_mode must be 'single_use' or 'continuous'");
        assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), initialCount);
        assert.equal(
          getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge)?.status,
          "pending",
        );
      });
    }

    for (const contentType of ["text/plain", "application/x-www-form-urlencoded"]) {
      await t.test(
        `${contentType} is rejected without a valid CSRF pair and leaves the challenge pending`,
        async () => {
          for (const forged of [false, true]) {
            const payload = new URLSearchParams({
              ...body,
              source_id: source.id,
              stream: stream.id,
              ...(forged ? { _csrf: "forged-token" } : {}),
            }).toString();
            const response = await fetch(`${endpoint}/accept`, {
              method: "POST",
              headers: {
                accept: "application/json",
                "content-type": contentType,
                cookie: `${session}${forged ? "; pdpp_owner_csrf=forged-token" : ""}`,
                origin: "https://attacker.example",
              },
              body: payload,
            });
            assert.equal(response.status, 403, await response.clone().text());
            const error = (await response.json()) as { error: { code: string } };
            assert.equal(error.error.code, "csrf_token_invalid");
            assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), initialCount);
            assert.equal(
              getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge)
                ?.status,
              "pending",
            );
          }
        },
      );
    }

    await t.test("an untrusted origin receives no permission for a credentialed JSON preflight", async () => {
      const response = await fetch(`${endpoint}/accept`, {
        method: "OPTIONS",
        headers: {
          origin: "https://attacker.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      assert.notEqual(response.headers.get("access-control-allow-credentials"), "true");
    });

    await t.test(
      "the console's JSON request shape accepts the same owner decision without a CSRF field or cookie",
      async () => {
        const response = await fetch(`${endpoint}/accept`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", cookie: session },
          body: JSON.stringify({ ...body, confirm_reviewed_decision: true }),
        });
        assert.equal(response.status, 200, await response.clone().text());
        const result = (await response.json()) as { redirect_url: string };
        const callback = new URL(result.redirect_url);
        assert.equal(callback.origin, "https://client.example");
        assert.equal(callback.searchParams.get("state"), "consent-csrf-state");
        assert.ok(callback.searchParams.get("code"));
        assert.equal(await countGrantPackagesForOwner(scopeFor("owner_local")), initialCount + 1);
        assert.equal(
          getDb().prepare("SELECT status FROM consent_challenges WHERE id = ?").get<{ status: string }>(challenge)
            ?.status,
          "accepted",
        );
      },
    );
  } finally {
    server.asServer.closeAllConnections();
    server.rsServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => server.asServer.close(() => resolve())),
      new Promise<void>((resolve) => server.rsServer.close(() => resolve())),
    ]);
    closeDb();
  }
});
