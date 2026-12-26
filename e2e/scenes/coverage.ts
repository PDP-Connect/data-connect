// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed tables: one entry per member of each console state type. A new member
 * with no entry does not compile (`satisfies Record<…>`). An entry is the
 * scenes that show the member, or `{ none: why }` when no scene reaches it;
 * `scenes states` reports those as gaps (exit 1). Type-checked and tested by
 * apps/console/src/app/(console)/scene-coverage.test.ts.
 */

import type { FirstSyncOutcome } from "../../apps/console/src/app/(console)/connect/status/[connectionId]/first-sync-outcome.ts"
import type { SourceStatusRow } from "../../apps/console/src/app/(console)/lib/source-status-words.ts"
import type { ConnectorReadinessReason } from "../../apps/console/src/app/(console)/lib/connector-readiness-contract.ts"
import type { ConnectorInstallActivationState } from "../../apps/console/src/app/(console)/lib/connector-install-presentation.ts"
import type { PrimaryRowAction } from "../../apps/console/src/app/(console)/lib/connection-evidence.ts"
import type { ScheduleState } from "../../apps/console/src/app/(console)/lib/schedule-words.ts"
import type { SourceWorkGroupId } from "../../apps/console/src/app/(console)/lib/source-actionability.ts"
import type { RecoveryStep } from "../../apps/console/src/app/(console)/lib/source-recovery-state.ts"
import type { SourceSetupAvailability } from "../../apps/console/src/app/(console)/lib/source-setup-presentation.ts"
import type { ReadinessStatus } from "../../apps/console/src/app/(console)/components/deployment-readiness-rows.ts"
import type { OwnerPasswordSource } from "../../apps/console/src/app/(console)/settings/owner-password-data.ts"
import type { CopyOutcome } from "../../apps/console/src/app/(console)/settings/copy-text.ts"
import type { TraceEndorseVariant } from "../../apps/console/src/app/(console)/activity/trace-endorse-status.ts"
import type { RecentSyncOutcome } from "../../apps/console/src/app/(console)/syncs/syncs-model.ts"
import type { TerminalRunStatus } from "../../apps/console/src/app/(console)/syncs/[runId]/run-terminal-status.ts"
import type { SourceRowMenuItem } from "../../apps/console/src/app/(console)/sources/sources-view-model.ts"
import type { ConfigAvailability } from "../../apps/console/src/app/(console)/sources/[connector]/connection-config-view-model.ts"
import type { SceneId } from "./scenes/index.ts"
import type { WorldId } from "./world/worlds.ts"

type Entry = readonly (SceneId | WorldId)[] | { readonly none: string }

/** Not shown by any scene yet although a world could show it: the reason says how. Counted as a gap. */
const notYet = (how: string) => ({ none: `Not yet: ${how}` })

