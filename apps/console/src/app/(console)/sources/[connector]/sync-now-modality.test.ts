// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Source-text invariants for the connector detail page's modality-aware
 * primary action.
 *
 * `page.tsx` is a server component with no JSX render harness in this app, so
 * we assert the structural properties by reading the source - the same
 * strategy used by `connection-identity.test.ts`, `records-list-view.test.ts`,
 * and `connector-row.test.ts`. The pure decision logic itself
 * (`derivePrimaryRowAction`) is exhaustively unit-tested in
 * `connection-evidence.test.ts`; here we pin only that the detail page routes
 * its primary action through that shared classifier and never renders a
 * clickable `SyncNowButton` outside the owner-runnable branch.
 *
 * Why this matters: the records row was made modality-aware (the "false Sync
 * now" honesty fix), but the connection *detail* page rendered `SyncNowButton`
 * unconditionally - gated only by `running`. For a push-mode local-collector
 * connection, that detail-page button reaches a dead remote-run path, so the
 * owner only learns the action is invalid after clicking. This suite fails if
 * the detail page regresses to an unconditional Sync now.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_FILE = `${HERE}source-page.tsx`;

const IMPORTS_SHARED_CLASSIFIER =
  /derivePrimaryRowAction[\s\S]*type PrimaryRowAction[\s\S]*from "\.\.\/\.\.\/lib\/connection-evidence\.ts"/;
const DERIVES_PRIMARY_ACTION = /const primaryAction = derivePrimaryRowAction\(\{/;
const PRIMARY_ACTION_KEYS_RAW_HEALTH = /derivePrimaryRowAction\(\{[\s\S]{0,220}health:/;
const ACTIVE_RUN_ID_FROM_SCHEDULE = /activeRunId:\s*schedule\?\.active_run_id \?\? /;
const ACTIVE_SUMMARY_STATUS_HELPER_IMPORT =
  /isActiveConnectorRunSummaryStatus[\s\S]*from "\.\.\/\.\.\/lib\/connector-run-summary-status\.ts"/;
const ACTIVE_SUMMARY_STATUS_HELPER_CALL =
  /isRunning:[\s\S]*?lastRun != null &&[\s\S]*?isActiveConnectorRunSummaryStatus\(lastRun\.status\)/;
const ACTIVE_RUN_ID_FROM_SUMMARY = /const runningRunId = running \? overview\.lastRun\?\.run_id \?\? null : null/;
const ALL_SYNCS_LINK = />All syncs of \{name\}</;
const ACTIONABILITY_PROJECTION = /const actionability = projectSourceActionability\(summary\)/;
const RENDERED_VERDICT_ACTION_FROM_PROJECTION = /connectionPrimaryAction: actionability\.primaryAction/;
const RENDERED_VERDICT_HEADER_ACTION = /function RenderedVerdictHeaderAction/;
const RENDERED_VERDICT_ACTION_TESTID = /data-testid="detail-action-rendered-verdict"/;
const RENDERED_OWNER_ACTION_GUARD =
  /const renderedOwnerAction =\s*renderedAction && renderedAction\.audience === "owner" && renderedAction\.satisfied_when\.kind !== "none"\s*\? renderedAction\s*: null;/;
const NON_OWNER_HEADER_ACTIONS_RETURN_NULL =
  /if \(action\.audience !== "owner" \|\| action\.satisfied_when\.kind === "none"\) \{\s*return null;\s*\}/;
const EXACT_SYNC_TARGET_GUARD = /action\.target\?\.kind !== "sync"/;
const EXACT_SYNC_RUN_HREF = /href=\{`\/sync-history\/\$\{encodeURIComponent\(action\.target\.run_id\)\}\$\{label === FINISH_THE_STEP \? "\/stream" : ""\}`\}/;
const EXACT_SYNC_LINK_LABEL = /\{label \?\? action\.cta\}/;
const EXACT_SYNC_LINK_NO_TITLE = /title="Open the exact sync that needs owner input\."/;
const EXACT_SYNC_LINK_NO_GENERIC_FALLBACK = /href=\{syncDetailHref \?\? "\/sync-history"\}/;
// A device-local add_info recovery is NOT navigable — it must render as
// non-clickable guidance pointing to the Diagnostics commands, never a <Link>
// to /runs (which sent the owner in a hero→panel→runs→panel circle).
const DEVICE_LOCAL_GUARD = /action\.remediation\?\.target\.kind === "local_device"/;
const RENDERED_OWNER_ACTION_PRECEDES_SYNC = /if \(statusAction\?\.kind === "server_cta" && renderedOwnerAction\)[\s\S]*if \(statusAction\?\.kind === "sync_now"\)/;
const SYNC_BRANCH_GUARD = /if \(statusAction\?\.kind === "sync_now"\)/;
const COOLDOWN_BRANCH_GUARD = /primaryAction\.kind === "cooldown_wait"/;
const COOLDOWN_FORCE_BUTTON = /<SyncNowButton[\s\S]{0,260}force[\s\S]{0,260}idleLabel="Force run anyway"/;
const FORCE_BUTTON_WARNING = /Bypasses the provider-pressure cooldown/;
const MANUAL_UPLOAD_IMPORT_LINK = /Add another export/;
const MANUAL_UPLOAD_REPROCESS_BUTTON = /idleLabel="Read the files again"/;
const MANUAL_UPLOAD_RUNNING_LABEL = /runningLabel="Reading the files"/;
const STATIC_SECRET_CAPTURE_RESOLVED_ONCE =
  /const staticSecretCapture = staticSecretCredentialCaptureFromManifest\(manifest\)/;
const SESSION_BOUND_REPAIR_PRECEDES_STATIC_SECRET =
  /if \(sessionBound\) \{[\s\S]{0,120}return browserSessionRepairHref;[\s\S]{0,120}if \(storedCredentialUpdateHref !== null\) \{/;
const STATIC_SECRET_UPDATE_CAPABILITY_PASSED =
  /hasStaticSecretCredentialUpdate=\{\s*credentialUpdateHref !== null && primaryActionSurface !== "stored_credential" && primaryActionSurface !== "browser_session"\s*\}/;
const STATIC_SECRET_UPDATE_LINK_VISIBLE = /storedCredentialUpdateHref && !revoked && hasStaticSecretCredentialUpdate/;
const NON_SYNC_NOTICE = /statusAction\?\.kind === "view_device"/;
const SYNC_BUTTON_FILE = `${HERE}sync-now-button.tsx`;
const SYNC_BUTTON_NO_OPTIMISTIC_RUNNING = /optimisticRunning/;
const SYNC_BUTTON_PENDING_LABEL = /else if \(isPending\) \{\s*buttonLabel = "Starting…";\s*\}/;
const SYNC_BUTTON_SUCCESS_TOAST =
  /markSyncStartToast\([\s\S]*?syncToastScopeId,[\s\S]*?\{\s*message: nextToast\.message,[\s\S]*?runId: nextToast\.runId,[\s\S]*?tone: nextToast\.tone\s*\},[\s\S]*?TOAST_TTL_MS[\s\S]*?\)/;
const SYNC_BUTTON_RUN_LINK =
  /<Link className="underline underline-offset-2" href=\{toastRunHref\}>[\s\S]{0,120}View sync →/;
const SYNC_BUTTON_LONGER_TOAST_TTL = /const TOAST_TTL_MS = 15_000/;
const SYNC_BUTTON_DERIVES_RUN_HREF = /const toastRunHref = syncRunHref\(toast\?\.runId\)/;
const SYNC_BUTTON_NO_REMARK_EFFECT = /markSyncStartToast\(syncToastScopeId, toast, TOAST_TTL_MS\)/;
const SYNC_BUTTON_NO_HYDRATION_STATE = /hasHydrated/;
test("detail page imports the shared primary-action classifier", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, IMPORTS_SHARED_CLASSIFIER);
});

test("detail page derives its primary action from the shared classifier (no scattered string checks)", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, DERIVES_PRIMARY_ACTION);
  assert.doesNotMatch(src, PRIMARY_ACTION_KEYS_RAW_HEALTH);
});

test("detail page links the latest-sync section to the active sync and full sync history", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, ACTIVE_RUN_ID_FROM_SCHEDULE);
  assert.match(src, ACTIVE_SUMMARY_STATUS_HELPER_IMPORT);
  assert.match(src, ACTIVE_SUMMARY_STATUS_HELPER_CALL);
  assert.match(src, ACTIVE_RUN_ID_FROM_SUMMARY);
  assert.match(src, /href=\{`\/sync-history\//);
  assert.match(src, /href=\{`\/sync-history\//);
  assert.match(src, ALL_SYNCS_LINK);
  // DIRECTION.md: Latest syncs links to the active sync and to /syncs.
});

test("the status-table action owns the header before the outlined sync fallback", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, ACTIONABILITY_PROJECTION);
  assert.match(src, RENDERED_VERDICT_ACTION_FROM_PROJECTION);
  assert.match(src, RENDERED_VERDICT_HEADER_ACTION);
  assert.match(src, RENDERED_VERDICT_ACTION_TESTID);
  assert.match(src, RENDERED_OWNER_ACTION_GUARD);
  assert.match(src, NON_OWNER_HEADER_ACTIONS_RETURN_NULL);
  assert.match(src, RENDERED_OWNER_ACTION_PRECEDES_SYNC);
  // DIRECTION.md: the status table supplies the single action at the top of the page.
  assert.match(src, EXACT_SYNC_TARGET_GUARD);
  assert.match(src, EXACT_SYNC_RUN_HREF);
  assert.match(src, EXACT_SYNC_LINK_LABEL);
  assert.doesNotMatch(src, EXACT_SYNC_LINK_NO_TITLE);
  assert.doesNotMatch(src, EXACT_SYNC_LINK_NO_GENERIC_FALLBACK);
});

test("credential repair follows the connection binding before connector capabilities", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, STATIC_SECRET_CAPTURE_RESOLVED_ONCE);
  assert.match(src, SESSION_BOUND_REPAIR_PRECEDES_STATIC_SECRET);
  assert.match(src, STATIC_SECRET_UPDATE_CAPABILITY_PASSED);
  assert.match(src, STATIC_SECRET_UPDATE_LINK_VISIBLE);
});

