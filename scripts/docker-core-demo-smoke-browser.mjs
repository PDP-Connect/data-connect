// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { startAddSourceTrace } from "./docker-core-add-source-trace.mjs";
import { chromium } from "patchright";
import { createConnectorInstallStore, inspectActiveConnector } from "../reference-implementation/server/connector-install/index.ts";
import { initDb } from "../reference-implementation/server/db.ts";
import { createSqliteConnectorInstanceStore } from "../reference-implementation/server/stores/connector-instance-store.ts";

const origin = requiredEnv("PDPP_CORE_SMOKE_ORIGIN");
const setupToken = requiredEnv("PDPP_CORE_SMOKE_SETUP_TOKEN");
const ownerPassword = requiredEnv("PDPP_CORE_SMOKE_OWNER_PASSWORD");
// Served from this checkout by the smoke's TLS ingress (see docker-core-demo-smoke.sh).
const clientId = "https://cimd.pdpp-smoke.test/docker-core-smoke-cimd.json";
const privateKeyPath = "/app/scripts/fixtures/docker-core-smoke-private-key.pem";

function requiredEnv(name) {
  const value = process.env[name];
  assert.ok(value, `${name} must be set`);
  return value;
}

async function waitForResponse(page, urlPath, method, action) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) => new URL(candidate.url()).pathname === urlPath && candidate.request().method() === method
    ),
    action(),
  ]);
  return response;
}

async function describeOrUnavailable(locator) {
  return (await locator.innerText({ timeout: 2_000 }).catch(() => "<unavailable>")).replace(/\s+/gu, " ");
}