export const coverage = {
  Explore: {
    "written and zoned record dates in list and detail": ["explore-calendar-days"],
  } satisfies Record<string, Entry>,
  FirstSyncOutcome: {
    empty: ["first-sync-empty", "first-sync-empty-file"],
    failed: ["first-sync-failed", "first-sync-failed-after-records", "first-sync-stopped"],
    "needs-you": ["first-sync-needs-you"],
    partial: ["first-sync-partial-after-security-check"],
    paused: ["first-sync-paused"],
    revoked: ["first-sync-revoked"],
    running: ["first-sync-queued", "first-sync-running", "first-sync-ask-now", "first-sync-no-app-yet"],
    unavailable: ["first-sync-result-read-failed"],
    unverified: ["first-sync-unverified"],
    worked: ["first-sync-worked", "first-sync-worked-file"],
  } satisfies Record<FirstSyncOutcome["kind"], Entry>,
  // Pages an owner meets most. These states have no console type to key on, so the keys are listed here.
  Home: {
    "nothing connected": ["home-nothing-connected"],
    "one source healthy": ["home-one-healthy"],
    "one source and no app yet": ["home-one-source-no-apps"],
    "one needs attention": ["home-one-needs-attention", "home-source-failed"],
    "notifications offer while a source waits": ["home-notifications-offer"],
    "many sources": ["home-many-sources"],
    "source check failed with a pending request": ["home-source-check-failed"],
    "sources grouped by required action": ["sources-reinstall-group"],
    "today with records and amounts": ["home-today-three-sources"],
    "needs attention with no app yet": ["home-setup-needs-attention"],
    "setup skipped": ["home-setup-skipped"],
  } satisfies Record<string, Entry>,
  AssistantHandoff: {
    "address unavailable to assistant": ["assistant-address-unreachable"],
    "assistant on this computer": ["assistant-claude-desktop", "assistant-claude-desktop-elsewhere", "assistant-claude-desktop-not-a-mac"],
    "server address could not be checked": ["assistant-address-unchecked"],
    "waiting at forwarded public address": ["assistant-waiting", "assistant-forwarded-address"],
    "request pending": ["assistant-request-pending"],
    "request allowed": ["assistant-outcome-approved"],
    "request refused": ["assistant-outcome-refused"],
    "request expired": ["assistant-outcome-expired"],
    "earlier grant": ["assistant-existing-grant"],
    "connected with questions": ["assistant-connected-questions"],
    "first read": ["assistant-first-read"],
    "app detail with latest records": ["app-latest-records"],
  } satisfies Record<string, Entry>,
  Approval: {
    "picker with no sources": ["approval-picker-no-sources"],
    "picker with one source": ["approval-picker-one-unchecked"],
    "picker with 34 sources": ["approval-picker-large", "approval-order-picker-large"],
    "request for one source": ["routes-app-request"],
    "request for two sources": ["approval-two-sources", "approval-two-accounts"],
  } satisfies Record<string, Entry>,
  ImportantViews: {
    "one data source, nothing selected": ["approval-picker-one-unchecked"],
    "large-account picker": ["approval-picker-large"],
    "specific request, unverified": ["approval-review-unverified"],
    "specific request, verified": { none: "Specific-request review always displays unverified until the console can establish the app's identity" },
    "server-drawn single request": ["approval-server-single-request"],
    "server-drawn two-source request": ["approval-two-sources"],
    "opened an expired review": ["approval-review-expired"],
    "Explore reads failed": ["explore-reads-failed"],
    "page could not load": ["page-could-not-load"],
    "still loading after the deadline": ["explore-still-loading"],
    "server unavailable": ["home-server-unavailable"],
    "remove source, keep or delete records": ["source-remove-confirm"],
    "retained older kinds on source technical details": ["desktop-collector-after-sync"],
    "Activity with two long account names": ["activity-long-account-names"],
  } satisfies Record<string, Entry>,
  AddDataSource: {
    catalog: ["add-catalog", "add-picker-first-signin"],
    "connected account": ["add-picker-existing"],
    "development link refused": ["add-picker-development-direct"],
    "developer mode and missing sign-in settings": ["add-picker-developer-mode"],
    "empty catalog": ["add-picker-empty"],
    "service list failed": ["add-picker-catalog-down"],
    "kept service list": ["add-picker-kept-catalog"],
    "download failed": ["add-picker-download-failed", "add-picker-first-signin-failed"],
    "installing support": ["add-picker-installing", "add-picker-file-source", "add-picker-first-signin"],
    "file source before installation": ["add-picker-file-source"],
    "key storage missing": ["add-picker-key-storage"],
    "file rejected at the form": ["add-file-rejected"],
    "sign-in details and single pasted key": ["add-credential-copy"],
    "setup form, key kind": ["add-key-form", "add-picker-first-key"],
    "setup form, sign-in kind": ["add-signin-form", "add-picker-first-signin"],
    "sign-in form submitted, browser opens": ["add-signin-form-submitted"],
    "key form submitted and accepted": ["add-key-submitted-accepted"],
    "wrong key rejected at the form": ["add-key-submitted-rejected"],
    "cannot be added here": ["add-source-blocked"],
    "setup in progress": ["add-setup-in-progress"],
    "collector setup command on a private network": ["desktop-collector-network-setup"],
  } satisfies Record<string, Entry>,
  Settings: {
    "remote access off": { none: "The scene server does not start DataConnect's background service, so Remote access shows \"DataConnect isn’t running on this computer\" (settings-default)" },
    "remote access on": { none: "Needs the background service (the remote-access embedding); a scene server has none, and a direct write would not be an honest state" },
    "earlier setup found": { none: "Needs the same background service" },
    "self-hosted same-computer address": ["settings-default"],
    "service not running": ["settings-default"],
    "other sections": ["settings-sections", "people-sign-in-settings", "people-roster"],
  } satisfies Record<string, Entry>,
  Apps: {
    "named app waiting": ["app-request-on-apps"],
    "expired request reopened": ["app-request-expired-review"],
    "request just refused": ["app-request-refused-on-apps"],
    "none can read": ["apps-none"],
    "one app with a grant": ["apps-one-app", "app-access-detail"],
    "revoked grant": ["apps-access-revoked"],
    "question after Remove access": ["app-remove-confirm"],
    "44 apps, most not read lately": ["large-account"],
    "an app that can read many data sources": ["large-account"],
    "approval distinguishes accounts with the same name": ["approval-same-account-labels"],
    "connect an app page": ["apps-connect-an-app"],
  } satisfies Record<string, Entry>,
  SignInHelper: {
    "waiting for a password": ["helper-waiting-for-password"],
    "waiting for a security code (as a browser step)": ["helper-waiting-for-security-code"],
    "security code field in the helper": { none: "A code asked for in the sign-in browser needs a browser-surface lease from the server's surface manager (PDPP_NEKO_MANAGED_CONNECTORS, PDPP_NEKO_SURFACE_CAP, PDPP_NEKO_SURFACE_MODE=static, PDPP_NEKO_CDP_HTTP_URL and PDPP_NEKO_BASE_URL). Without it the run records the code request as a plain value, and the helper page shows \"Copying your data\". The fake browser answers the websocket only, not the HTTP address the surface manager checks; not built" },
    "browser lost": ["helper-browser-lost"],
  } satisfies Record<string, Entry>,
  SourceStatusRow: {
    1: { none: "Archived: needs a historical-archive source; no owner or runtime path makes one on a fresh server" },
    2: { none: "Never connected: a failed first sync lands in row 13 instead (see FOUND.md); setup_failed visibility not reached" },
    3: ["row-3-disconnected"],
    4: ["row-4-not-installed", "sources-reinstall-group"],
    5: { none: "First sync without yield counts: the runtime always records counts for a scene run" },
    6: ["row-6-first-sync-zero"],
    7: { none: "Verified empty: needs trusted-empty collection facts; this server version sends no run_coverage_version in START, so a DONE coverage claim is ignored (retried in reach round 4: still not reachable)" },
    8: ["row-8-waiting-for-code"],
    9: ["row-9-setup-in-progress"],
    10: ["row-10-paused"],
    11: ["row-11-syncing"],
    12: ["row-12-scheduled-503"],
    13: ["row-13-count-mismatch"],
    14: { none: "Missing optional data: needs a measured (non-grey) verdict; scene runs stay unmeasured (row 21)" },
    15: { none: "Some records stuck: needs pending detail gaps (DETAIL_COVERAGE lanes); not built yet" },
    16: ["row-16-some-did-not-come", "row-16-first-sync-503", "row-16-key-rejected", "source-sign-in-expired"],
    17: ["row-17-idle-ten-days"],
    18: { none: "Imported: needs a manual upload source; the upload path is not in the scene format yet" },
    19: { none: "Up to date: needs a measured Healthy verdict; scene runs stay unmeasured (row 21)" },
    20: { none: "Synced (measured): needs a measured Healthy verdict; scene runs stay unmeasured (row 21)" },
    21: ["row-21-not-compared", "desktop-collector-after-sync"],
    22: ["desktop-collector-before-sync"],
    23: { none: "DataConnect can’t tell how this data source is doing (no owner state): the server always sends owner_state" },
    24: { none: "DataConnect can’t tell how this data source is doing (final fallback): no server answer reaches it" },
    25: { none: "Not reading new history: needs a collector that checks in for a day without reading; no dial moves the clock" },
  } satisfies Record<SourceStatusRow, Entry>,
  // Types console pages switch on to choose what to show (found from lib/*-words.ts, *-outcome.ts and
  // view models; see ~/.tmp/dc-design/world/B/REPORT.md). Entries are assigned from each scene's steps
  // and page text; only SourceStatusRow has an oracle (observe.ts).
  ConnectorInstallActivationState: {
    // Oura in packages-mixed: installed at the published version, so its row offers no Update.
    active: ["packages-mixed"],
    update_available: ["packages-mixed", "packages-batch", "packages-batch-partial", "one-of-each-kind", "updates-ready-same-name"],
    not_installed: notYet("unverified: add-catalog lists uninstalled connectors, but no page text names the state"),
    not_listed: notYet("Large account withdraws a release and shows its retained records on Data sources. The packages view has not been captured in that world."),
  } satisfies Record<ConnectorInstallActivationState, Entry>,
  ConnectorReadinessReason: {
    runnable: ["add-signin-form"],
    not_browser_bound: ["sign-in-apps-google"],
    not_installed: ["add-picker-first-signin"],
    not_published: ["large-account"],
    catalog_unavailable: notYet("add-signin-form with --dial catalogue=down (a fault variant from faults.json)"),
    catalog_loading: notYet("hold a cold catalog load longer than the readiness read deadline"),
    artifact_invalid: { none: "Needs an installed package whose bytes fail verification; world installs are written by the world and verify (a release that fails verification is not reachable, DEPENDENCIES.md)" },
    inspection_unavailable: { none: "Needs the install store to fail when read; no dial breaks the server's own disk" },
    not_implemented: { none: "No shipped manifest is a placeholder" },
    not_supported: notYet("a browser connector that needs more than this server supplies (anthropic, character_ai) on its add page"),
    host_requirement_unmet: notYet("a browser connector on a server without a browser, on its add page"),
  } satisfies Record<ConnectorReadinessReason, Entry>,
  SourceSetupAvailability: {
    available_now: ["add-key-form"],
    requires_server_setup: ["sign-in-apps-google"],
    experimental_opt_in: notYet("a development-tier connector's add page with developer mode on (a browser setting)"),
    not_available_here: ["add-source-blocked"],
  } satisfies Record<SourceSetupAvailability, Entry>,
  ScheduleState: {
    scheduled: ["records-browse", "routes-tools"],
    manual: ["source-sign-in-expired"],
    unknown: notYet("a source whose schedule read fails; no dial breaks the schedule read"),
  } satisfies Record<ScheduleState["kind"], Entry>,
  TerminalRunStatus: {
    succeeded: ["sync-detail-succeeded"],
    failed: ["sync-detail-failed"],
    succeeded_with_gaps: notYet("the sync page of row-16-some-did-not-come's last run"),
    cancelled: ["sync-detail-stopped"],
    deferred: { none: "A deferred run handle needs the scheduler to defer under load; no scene or dial makes it" },
  } satisfies Record<NonNullable<TerminalRunStatus>, Entry>,
  SyncDetail: {
    "some records saved, a kind missing": ["sync-detail-with-gaps"],
  } satisfies Record<string, Entry>,
  RecentSyncOutcome: {
    ok: ["history-today"],
    failed: ["history-today"],
    partial: ["history-mixed-week"],
    running: ["row-11-syncing"],
    unknown: { none: "A run with no status the console knows; the server sends only known statuses" },
  } satisfies Record<RecentSyncOutcome, Entry>,
  TraceEndorseVariant: {
    active: ["routes-one-source-detail"],
    continuous: notYet("an app trace still in progress on /activity/<trace>"),
    denied: notYet("an app request the owner refused (the request step, then Don't allow)"),
    expiring: { none: "No status maps to expiring in traceEndorseStatus today" },
    revoked: { none: "No status maps to revoked in traceEndorseStatus today" },
    unknown: notYet("an app trace with a status outside succeeded/started/failed"),
  } satisfies Record<TraceEndorseVariant, Entry>,
  // The work group orders lists and history; a page with one source does not show it, so these
  // need an oracle like observe.ts (the console's own grouping run on the server's answer).
  SourceWorkGroupId: {
    working: notYet("unverified: sources-mixed-six likely; needs a grouping oracle"),
    needsOwner: notYet("unverified: row-8-waiting-for-code likely; needs a grouping oracle"),
    systemIssue: notYet("unverified: row-12-scheduled-503 likely; needs a grouping oracle"),
    review: notYet("unverified: row-13-count-mismatch likely; needs a grouping oracle"),
    notMeasured: notYet("unverified: row-21-not-compared likely; needs a grouping oracle"),
    unavailable: notYet("unverified: row-4-not-installed likely; needs a grouping oracle"),
  } satisfies Record<SourceWorkGroupId, Entry>,
  RecoveryStep: {
    none: notYet("unverified: sources-one likely; no page text names the step"),
    owner_required: notYet("unverified: row-8-waiting-for-code likely"),
    active: notYet("unverified: row-11-syncing likely"),
    eligible: notYet("a failed run with a retry due (row-12-scheduled-503 may show it; not verified)"),
    queued: notYet("a recovery run waiting for a slot"),
    cooling: notYet("a source in a provider cooldown after rate limiting"),
    stalled: notYet("recovery work older than the stall window (a clock step after a failed run)"),
    system_issue: notYet("recovery blocked by a server fault"),
  } satisfies Record<RecoveryStep, Entry>,
  PrimaryRowAction: {
    // "Try again" on the row: the sync action under its retry label.
    sync: ["row-13-count-mismatch"],
    cooldown_wait: notYet("a source cooling down after rate limiting"),
    reinstall_needed: notYet("a source whose installed connector files no longer verify"),
    device_wait: { none: "Needs a collector on another device (no stand-in, DEPENDENCIES.md row 15)" },
  } satisfies Record<PrimaryRowAction["kind"], Entry>,
  SourceRowMenuItem: {
    // The row's "…" menu is closed in every photograph; a hands walk (act press) opens it.
    sync: notYet("open the row menu on sources-one (scenes act)"),
    open: notYet("open the row menu on sources-one (scenes act)"),
    remove: notYet("open the row menu on sources-one (scenes act)"),
    delete: notYet("open the row menu on a source that never finished its first sync (scenes act)"),
    reactivate: notYet("open the row menu on row-3-disconnected (scenes act)"),
    add_export: notYet("a file-import source on Data sources (a strava source; its upload step is not in the format)"),
    reprocess: notYet("a file-import source with exports"),
  } satisfies Record<SourceRowMenuItem["kind"], Entry>,
  ConfigAvailability: {
    not_declared: notYet("unverified: an undeclared connector's source page shows no configuration section, so no text proves it"),
    editable: notYet("the source page of a connector that declares options_schema (3 shipped manifests do)"),
    empty: { none: "No shipped manifest declares an empty options_schema" },
    unreadable: { none: "Needs the server to send an unreadable options schema; no dial does" },
  } satisfies Record<ConfigAvailability["kind"], Entry>,
  ServerCheckStatus: {
    ok: ["settings-sections"],
    warn: notYet("a search index built with a different model from the one now in use"),
    error: notYet("a server with no owner password (password source absent): no dial removes it yet"),
    info: ["deployment-search-stale"],
    unknown: notYet("the address check before it answers (a --loading shot of settings-sections may show it; not verified)"),
  } satisfies Record<ReadinessStatus, Entry>,
  OwnerPasswordSource: {
    env: ["settings-sections"],
    desktop: ["settings-password-desktop", "desktop-password-unset", "desktop-password-chosen"],
    app: notYet("a server whose owner chose a password in the console (no environment password); no dial yet"),
    provider: notYet("a person who joined through the household's sign-in service and has no password; the photograph world has no provider"),
  } satisfies Record<OwnerPasswordSource, Entry>,
  // Found by the review of build B (settings/diagnostics.tsx renders CopyOutcome).
  CopyOutcome: {
    copied: notYet("press a copy button in a hands walk (the photograph never presses)"),
    unavailable: notYet("a browser without a clipboard; no world sets one"),
    failed: notYet("a browser that refuses the clipboard write; no world sets one"),
  } satisfies Record<CopyOutcome, Entry>,
} as const

/**
 * Console routes no scene photographs, and why. Every other `page.tsx` must be on some scene's
 * page list (gates.ts computes it); a new page with neither fails
 * apps/console/src/app/(console)/scene-coverage.test.ts.
 */
export const routesWithoutScene: Readonly<Record<string, { readonly none: string }>> = {
  "/connect/provider-auth/[connectorId]": {
    none: "No world reaches it: the setup plan ignores saved shared sign-in details (F4 in ~/.tmp/dc-design/world/B/FOUND.md), so every provider sign-in connector stays deployment-blocked and the page answers not found",
  },
  "/webhooks/[subscriptionId]": notYet("an app creates a client event subscription with its token; the scene format has no step for it"),
  "/apps/grant-packages/[packageId]": notYet("a hosted-MCP approval of several sources makes a package; the scene format has no step for it"),
  "/stream-playground": { none: "Developer tool, served only with PDPP_ENABLE_STREAM_PLAYGROUND, which no world sets" },
  "/sign-in-help": notYet("a person turns on admin help with her password and an admin makes her a link; no world has a second person with her own password, and the scene format has no step for either"),
}
