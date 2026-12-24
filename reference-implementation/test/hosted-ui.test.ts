// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: hosted-page assertions keep their semantic patterns beside each assertion.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
/**
 * Hosted-UI tranche tests.
 *
 * These assertions verify that the reference server's HTML pages
 * (`/consent`, `/device`, approval/deny results, `/owner/login`, and
 * the shared `/__pdpp/hosted-ui.css` asset) go through the shared
 * hosted-UI layer rather than route-local inline-styled HTML.
 *
 * We keep the assertions semantic — shared CSS link, brand marker,
 * page heading, key content — so the tests remain resilient to small
 * markup refactors of the hosted-ui module.
 */
import test from "node:test";
import { parseHTML } from "linkedom";
import { fileURLToPath } from "node:url";
import { initiateOwnerDeviceAuthorization } from "../server/auth.ts";
import { approvalNotConfirmed } from "../server/approval-confirmation.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { HOSTED_UI_CSS_PATH } from "../server/hosted-ui.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const SPOTIFY_MANIFEST = JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8"));

const TEST_PASSWORD = "hosted-ui-test-password";
const OWNER_SUBJECT_ID = "owner_local";
const NOW = "2026-05-31T00:00:00.000Z";

interface CloseableTestServer {
  readonly asPort: number;
  readonly asServer: { closeAllConnections?: () => void; close: (callback: () => void) => void };
  readonly rsServer: { closeAllConnections?: () => void; close: (callback: () => void) => void };
}

async function closeServer(server: CloseableTestServer): Promise<void> {
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  const closeWithTimeout = (srv: CloseableTestServer["asServer"]) =>
    new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      }, 2000);
      srv.close(() => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });
  await Promise.allSettled([closeWithTimeout(server.asServer), closeWithTimeout(server.rsServer)]);
}

async function withServer(
  opts: Record<string, unknown>,
  fn: (context: { asUrl: string }) => Promise<void>
): Promise<void> {
  const server: CloseableTestServer = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...opts,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await fn({ asUrl });
  } finally {
    await closeServer(server);
  }
}

async function startPendingConsent(asUrl: string): Promise<string> {
  const registerResp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(SPOTIFY_MANIFEST),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  if (!registerResp.ok) {
    throw new Error(`connector registration failed: ${registerResp.status}`);
  }
  await seedSpotifyInstance();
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
  const body = (await resp.json()) as { request_uri: string };
  return body.request_uri;
}

async function seedSpotifyInstance(): Promise<void> {
  const connectorId = canonicalConnectorKey(SPOTIFY_MANIFEST.connector_id);
  assert.ok(connectorId, "spotify manifest must resolve to a canonical connector key");
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId: "cin_hosted_ui_spotify",
    createdAt: NOW,
    displayName: "Hosted UI Spotify",
    ownerSubjectId: OWNER_SUBJECT_ID,
    sourceBinding: { account_hint: "hosted-ui@example.com" },
    sourceBindingKey: "hosted-ui@example.com",
    sourceKind: "account",
    status: "active",
    updatedAt: NOW,
  });
}

/**
 * Assertions shared by every hosted page. Proves the page went through
 * `renderHostedDocument` rather than a route-local inline `<style>` block.
 */
