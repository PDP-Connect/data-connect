// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setupHref } from "./status/[connectionId]/connect-status-links.ts";

const CREDENTIAL_FIELDS_FILE = fileURLToPath(new URL("../sources/add/credential-fields.tsx", import.meta.url));
const BODIES_FILE = fileURLToPath(new URL("../sources/add/connect-bodies.tsx", import.meta.url));
const PAGE_FILE = fileURLToPath(new URL("./static-secret/[connectorId]/page.tsx", import.meta.url));
const ACTION_FILE = fileURLToPath(new URL("./static-secret/[connectorId]/actions.ts", import.meta.url));
const STATUS_PAGE_FILE = fileURLToPath(new URL("./status/[connectionId]/page.tsx", import.meta.url));
const STATUS_OUTCOME_FILE = fileURLToPath(new URL("./status/[connectionId]/first-sync-outcome.ts", import.meta.url));
const STATUS_LINKS_FILE = fileURLToPath(new URL("./status/[connectionId]/connect-status-links.ts", import.meta.url));
const LEGACY_STATUS_PAGE_FILE = fileURLToPath(
  new URL("./static-secret/[connectorId]/status/[connectionId]/page.tsx", import.meta.url)
);

// Hoisted to satisfy useTopLevelRegex; grouped by the surface they assert.
const GET_SETUP = /getStaticSecretSetup\(connectorId\)/;
// The form action is now mode-aware: createStaticSecretConnectionAction for new
// connections, replaceStaticSecretCredentialAction for credential-replace mode.
// Assert both are imported and referenced — the selector pattern is the invariant.
const FORM_ACTION_CREATE = /createStaticSecretConnectionAction/;
const FORM_ACTION_REPLACE = /replaceStaticSecretCredentialAction/;
const EXISTING_TARGET_ACTION = /action=\{connectionId \? replaceStaticSecretCredentialAction/;
const RETRY_CONNECTION_ID = /\{connectionId \? <input name="connection_id"/;
const DRAFT_RETRY_MODE = /draft_retry/;
const FIELDS_MAP = /setup\.credential_capture\.fields\.map/;
// F2: native HTML `required` must not be hardcoded to the field's own flag —
// it must also fall back to false whenever the BLOCK-level
// credential_capture.required is false (BOTH-OR-NONE's blank-optional
// case), so the browser's own validation cannot block a submission the
// server-side buildStaticSecretPayload/validateBundledSecret contract
// already accepts.
const REQUIRED_HONORS_BLOCK_LEVEL_FACT =
  /keyIsOptional=\{setup\.credential_capture\.required === false\}/;
// The per-field gate now lives in the shared field list, behind the block-level fact the page passes.
const FIELD_REQUIRED_BEHIND_BLOCK_FACT = /required=\{required && field\.required\}/;
const BODY_REQUIRED_FROM_BLOCK_FACT = /required=\{!keyIsOptional\}/;
const NO_FIELD_ONLY_REQUIRED_ATTRIBUTE = /required=\{field\.required\}/;
// Design "Every item": the name field shows only when an account of this service exists.
const CONNECTION_NAME_FIELD = /<AccountNameField accounts=\{accounts\} fieldName="display_name"/;
const HELP_URL = /field\.help_url/;
const OPENS_VIA_SYSTEM_BROWSER = /<OpenExternalLink/;
const OPEN_HELP_COPY = /helpLinkLabel\(helpUrl\)/;
const NO_PLACEHOLDER_HELP_LABEL = /Where to find|Sign-in help|>\s*here\s*<|this page/i;
const CREDENTIAL_COPY = /const copy = isKey \? keyCopy : savedSignInCopy/;
const SECRET_BOUNDARY_COPY = /copy\.storage\(name, dataHome\(\)\)/;
const STORAGE_NOT_READY_COPY = /copy\.storageNotReady/;
const RECONNECT_REPAIR_TITLE = /`Reconnect \$\{name\}`/;
const RECONNECT_REPAIR_SUBMIT = /reconnecting \? `Reconnect/;
const STALE_REPAIR_TITLE = /Update \$\{setup\.display_name\} credential/;
const STALE_REPAIR_SUBMIT = /Update credential and run sync/;
const NO_CONNECTOR_BRANCH = /connectorId\s*===/;
const NO_PROVIDER_COPY = /\bGmail\b|\bGitHub\b|app password|personal access token/i;
const NO_INGEST_COPY = /hidden until ingest accepts records/i;
const NO_ENV_VAR_COPY = /No deployment env var per account/;
const NO_TRANSIENT_NOTICE = /first_sync_started/;

const ACTION_USE_SERVER = /^"use server";/;
const REQUIRE_ACCESS = /await requireDashboardAccess\(/;
const CREATE_DRAFT = /createStaticSecretDraftConnection\(connectorId, setupFields, \{ displayName \}\)/;
const CAPTURE_SECRET = /captureStaticSecretCredential\(\{/;
const START_HELPER_IMPORT = /static-secret-start\.ts/;
const RUN_ID_AFTER_CAPTURE = /runIdAfterCapture\(/;
const RUN_START_HELPER = /runIdAfterCapture\([\s\S]{0,180}runConnectionNow/;
const CAPTURED_CONNECTION_ID = /const capturedConnectionId = captured\.connection_id/;
const CAPTURE_SETUP_FIELDS = /setupFields/;
const NO_AUTO_RESUME_FIELD_SUPPRESSION = /"auto_resume"\s+in\s+capture[\s\S]{0,120}return null/;
const TERMINAL_RETRY =
  /formRetryHrefWithConnectionId\(connectorId, draftConnectionId, errorMessage\(err\), setupFields/;
const STATUS_SURFACE_PATH = /\/connect\/status\//;
const STATUS_HREF_CALL = /statusHref\(/;
const NO_NOTICE_REDIRECT = /notice:\s*"first_sync_started"/;
const NO_LEGACY_BRANCH = /isStaticSecretConnector/;
const NO_SECRET_LOG = /console\.(log|error|warn)\([\s\S]*secret/;
const NO_BEARER = /Authorization:\s*`Bearer/;

const STATUS_FETCH = /getConnectionSetupStatus\(/;
const STATUS_SETUP_STATE = /setup_state/;
const STATUS_FAILED_STATE = /first_sync_failed/;
const STATUS_ZERO_YIELD_STATE = /first_sync_zero_yield/;
const STATUS_LAST_ERROR = /last_error/;
const STATUS_NOT_FOUND = /notFound\(\)/;
// The poll decision itself is tested in lib/connect-status-poll-stops.test.ts.
const STATUS_LIVE_POLLER = /<ConnectionStatusPoller key=\{runId \?\? connectionId\} decision=\{decision\} \/>/;
const STATUS_NO_PASSWORD_INPUT = /type="password"/;
const STATUS_NO_SECRET_INPUT = /name="secret"/;
const NO_UNPROVEN_FIRST_SYNC_COPY = /The first sync accepted records/;
const LEGACY_REDIRECT = /\/connect\/status\/\$\{encodeURIComponent/;

// Browser-session (SSO/browser-only login, e.g. ChatGPT) setup-status branch:
// binding-first classification must reach both the copy and the CTA, never
// the generic static-secret "Setup material needed" / "Re-enter credential"
// path (see reference-implementation's setupKindForConnection).
const BROWSER_LAUNCH_HREF_PATH = /\/connect\/browser-session\/\$\{encoded\}\/launch/;
const BROWSER_LAUNCH_DRAFT_PARAM = /draft:\s*status\.status\s*===\s*"draft"\s*\?\s*"1"\s*:\s*"0"/;
const NO_GENERIC_BROWSER_COPY = /Setup material needed|Re-enter credential and retry|provider credential/i;
const NO_BROWSER_STATIC_SECRET_ROUTE = /\/connect\/static-secret\//;
const SETUP_HREF_START = "export function setupHref";
const SETUP_HREF_END = "export function sourceDetailHref";
const BROWSER_HREF_START = 'if (status.setup_kind === "browser_session")';
const BROWSER_HREF_END =
  "const params = new URLSearchParams({ connection_id: status.connection_id });\n  return `/connect/static-secret/";
// connection_id, or retry lands on createStaticSecretConnectionAction and
// mints an orphaned second draft instead of repairing the stuck one — the
// draft-deadlock regression this file exists to prevent.
const STATIC_SECRET_HREF_CONNECTION_ID_PARAM = /connection_id:\s*status\.connection_id/;
const STATIC_SECRET_HREF_RETURN = /return `\/connect\/static-secret\/\$\{encoded\}\?\$\{params\.toString\(\)\}`/;

function sourceBlock(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `missing source marker: ${startMarker}`);
  assert.ok(end > start, `missing source end marker: ${endMarker}`);
  return source.slice(start, end);
}

test("static-secret page is an owner-session capture form, not an agent secret prompt", async () => {
  const src = `${await readFile(PAGE_FILE, "utf8")}\n${await readFile(BODIES_FILE, "utf8")}`;
  assert.match(src, GET_SETUP);
  // Mode-aware form actions: both create (new connection) and replace (repair/edit) must be wired.
  assert.match(src, FORM_ACTION_CREATE);
  assert.match(src, FORM_ACTION_REPLACE);
  assert.match(src, EXISTING_TARGET_ACTION);
  assert.match(src, RETRY_CONNECTION_ID);
  assert.match(src, DRAFT_RETRY_MODE);
  assert.match(src, FIELDS_MAP);
  // F2: the native `required` attribute must be gated by the block-level
  // credential_capture.required fact, never the field's own `required`
  // alone — otherwise the browser silently blocks a blank submission the
  // server-side contract already accepts (Venmo's exact failure mode).
  assert.match(src, REQUIRED_HONORS_BLOCK_LEVEL_FACT);
  assert.match(src, BODY_REQUIRED_FROM_BLOCK_FACT);
  assert.doesNotMatch(src, NO_FIELD_ONLY_REQUIRED_ATTRIBUTE);
  assert.match(await readFile(CREDENTIAL_FIELDS_FILE, "utf8"), FIELD_REQUIRED_BEHIND_BLOCK_FACT);
  assert.match(src, CONNECTION_NAME_FIELD);
  assert.match(src, HELP_URL);
  assert.match(
    src,
    OPENS_VIA_SYSTEM_BROWSER,
    "help_url must route through OpenExternalLink, not a bare <a>, so Tauri opens it in the system browser instead of the webview"
  );
  assert.match(src, OPEN_HELP_COPY);
  assert.doesNotMatch(src, NO_PLACEHOLDER_HELP_LABEL, "a help link is named for the page it opens, never \"here\" or a stock label");
  assert.doesNotMatch(await readFile(CREDENTIAL_FIELDS_FILE, "utf8"), NO_PLACEHOLDER_HELP_LABEL);
  assert.doesNotMatch(src, NO_CONNECTOR_BRANCH);
  // Repair brief 2 links to the repository's install guide; a URL is not provider-specific page copy.
  assert.doesNotMatch(src.replace(/href="[^"]*"/g, ""), NO_PROVIDER_COPY);
  assert.match(src, CREDENTIAL_COPY);
  assert.match(src, SECRET_BOUNDARY_COPY);
  assert.match(src, STORAGE_NOT_READY_COPY);
  assert.match(src, RECONNECT_REPAIR_TITLE);
  assert.match(src, RECONNECT_REPAIR_SUBMIT);
  assert.doesNotMatch(src, STALE_REPAIR_TITLE);
  assert.doesNotMatch(src, STALE_REPAIR_SUBMIT);
  assert.doesNotMatch(src, NO_INGEST_COPY);
  assert.doesNotMatch(src, NO_ENV_VAR_COPY);
  // The page must no longer carry a transient post-submit notice as the only
  // owner-visible state; that lifecycle now lives on the durable status page.
  assert.doesNotMatch(src, NO_TRANSIENT_NOTICE);
});

test("static-secret action redirects to the durable setup-status surface, not a transient notice", async () => {
  const src = await readFile(ACTION_FILE, "utf8");
  assert.match(src, ACTION_USE_SERVER);
  assert.match(src, REQUIRE_ACCESS);
  assert.match(src, GET_SETUP);
  assert.match(src, CREATE_DRAFT);
  assert.match(src, CAPTURE_SECRET);
  assert.match(src, START_HELPER_IMPORT);
  assert.match(src, RUN_ID_AFTER_CAPTURE);
  assert.match(src, RUN_START_HELPER);
  assert.match(src, CAPTURED_CONNECTION_ID);
  assert.match(src, CAPTURE_SETUP_FIELDS);
  assert.doesNotMatch(src, NO_AUTO_RESUME_FIELD_SUPPRESSION);
  // Success lands on the durable per-connection status surface, keyed on the
  // real connection id. A draft-created start failure returns to the repair
  // form instead of fabricating first_sync_pending with no run id.
  assert.match(src, STATUS_SURFACE_PATH);
  assert.match(src, STATUS_HREF_CALL);
  assert.match(src, TERMINAL_RETRY);
  assert.doesNotMatch(src, NO_NOTICE_REDIRECT);
  assert.doesNotMatch(src, NO_LEGACY_BRANCH);
  assert.doesNotMatch(src, NO_CONNECTOR_BRANCH);
  assert.doesNotMatch(src, NO_PROVIDER_COPY);
  assert.doesNotMatch(src, NO_SECRET_LOG);
  assert.doesNotMatch(src, NO_BEARER);
});

// Design Page 3: the page keeps the lifecycle but says it as one outcome; the setup-state names and ids are gone.
test("durable setup-status page reads the connection-scoped status route and surfaces lifecycle + failure", async () => {
  const page = await readFile(STATUS_PAGE_FILE, "utf8");
  const outcome = await readFile(STATUS_OUTCOME_FILE, "utf8");
  const src = page + outcome;
  // Reads the durable, connection-scoped setup-status route.
  assert.match(src, STATUS_FETCH);
  // Surfaces the projected lifecycle (running/pending/failed/active) and the
  // identifiers the owner needs, with no provider-specific branches.
  assert.match(src, STATUS_SETUP_STATE);
  assert.match(src, STATUS_FAILED_STATE);
  assert.match(src, STATUS_ZERO_YIELD_STATE);
  assert.match(src, STATUS_LAST_ERROR);
  // Design Page 3: setup-state names and raw ids never print.
  assert.doesNotMatch(src, /Setup state|Awaiting browser login|Awaiting credential/);
  assert.doesNotMatch(src, NO_UNPROVEN_FIRST_SYNC_COPY);
  // 404s a missing connection rather than fabricating a status.
  assert.match(src, STATUS_NOT_FOUND);
  // Transitional setup status refreshes automatically while it remains pending.
  assert.match(src, STATUS_LIVE_POLLER);
  // No provider-specific copy and no secret-bearing input on a read-only
  // status surface (the status page never captures a credential).
  assert.doesNotMatch(src, NO_PROVIDER_COPY);
  assert.doesNotMatch(src, STATUS_NO_PASSWORD_INPUT);
  assert.doesNotMatch(src, STATUS_NO_SECRET_INPUT);
});

// Design Page 3 ("Needs you" and the kind-specific retry): browser sessions return to the launch route.
test("durable setup-status page carries a browser-session branch with a launch-path retry CTA", async () => {
  const outcome = await readFile(STATUS_OUTCOME_FILE, "utf8");
  const linksSrc = await readFile(STATUS_LINKS_FILE, "utf8");
  const setupHrefSource = sourceBlock(linksSrc, SETUP_HREF_START, SETUP_HREF_END);
  const browserHref = sourceBlock(setupHrefSource, BROWSER_HREF_START, BROWSER_HREF_END);
  assert.match(outcome, /awaiting_browser_login/);
  assert.ok(outcome.includes("words.finishSignIn(name)"));
  assert.match(browserHref, BROWSER_LAUNCH_HREF_PATH);
  const launch = setupHref({
    connection_id: "cin_existing",
    connector_id: "sample",
    setup_kind: "browser_session",
    status: "draft",
  });
  const launchUrl = new URL(launch, "https://console.example");
  assert.equal(launchUrl.searchParams.get("connection_id"), "cin_existing");
  assert.match(browserHref, BROWSER_LAUNCH_DRAFT_PARAM);
  assert.doesNotMatch(browserHref, NO_BROWSER_STATIC_SECRET_ROUTE);
  assert.doesNotMatch(outcome, NO_GENERIC_BROWSER_COPY);
  assert.match(setupHrefSource, STATIC_SECRET_HREF_CONNECTION_ID_PARAM);
  assert.match(setupHrefSource, STATIC_SECRET_HREF_RETURN);
});

test("legacy static-secret setup-status URL redirects to the generic setup-status surface", async () => {
  const src = await readFile(LEGACY_STATUS_PAGE_FILE, "utf8");
  assert.match(src, LEGACY_REDIRECT);
  assert.doesNotMatch(src, STATUS_FETCH);
});
