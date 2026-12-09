// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/**
 * The server-rendered sign-in, forgot-password and approval pages share one
 * look: the app's logo mark, the shared heading, no small label above the
 * heading, and no "Secured by PDPP" footer. This renders the three real routes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { FORGOT_PASSWORD_WORDS } from "../server/forgot-password-words.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { NAV_BRAND_MARK } from "../vendor/brand-react/src/approval-marks.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

const SPOTIFY_MANIFEST = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../fixtures/seed-manifests/spotify.json"), "utf8"),
);
const PASSWORD = "hosted-sign-in-design-password";

async function withServer(fn: (asUrl: string) => Promise<void>): Promise<void> {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    ownerAuthPassword: PASSWORD,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  });
  try {
    await fn(`http://localhost:${server.asPort}`);
  } finally {
    await closeTestServer(server);
  }
}

async function ownerCookie(asUrl: string): Promise<string> {
  const login = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" } });
  const html = await login.text();
  const csrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const jar = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const res = await fetch(`${asUrl}/owner/login`, {
    body: new URLSearchParams({ _csrf: csrf, password: PASSWORD, return_to: "/consent" }),
    headers: { Accept: "text/html", Cookie: jar, "Content-Type": "application/x-www-form-urlencoded" },
    method: "POST",
    redirect: "manual",
  });
  const session = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
  return [jar, ...session].filter(Boolean).join("; ");
}

async function pendingConsentUri(asUrl: string): Promise<string> {
  await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(SPOTIFY_MANIFEST),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const connectorId = canonicalConnectorKey(SPOTIFY_MANIFEST.connector_id);
  assert.ok(connectorId);
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: "cin_sign_in_design_spotify",
    createdAt: "2026-05-31T00:00:00.000Z",
    displayName: "Spotify",
    ownerSubjectId: "owner_local",
    sourceBinding: { account_hint: "design@example.com" },
    sourceBindingKey: "design@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: "2026-05-31T00:00:00.000Z",
  });
  const resp = await fetch(`${asUrl}/oauth/par`, {
    body: JSON.stringify({
      authorization_details: [
        {
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          purpose_description: "Maintain a concert-recommendation profile over time",
          source: { id: SPOTIFY_MANIFEST.connector_id, kind: "connector" },
          streams: [{ name: "top_artists", view: "basic" }],
          type: "https://pdpp.dev/data-access",
        },
      ],
      client_display: { name: "Longview" },
      client_id: "longview",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  return ((await resp.json()) as { request_uri: string }).request_uri;
}

function assertSharedLook(html: string, where: string): void {
  assert.match(html, /data-console-style="true"/, `${where}: uses the shared product page style`);
  assert.ok(html.includes(`<svg class="hosted-ui-mark" viewBox="${NAV_BRAND_MARK.viewBox}"`), `${where}: carries the app's logo mark`);
  assert.match(html, /<h1 id="hosted-ui-page-title" class="pdpp-display"/, `${where}: uses the shared heading`);
  assert.doesNotMatch(html, /pdpp-eyebrow/, `${where}: no small label above the heading`);
  assert.doesNotMatch(html, /Secured by PDPP|hosted-ui-footer/, `${where}: no PDPP footer`);
}

test("sign-in, forgot password and approval share one look", async () => {
  await withServer(async (asUrl) => {
    const signIn = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" } });
    const signInHtml = await signIn.text();
    assertSharedLook(signInHtml, "sign-in");
    assert.match(signInHtml, /<button type="submit" class="hosted-ui-button" data-variant="primary">Sign in<\/button>/);

    const recover = await fetch(`${asUrl}/owner/recover`, { headers: { Accept: "text/html" } });
    assert.equal(recover.status, 200);
    const recoverHtml = await recover.text();
    assertSharedLook(recoverHtml, "forgot password");
    assert.ok(recoverHtml.includes(`<p class="pdpp-body-lg">${FORGOT_PASSWORD_WORDS.stillSignedIn}</p>`), "forgot password: its lede");
    // This server's password comes from its environment, so the page offers no recovery code form, only the way
    // that works (people-sign-in and owner-recovery tests cover the form).
    assert.ok(recoverHtml.includes(`<p class="pdpp-body">${FORGOT_PASSWORD_WORDS.environment}</p>`), "forgot password: the way back in");

    const cookie = await ownerCookie(asUrl);
    const requestUri = await pendingConsentUri(asUrl);
    const approval = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`, {
      headers: { Accept: "text/html", Cookie: cookie },
    });
    assert.equal(approval.status, 200);
    const approvalHtml = await approval.text();
    assertSharedLook(approvalHtml, "approval");
    assert.match(approvalHtml, /action="\/consent\/review"/);
  });
});