function assertHostedShell(html: string): void {
  assert.match(html, /^<!DOCTYPE html>/, "starts with DOCTYPE");
  assert.match(html, /<main class="hosted-ui-page(?: hosted-ui-console-page)?"/, "uses hosted-ui page shell");
  assert.match(html, /data-pdpp-hosted-ui/, "carries PDPP hosted-UI brand marker");
  assert.match(
    html,
    new RegExp(`<link[^>]+href="${HOSTED_UI_CSS_PATH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
    "links shared hosted-ui stylesheet"
  );
  assert.match(html, /hosted-ui-header/, "renders brand header");
  // The header is the instance identity alone. Consent screens are branded
  // with the party the owner trusts and is accountable to — here, the
  // instance. PDPP is the plumbing, and plumbing does not get the letterhead;
  // it keeps a quiet footer attribution instead, which is where Plaid puts
  // its own wordmark on a bank-branded screen.
  assert.doesNotMatch(html, /<span class="hosted-ui-wordmark">PDPP<\/span>/, "no protocol wordmark in the header");
  if (html.includes('data-console-style="true"')) {
    assert.match(html, /<span class="hosted-ui-provider" aria-label="DataConnect">DataConnect<\/span>/);
    assert.match(html, /<svg class="hosted-ui-mark" viewBox="120 190 606 452"/);
    assert.doesNotMatch(html, /hosted-ui-footer-attribution/);
  } else {
    assert.match(html, /<span class="hosted-ui-provider" aria-label="Provider">/, "header carries the instance name");
    assert.match(html, /hosted-ui-footer-attribution">Secured by PDPP</, "PDPP attribution moves to the footer");
  }
  assert.doesNotMatch(html, /<style>[\s\S]*body\s*{\s*font-family:\s*system-ui/, "no route-local inline style block");
}

function visibleTextOutsideDetails(html: string): string {
  const detailsTag = /<\/?details\b[^>]*>/gi;
  let visible = "";
  let depth = 0;
  let visibleStart = 0;
  let match = detailsTag.exec(html);
  while (match) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) visibleStart = detailsTag.lastIndex;
    } else {
      if (depth === 0) visible += html.slice(visibleStart, match.index);
      depth += 1;
    }
    match = detailsTag.exec(html);
  }
  if (depth === 0) visible += html.slice(visibleStart);
  return visible
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

test("hosted-ui: shared stylesheet is served under /__pdpp/hosted-ui.css", async () => {
  await withServer({}, async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}${HOSTED_UI_CSS_PATH}`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /text\/css/);
    const body = await resp.text();
    assert.match(body, /\.pdpp-display\b/, "includes PDPP type scale");
    assert.match(body, /\[data-surface="human"\]/, "includes semantic surfaces");
    assert.match(body, /\.hosted-ui-page/, "includes hosted-ui layout layer");
  });
});

test("hosted-ui: /consent uses the shared hosted-UI layer", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const resp = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    assert.match(html, /<h1[^>]*class="pdpp-display"/, "page uses pdpp-display heading");
    assert.match(html, /Longview/, "shows client name");
    assert.match(html, /concert-recommendation profile/, "shows purpose");
    assert.match(html, /data-surface="human"/, "frames consent as a human surface");
    // server-consent.md #1 and #2: first-look copy follows the shared title and plain summary.
    assert.match(html, /<h1[^>]*>An app wants to read Spotify<\/h1>/, "an app that proved nothing is not named in the headline");
    assert.match(html, /Says it is <bdi data-approval-claimed-name>Longview<\/bdi>\./);
    // server-consent-r4 P1: a known connection is named on the consent screen.
    assert.match(html, /What it can read[\s\S]*?Spotify[\s\S]*?Top artists/);
    const { document } = parseHTML(html);
    const kinds = document.querySelectorAll(".hosted-ui-consent-kinds [data-approval-type]");
    assert.equal(kinds.length, 1, "shows exactly one allowed kind");
    const kind = kinds[0];
    assert.equal(kind?.querySelector("[data-approval-reviewed-type-name]")?.textContent, "Top artists");
    assert.ok(kind?.querySelector("svg[data-approval-reviewed-tick][aria-hidden=true] path"));
    // RAISE-RULES 7: Allow and Don’t allow are the two equal cells of one pair, not one cell of a nested pair.
    assert.doesNotMatch(html, /<div class="hosted-ui-consent-pair"[^>]*>\s*<div class="hosted-ui-consent-pair"/);
    assert.doesNotMatch(
      visibleTextOutsideDetails(html),
      /\b(?:grant|client|scope|stream|token|oauth|pkce|par|request_uri|data types?)\b/i
    );
    assert.match(html, /action="\/consent\/review"/, "keeps review-first allow action");
    assert.match(html, /action="\/consent\/deny"/, "keeps deny action");
  });
});