function pkceChallenge(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

function signClientAssertion({ audience, clientId, privateKey }) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "docker-core-smoke-key", typ: "JWT" })).toString(
    "base64url"
  );
  const claims = Buffer.from(
    JSON.stringify({ aud: audience, exp: now + 60, iat: now, iss: clientId, sub: clientId })
  ).toString("base64url");
  const signingInput = `${header}.${claims}`;
  return `${signingInput}.${sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
}

// The image ships no Chrome Headless Shell, so name the full Chromium channel.
const browser = await chromium.launch({ channel: "chromium", headless: true });
let addSourceTrace;
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);

  const setup = await page.goto(`${origin}/setup`, { waitUntil: "domcontentloaded" });
  assert.equal(setup?.status(), 200, "first boot must show the owner setup form");
  await page.getByLabel("Setup code").fill(setupToken);
  await page.getByLabel("Password", { exact: true }).fill(ownerPassword);
  const claim = await waitForResponse(page, "/setup", "POST", () =>
    page.getByRole("button", { name: "Set up DataConnect" }).click()
  );
  assert.equal(claim.status(), 201, "setup token must claim first sign-in");

  await page.goto(`${origin}/owner/login?return_to=%2F`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Password", { exact: true }).fill(ownerPassword);
  const login = await waitForResponse(page, "/owner/login", "POST", () =>
    page.getByRole("button", { name: "Sign in" }).click()
  );
  assert.ok(login.status() < 400, `owner sign-in returned ${login.status()}`);
  await page.waitForURL(`${origin}/`, { timeout: 45_000 });
  const smokeServices = ["claude-code", "codex"];
  // A direct setup link on a fresh server explains which switch opens it.
  const switchName = "Data sources that copy from your own devices";
  await page.goto(`${origin}/data-sources/add/claude-code`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: /^Connect / }).waitFor({ state: "visible" });
  await page.getByText(switchName, { exact: false }).waitFor({ state: "visible" });
  await page.getByRole("link", { name: "Early features", exact: true }).click();
  await page.waitForURL(`${origin}/settings#early-feature-device-sources`);
  const deviceSources = page.getByRole("switch", { name: switchName, exact: true });
  await deviceSources.waitFor({ state: "visible" });
  // React's own properties are visible only in the page's world.
  await page.waitForFunction((label) => {
    const button = [...document.querySelectorAll('button[role="switch"]')]
      .find((element) => element.getAttribute("aria-label") === label);
    return button !== undefined && Object.keys(button).some((key) => key.startsWith("__reactProps$"));
  }, switchName, { isolatedContext: false });
  assert.equal(await deviceSources.getAttribute("aria-checked"), "false");
  const enableDeviceSources = await waitForResponse(page, "/settings", "POST", () => deviceSources.click());
  assert.ok(enableDeviceSources.ok(), `Device sources setting returned ${enableDeviceSources.status()}`);
  await page.getByRole("switch", { name: switchName, exact: true, checked: true }).waitFor({ state: "visible" });
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });

  addSourceTrace = startAddSourceTrace(page, {
    origin,
    servicePaths: smokeServices.map((connector) => `/data-sources/add/${connector}`),
  });
  // A menu link is a plain anchor until React hydrates it, so a press before
  // then loads a new document whatever the app does. Wait for hydration.
  await page.waitForFunction(() => {
    const link = [...document.querySelectorAll("a")].find((anchor) => anchor.textContent?.trim() === "Data sources");
    return link !== undefined && Object.keys(link).some((key) => key.startsWith("__reactProps$"));
  }, undefined, { isolatedContext: false });
  const documentId = await page.evaluate(() => {
    window.__coreSmokeDocumentId = crypto.randomUUID();
    return window.__coreSmokeDocumentId;
  });

  addSourceTrace.mark("stamp-set");
  addSourceTrace.mark("open-sources");
  await page.getByRole("link", { name: "Data sources", exact: true }).click();
  await page.waitForURL("**/data-sources");
  addSourceTrace.mark("open-add-list");
  await page.getByRole("link", { name: /Add a data source/ }).click();
  await page.waitForURL("**/data-sources/add");
  try {
    await page.getByTestId("add-source-list").first().waitFor({ state: "visible" });
    addSourceTrace.mark("add-list-visible");
  } catch (error) {
    const text = await page.locator("main").innerText().catch(() => "main text unavailable");
    throw new Error(`Add-source list did not become visible; page=${text.slice(0, 900)}`, { cause: error });
  }

  const sourceRowIds = await page
    .locator('[data-testid^="add-source-row-"]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-testid")));
  // The install store reads Core's database, so open it before the first
  // install check (the checks below run in this process, not in Core).
  initDb(process.env.PDPP_DB_PATH || "/var/lib/pdpp/pdpp.sqlite");
  for (const connector of smokeServices) {
    const sourceRow = page.getByTestId(`add-source-row-${connector}`);
    assert.equal(
      await sourceRow.count(),
      1,
      `runtime source catalog is missing ${connector}; rows=${JSON.stringify(sourceRowIds)}; page=${(await page.locator("main").innerText()).slice(0, 900)}`
    );
    // Opening the service never installs it; the person's Add press does,
    // then the page shows its command. Verify both, and the durable install.
    const beforeOpening = await inspectActiveConnector(createConnectorInstallStore(), connector);
    assert.equal(
      beforeOpening.status,
      "none",
      `${connector} must have no install before opening its service; status=${beforeOpening.status}; reason=${"reason" in beforeOpening ? beforeOpening.reason : "none"}`
    );
    addSourceTrace.mark("open-service");
    await sourceRow.getByRole("link").click();
    await page.waitForURL(`**/data-sources/add/${connector}`);
    const addButton = page.getByRole("button", { name: /^Add / });
    await addButton.waitFor({ state: "visible", timeout: 60_000 });
    const afterOpening = await inspectActiveConnector(createConnectorInstallStore(), connector);
    assert.equal(afterOpening.status, "none", `${connector} must not install from opening its page; status=${afterOpening.status}`);
    addSourceTrace.mark("press-add");
    await addButton.click();
    await page.getByTestId("program-command").waitFor({ state: "visible", timeout: 60_000 });
    addSourceTrace.mark("program-visible");
    const installed = await inspectActiveConnector(createConnectorInstallStore(), connector);
    assert.equal(
      installed.status,
      "active",
      `${connector} must have a verified active install; status=${installed.status}; reason=${"reason" in installed ? installed.reason : "none"}`
    );
    addSourceTrace.mark("return-to-list");
    await page.getByRole("link", { name: "Add a data source", exact: true }).click();
    await page.waitForURL("**/data-sources/add");
    await page.getByTestId("add-source-list").waitFor({ state: "visible" });
    addSourceTrace.mark("add-list-visible");
  }

  // Installing a connector package does not create an owner connection. Seed
  // the same disposable active-instance fixture used by hosted-mcp-oauth.test
  // so the real consent flow has a source with eligible streams to authorize.
  const connectorId = "claude-code";
  const installed = await inspectActiveConnector(createConnectorInstallStore(), connectorId);
  assert.equal(
    installed.status,
    "active",
    `${connectorId} must have a verified active install before OAuth; status=${installed.status}; reason=${"reason" in installed ? installed.reason : "none"}`
  );
  const connectorInstanceId = `cin_hosted_${connectorId}`;
  const now = new Date().toISOString();
  await createSqliteConnectorInstanceStore().upsert({
    connectorId,
    connectorInstanceId,
    createdAt: now,
    displayName: `${connectorId} Docker smoke fixture`,
    ownerSubjectId: "owner_local",
    sourceBinding: { fixture: connectorInstanceId },
    sourceBindingKey: connectorInstanceId,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });

  const documentIdAfterInstalls = await page.evaluate(() => window.__coreSmokeDocumentId);
  addSourceTrace.mark(documentIdAfterInstalls === documentId ? "document-stamp-match" :
    documentIdAfterInstalls === undefined ? "document-stamp-absent" : "document-stamp-different");
  assert.equal(documentIdAfterInstalls, documentId, "adding services must preserve the loaded app document");
  addSourceTrace.stop();
  addSourceTrace = undefined;

  const whatsapp = await page.goto(`${origin}/connect/manual-upload/whatsapp`, { waitUntil: "domcontentloaded" });
  assert.equal(whatsapp?.status(), 200, "WhatsApp manual-upload route must render");
  // The step region is also named "Choose the file"; wait for the file input itself.
  await page.getByRole("button", { name: /^Choose the file/ }).waitFor({ state: "visible" });
  assert.ok(
    (await page.locator("main").innerText()).match(/WhatsApp|export/i),
    "manual-upload route must render WhatsApp export instructions"
  );

  // The smoke's TLS ingress serves the CIMD document from this checkout. This
  // preserves Core's real URL fetch and SSRF checks while the private key stays
  // a committed, non-production test vector.
  const verifier = randomBytes(32).toString("base64url");
  const redirectUri = "http://localhost:42173/callback";
  const state = `core-smoke-${Date.now()}`;
  const authorize = new URL(`${origin}/oauth/authorize`);
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("redirect_uri", redirectUri);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", pkceChallenge(verifier));
  authorize.searchParams.set("code_challenge_method", "S256");

  await page.route(`${redirectUri}**`, async (route) =>
    route.fulfill({ status: 200, contentType: "text/plain", body: "OAuth callback captured" })
  );
  const authorized = await page.goto(authorize.toString(), { waitUntil: "domcontentloaded" });
  assert.equal(
    authorized?.status(),
    200,
    `OAuth request must reach owner consent; body=${(await page.locator("body").innerText()).slice(0, 500)}`
  );
  await page.getByRole("heading", { name: "DataConnect Docker Core smoke wants to read Claude Code", exact: true })
    .waitFor({ state: "visible" });
  // A toggle before hydration flips only the DOM checkbox; React then keeps
  // that DOM value without an onChange, so the selection stays empty and
  // Allow stays disabled. The consent screen sets data-hydrated from
  // an effect, which runs only after its handlers are live.
  await page.locator('[data-hydrated="true"]').waitFor({ state: "attached" });
  const shareClaudeCode = page.getByRole("checkbox", { name: "Claude Code", exact: true });
  const allowAccess = page.getByRole("button", { name: "Allow", exact: true });
  const confirmShare = page.getByRole("checkbox", { name: "This is what I want to share.", exact: true });
  await shareClaudeCode.check();
  // Allow also waits for the person's own tick on "This is what I want to share." The tick is for the choice made
  // when it was given, so a later change to the choice clears it and it is given again.
  await confirmShare.check();
  // Allow enables only when React state holds the selection. If a
  // toggle still did not register, re-toggle from the observed checkbox state.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await (await allowAccess.elementHandle()).waitForElementState("enabled", { timeout: 5_000 });
      break;
    } catch (err) {
      if (attempt === 3) {
        throw new Error(
          `consent Allow stayed disabled after ${attempt} toggles; checkbox checked=${await shareClaudeCode.isChecked()}`,
          { cause: err }
        );
      }
      if (await shareClaudeCode.isChecked()) {
        await shareClaudeCode.uncheck();
      }
      await shareClaudeCode.check();
      await confirmShare.check();
    }
  }
  // acceptConsentChallenge is a Next.js server action posting to this same
  // /consent page; tie the wait to that response instead of the eventual
  // full-document redirect so a slow response gives a clear cause, not a bare
  // waitForURL timeout.
  let acceptResponse;
  try {
    acceptResponse = await waitForResponse(page, "/consent", "POST", () => allowAccess.click());
  } catch (err) {
    throw new Error(
      `consent accept action never completed within its bound; page=${(await describeOrUnavailable(page.locator("body"))).slice(0, 500)}`,
      { cause: err }
    );
  }
  assert.ok(acceptResponse.ok(), `consent accept action returned ${acceptResponse.status()}`);
  await page.waitForURL(`${redirectUri}**`, { timeout: 45_000 });
  const callback = new URL(page.url());
  assert.equal(callback.searchParams.get("state"), state, "consent callback must preserve state");
  const code = callback.searchParams.get("code");
  assert.ok(code, "consent callback must carry an authorization code");

  const tokenEndpoint = `${origin}/oauth/token`;
  const privateKey = createPrivateKey(await readFile(privateKeyPath));
  const tokenResponse = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_assertion: signClientAssertion({ audience: tokenEndpoint, clientId, privateKey }),
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_id: clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }),
  });
  const tokenBody = await tokenResponse.json();
  assert.equal(tokenResponse.status, 200, `private_key_jwt token exchange failed: ${JSON.stringify(tokenBody)}`);
  assert.equal(tokenBody.token_type, "Bearer");
  assert.equal(typeof tokenBody.access_token, "string", "OAuth must issue an access token");
  console.log(
    "docker-core-demo-smoke: setup, two installs, runtime source catalog, WhatsApp route, and CIMD private_key_jwt OAuth passed"
  );
} catch (error) {
  if (addSourceTrace) {
    try {
      addSourceTrace.stop();
      await writeFile("/tmp/pdpp-core-smoke-add-source-trace.json", JSON.stringify(addSourceTrace.snapshot(), null, 2) + "\n", { mode: 0o600 });
    } catch {
      console.error("docker-core-demo-smoke: sanitized Add flow trace unavailable");
    }
  }
  throw error;
} finally {
  await browser.close();
}