test("SyncNowButton renders only in status or named secondary-action branches", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, SYNC_BRANCH_GUARD);
  // DIRECTION.md §One data source: one status action is at the top; other sync controls stay named below.
  const renders = src.match(/<SyncNowButton/g) ?? [];
  assert.equal(
    renders.length,
    6,
    "expected repair, status sync, first-sync fallback, manual reprocess, outlined fallback, and cooldown force render sites"
  );
  assert.match(src, MANUAL_UPLOAD_IMPORT_LINK);
  assert.match(src, MANUAL_UPLOAD_REPROCESS_BUTTON);
  assert.match(src, MANUAL_UPLOAD_RUNNING_LABEL);
  // DIRECTION.md §One data source: the cooldown notice stays with sync options.
  assert.match(src, COOLDOWN_BRANCH_GUARD);
  // DIRECTION.md §One data source: keep the existing cooldown override label.
  assert.match(src, COOLDOWN_FORCE_BUTTON);
  assert.match(src, FORCE_BUTTON_WARNING);
});

test("a device source uses its existing device action and never gets a sync button", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, NON_SYNC_NOTICE);
  assert.match(src, /href=\{`\/device-exporters#/);
});

test("a device-local add_info recovery renders non-clickable guidance, not a /runs link", async () => {
  // The loop bug: clicking a device-local recovery action on the detail header
  // navigated to /runs, which showed the same button, which linked back — a
  // circle, because the dashboard cannot run a device command. The add_info
  // branch must guard on the local_device remediation target and render the
  // non-clickable guidance span instead.
  const src = await readFile(PAGE_FILE, "utf8");
  assert.match(src, DEVICE_LOCAL_GUARD);
  assert.match(src, /return <p className="pdpp-body text-muted-foreground">Check DataConnect on the computer/);
});

test("empty records omit invented counts", async () => {
 const src = await readFile(PAGE_FILE, "utf8");
 assert.match(src, /sourceKindLine\(source,\s*stream.name\)/);
});

test("detail Sync now acknowledges accepted starts without stale optimistic running state", async () => {
  const src = await readFile(SYNC_BUTTON_FILE, "utf8");
  assert.doesNotMatch(src, SYNC_BUTTON_NO_OPTIMISTIC_RUNNING);
  assert.doesNotMatch(src, SYNC_BUTTON_NO_REMARK_EFFECT);
  assert.doesNotMatch(src, SYNC_BUTTON_NO_HYDRATION_STATE);
  assert.match(src, SYNC_BUTTON_DERIVES_RUN_HREF);
  assert.match(src, SYNC_BUTTON_PENDING_LABEL);
  assert.match(src, SYNC_BUTTON_SUCCESS_TOAST);
  assert.match(src, SYNC_BUTTON_RUN_LINK);
  assert.match(src, SYNC_BUTTON_LONGER_TOAST_TTL);
});

test("the source page keeps one primary server action, and its sync button cannot be pressed twice", async () => {
  const src = await readFile(PAGE_FILE, "utf8");
  const primary = src.slice(
    src.indexOf("function renderConnectorHeaderAction"),
    src.indexOf("function reauthActionPresentation")
  );
  const rendered = src.slice(
    src.indexOf("function RenderedVerdictHeaderAction"),
    src.indexOf("function AcquisitionCoverageSection")
  );
  // DIRECTION.md: the server action is the one top action; optional sync stays in the main column.
  assert.match(primary, RENDERED_OWNER_ACTION_PRECEDES_SYNC);
  assert.match(rendered, NON_OWNER_HEADER_ACTIONS_RETURN_NULL);
  const button = await readFile(SYNC_BUTTON_FILE, "utf8");
  assert.match(button, /const busy = running \|\| isPending/);
  assert.match(button, /disabled=\{busy\}/);
});

test("a renamed source page identifies its connector: the title is the source's own name", async () => {
  const src = await readFile(new URL("./source-page.tsx", import.meta.url), "utf8");
  assert.match(src, /sourceHeaderLines\(\{ displayName, serviceName,/);
  assert.match(src, /title=\{header\.title\}/);
});