test("hosted-ui: reviewed /consent keeps the same words and folds protocol facts into Details", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const reviewResp = await fetch(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(reviewResp.status, 200);
    const resp = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`);
    const html = await resp.text();
    assert.equal(resp.status, 200);
    // server-consent.md #1 and #2: reviewed approval repeats the owner copy and hides protocol facts.
    assert.match(html, /An app wants to read Spotify/);
    // message-order-2.md: protocol facts live behind the Technical details foot link.
    assert.doesNotMatch(html, /<summary>Details<\/summary>/);
    assert.match(html, /Technical details<\/a>/);
    assert.match(visibleTextOutsideDetails(html), /What it can read/);
    assert.doesNotMatch(
      visibleTextOutsideDetails(html),
      /\b(?:grant|client|scope|stream|token|oauth|pkce|par|request_uri|data types?)\b/i
    );
    assert.match(html, /name="approval_review_revision"/);
  });
});

test("hosted-ui: /device empty state uses the shared hosted-UI layer", async () => {
  await withServer({}, async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/device`);
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    assert.match(html, /<h1[^>]*>Connect a device<\/h1>/, "shows the device page title");
    assert.match(html, /Enter the code shown on your device\./, "explains what code to enter");
    assert.match(html, /data-console-style="true"/, "uses the shared DataConnect server-page styles");
    // The form posts to the lookup, so a GET never checks a code; the owner's click does.
    assert.match(html, /<form[^>]+method="POST" action="\/device\/lookup"/);
    assert.match(html, /<label[^>]*for="hosted-ui-user_code"/, "has labelled input");
    assert.match(html, /name="user_code" value="" type="text" autofocus autocomplete="one-time-code"/);
  });
});

test("hosted-ui: /device approval page uses the shared hosted-UI layer", async () => {
  await withServer({}, async ({ asUrl }) => {
    const pending = await initiateOwnerDeviceAuthorization("longview", { baseUrl: asUrl });
    const userCode = pending.user_code;
    assert.ok(typeof userCode === "string", "device authorization returns a user code");
    // Opening the link shows the code to confirm and decides nothing: the app and the Allow button come after
    // the owner continues.
    const landing = await fetch(`${asUrl}/device?user_code=${userCode}`);
    assert.equal(landing.status, 200);
    const landingHtml = await landing.text();
    assertHostedShell(landingHtml);
    assert.match(landingHtml, /action="\/device\/lookup"/, "continues through the lookup");
    assert.match(landingHtml, new RegExp(`name="user_code" value="${userCode}"`), "keeps the code from the link");
    assert.doesNotMatch(landingHtml, /action="\/device\/approve"/, "no approve control before the code is checked");
    assert.doesNotMatch(landingHtml, /Longview/, "does not say which app the code belongs to");

    const resp = await fetch(`${asUrl}/device/lookup`, {
      body: new URLSearchParams({ user_code: userCode }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    assert.match(html, /Connect a device/, "shows approval heading");
    assert.match(html, /data-surface="human"/, "frames approval as a human surface");
    assert.match(html, new RegExp(userCode), "shows user code");
    assert.match(html, /action="\/device\/approve"/, "keeps approve action");
    assert.match(html, /name="user_code" value="[A-Z0-9-]+"/);
    assert.doesNotMatch(html, /expires_at|\d{4}-\d{2}-\d{2}T\d{2}:/);
    assert.match(html, /name="_csrf"/);
    assert.match(html, /formaction="\/device\/deny"/);
    assert.match(html, />Allow this device<\/button>/);
    assert.match(html, />Don’t allow<\/button>/);
  });
});

test("hosted-ui: /device approval errors use plain words for browser forms", async () => {
  await withServer({}, async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/device/approve`, {
      body: new URLSearchParams({ subject_id: "owner_local", user_code: "missing-code" }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.ok(resp.status >= 400, "failed approval keeps a failure status");
    assert.match(resp.headers.get("content-type") || "", /text\/html/);
    const html = await resp.text();
    assert.match(html, /We could not approve this request\. Please try again\.|This request is no longer available\./);
    assert.doesNotMatch(html, /error_description|invalid_grant|device code not found/i);
    // RAISE-RULES 6: a failed state offers "Try again".
    assert.match(html, /<a class="hosted-ui-button" href="\/device">Try again<\/a>/);
    assert.match(html, /data-console-style="true"/);
  });
});

test("hosted-ui: /consent/approve result page uses the shared hosted-UI layer", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const reviewResp = await fetch(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(reviewResp.status, 200);
    const review = (await reviewResp.json()) as { approval_review_revision?: unknown };
    assert.equal(typeof review.approval_review_revision, "string", "consent review returns a revision");
    const reviewRevision = review.approval_review_revision as string;
    const resp = await fetch(`${asUrl}/consent/approve`, {
      body: new URLSearchParams({
        approval_review_revision: reviewRevision,
        confirm_reviewed_decision: "1", request_uri: requestUri,
      }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    // server-consent-r4 P3: one heading and one sentence keep the approved page concise.
    assert.equal((html.match(/<h1\b/g) || []).length, 1);
    assert.match(html, /<h1[^>]*>Access approved<\/h1>/, "shows one approval heading");
    assert.doesNotMatch(html, /You allowed this app to read your data/);
    assert.match(
      html,
      /<p class="pdpp-body">Access is ready; you can close this page and go back to the app, or stop this app reading your data later in DataConnect\.<\/p>/
    );
    assert.match(html, /data-surface="protocol"/, "technical details use protocol surface");
    assert.match(html, /Grant ID/, "includes grant id label");
  });
});

test("hosted-ui: an answer to an approval that fails is a page for a browser and JSON for a script", async () => {
  await withServer({}, async ({ asUrl }) => {
    const pending = await startPendingConsent(asUrl);
    const post = (path: string, body: Record<string, string>, accept?: string) =>
      fetch(`${asUrl}/consent/${path}`, {
        body: new URLSearchParams(body).toString(),
        headers: { ...(accept ? { Accept: accept } : {}), "Content-Type": "application/x-www-form-urlencoded" },
        method: "POST",
      });
    const failures: [string, Record<string, string>][] = [
      ["approve", { confirm_reviewed_decision: "1", request_uri: "urn:pdpp:pending-consent:gone" }],
      ["approve", { confirm_reviewed_decision: "1", request_uri: pending }],
      ["approve", { request_uri: pending }],
      ["deny", { request_uri: "urn:pdpp:pending-consent:gone" }],
    ];
    for (const [path, body] of failures) {
      const script = await post(path, body);
      assert.ok(script.status >= 400, `${path} is refused`);
      const { error } = (await script.json()) as { error: { message: string } };
      const page = await post(path, body, "text/html,application/xhtml+xml,*/*;q=0.8");
      assert.equal(page.status, script.status, "the page keeps the status");
      assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
      const html = await page.text();
      assertHostedShell(html);
      assert.match(html, script.status === 404 || script.status === 410 ? /<h1[^>]*>This link no longer works<\/h1>/ : /<h1[^>]*>Nothing was shared<\/h1>/);
      assert.match(html, script.status === 400 ? /Your server could not finish this\. Go back to the app and try again\./ : /Go back to the app and start again\./);
      assert.ok(!html.includes(error.message), "the protocol wording stays in the JSON");
    }
  });
});

test("hosted-ui: an app's link with an address the app did not register is a page for a browser and JSON for a script", async () => {
  await withServer({}, async ({ asUrl }) => {
    const link = `${asUrl}/oauth/authorize?${new URLSearchParams({ client_id: "longview", redirect_uri: "https://other.example/callback", response_type: "code" })}`;
    const open = (accept?: string) => fetch(link, { headers: accept ? { Accept: accept } : {}, redirect: "manual" });
    for (const accept of [undefined, "application/json", "text/html;q=0, */*"]) {
      const script = await open(accept);
      assert.equal(script.status, 400);
      assert.match(script.headers.get("content-type") ?? "", /^application\/json/);
      const { error, error_description } = (await script.json()) as { error: unknown; error_description: unknown };
      assert.deepEqual({ error, error_description }, { error: "invalid_request", error_description: "redirect_uri does not match a registered redirect URI" });
    }
    const page = await open("text/html,application/xhtml+xml,*/*;q=0.8");
    assert.equal(page.status, 400);
    assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
    const html = await page.text();
    assertHostedShell(html);
    assert.match(html, /can(&#39;|')t accept the link this app sent\. Go back to the app and start again\. If this keeps happening, tell the people who make the app\./);
    assert.doesNotMatch(html, /Your server could not finish this|redirect_uri/);
  });
});

test("hosted-ui: missing consent request uses one clear next step", async () => {
  await withServer({}, async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/consent?request_uri=missing-request`);
    assert.equal(resp.status, 404);
    const html = await resp.text();
    // server-consent-r3 P3: say the request is unavailable once and give one next step. The words are the console's.
    assert.match(html, /This request couldn’t be loaded\./);
    // The person may have approved it on another page, so this page says what can be true and never that nothing was shared.
    assert.match(html, /It expired or was already answered\./);
    assert.doesNotMatch(html, /Nothing was shared/);
    assert.match(html, /Go back to the app and connect again\./);
    assert.equal((html.match(/couldn’t be loaded/gi) ?? []).length, 1);
    assert.doesNotMatch(html, /no longer available|start again/);
    // A way on, as a control: the page is not a dead end.
    assert.match(html, /<a class="hosted-ui-button" data-variant="primary" href="\/">Go to Home<\/a>/);
  });
});

test("hosted-ui: /consent/deny result page uses the shared hosted-UI layer", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const resp = await fetch(`${asUrl}/consent/deny`, {
      body: new URLSearchParams({ request_uri: requestUri }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    // server-consent.md #1: the denial result uses the shared owner-facing copy.
    assert.match(html, /Nothing was shared/, "shows denial result");
  });
});

test("hosted-ui: /device/approve and /device/deny result pages use the shared hosted-UI layer", async () => {
  // Approve path
  await withServer({}, async ({ asUrl }) => {
    const pending = await initiateOwnerDeviceAuthorization("longview", { baseUrl: asUrl });
    const userCode = pending.user_code;
    assert.ok(typeof userCode === "string", "device authorization returns a user code");
    const approveResp = await fetch(`${asUrl}/device/approve`, {
      body: new URLSearchParams({ subject_id: "owner_local", user_code: userCode }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(approveResp.status, 200);
    const html = await approveResp.text();
    assertHostedShell(html);
    assert.match(html, /Your device can finish signing in\./, "shows device approval result");
  });

  // Deny path
  await withServer({}, async ({ asUrl }) => {
    const pending = await initiateOwnerDeviceAuthorization("longview", { baseUrl: asUrl });
    const userCode = pending.user_code;
    assert.ok(typeof userCode === "string", "device authorization returns a user code");
    const denyResp = await fetch(`${asUrl}/device/deny`, {
      body: new URLSearchParams({ subject_id: "owner_local", user_code: userCode }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    assert.equal(denyResp.status, 200);
    const html = await denyResp.text();
    assertHostedShell(html);
    assert.match(html, /The request was denied\./, "shows device deny result");
  });
});

test("hosted-ui: /owner/login reuses the shared hosted-UI layer", async () => {
  await withServer({ ownerAuthPassword: TEST_PASSWORD }, async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" } });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    assert.match(html, /Sign in to/, "shows sign-in heading");
    assert.match(html, /data-console-style="true"/);
    // No return_to query falls back to DEFAULT_RETURN_TO (owner-auth.ts), unchanged by the raise.
    assert.match(html, /name="return_to" value="\/owner\/login"/);
    assert.match(html, /name="_csrf"/);
    assert.match(html, /<label[^>]*for="hosted-ui-password"[^>]*>Password<\/label>/, "has labelled password input, in integration's word");
    assert.match(html, /data-surface="human"/, "owner login is framed as a human surface");
  });
});

test("hosted-ui: /owner/login disabled state still uses the shared hosted-UI layer", async () => {
  await withServer({}, async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" } });
    assert.equal(resp.status, 200);
    const html = await resp.text();
    assertHostedShell(html);
    assert.match(html, /<h1[^>]*>DataConnect<\/h1>/, "shows product heading");
    assert.match(html, /A password is not set\./, "explains that sign-in is off");
    assert.doesNotMatch(html, /hosted-ui-password/, "does not render password field");
  });
});

// message-order-2.md: the technical link reads facts without finalizing the approval.
test("hosted-ui: consent technical facts open one step away from visible record kinds", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const path = `/consent?request_uri=${encodeURIComponent(requestUri)}`;
    const main = await (await fetch(`${asUrl}${path}`)).text();
    assert.match(main, /An app wants to read Spotify/);
    assert.match(visibleTextOutsideDetails(main), /What it can read/);
    assert.doesNotMatch(main, /<summary>Details<\/summary>/);
    const technical = await (await fetch(`${asUrl}${path}&technical=1`)).text();
    assert.match(technical, /Protocol facts/);
    assert.match(technical, /Back to approval/);
    assert.match(technical, /action="\/consent\/review"/);
  });
});

/** The facts every server-drawn approval page states beside Allow, in the words of the shared approval list. */
function approvalPageFacts(html: string) {
  const buttons = [...html.matchAll(/<button\b[^>]*>([^<]*)<\/button>/g)].map(([, label]) => label);
  return {
    actions: buttons.filter(label => label === "Allow" || label === "Don’t allow" || /^Allow /.test(label ?? "")),
    heldData: html.includes("What happens to data it has read"),
    passingOn: html.includes("is not allowed to pass your data to anyone else"),
    tick: /<input form="[^"]+" type="checkbox" name="confirm_reviewed_decision" value="1" required \/> This is what I want to share\./.test(html),
    tickIsHidden: /type="hidden"[^>]*name="confirm_reviewed_decision"|name="confirm_reviewed_decision"[^>]*type="hidden"/.test(html),
  };
}

test("hosted-ui: the request page and the reviewed page state the same facts, with the person's tick and two actions", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const path = `/consent?request_uri=${encodeURIComponent(requestUri)}`;
    const request = await (await fetch(`${asUrl}${path}`)).text();
    await fetch(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    const reviewed = await (await fetch(`${asUrl}${path}`)).text();
    const expected = { actions: ["Allow", "Don’t allow"], heldData: true, passingOn: true, tick: true, tickIsHidden: false };
    assert.deepEqual(approvalPageFacts(request), expected, "the page drawn before the review");
    assert.deepEqual(approvalPageFacts(reviewed), expected, "the page drawn after the review");
    assert.doesNotMatch(request + reviewed, /Allow every data source/);
  });
});

test("hosted-ui: Allow on the request page is refused without the tick and approves nothing", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const post = (extra: Record<string, string>) => fetch(`${asUrl}/consent/review`, {
      body: new URLSearchParams({ request_uri: requestUri, ...extra }).toString(),
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    const refused = await post({});
    assert.equal(refused.status, 400);
    const body = (await refused.json()) as { error?: { code?: string; message?: string } };
    assert.deepEqual([body.error?.code, body.error?.message], [approvalNotConfirmed.code, approvalNotConfirmed.message]);
    const page = await (await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`)).text();
    assert.doesNotMatch(page, /name="approval_review_revision"/, "a refused Allow staged no review");
    const ticked = await post({ confirm_reviewed_decision: "1" });
    assert.equal(ticked.status, 200);
    assert.match(await ticked.text(), /name="approval_review_revision"/);
  });
});

test("hosted-ui: a client that sends JSON without an Accept header stages the review", async () => {
  await withServer({}, async ({ asUrl }) => {
    const requestUri = await startPendingConsent(asUrl);
    const staged = await fetch(`${asUrl}/consent/review`, {
      body: JSON.stringify({ request_uri: requestUri, subject_id: "owner_local" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(staged.status, 200, "a JSON body with no Accept header is a client call, not a browser form");
    const page = await (await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`)).text();
    assert.match(page, /name="approval_review_revision"/, "the review is staged");
  });
});
