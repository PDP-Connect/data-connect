// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scenes that reach the pages no other scene shows: technical detail pages, day views, the
 * setup pages of each kind of connector, the consent page and a pending approval. They exist
 * so every console route is photographed (coverage.ts, Routes). Data is invented.
 */

import { defineScene, done, record } from "../scene-types.ts"
import { failedDone, steam, steamRun } from "./kit.ts"

const twoSteamAccounts = [
  steam("a", steamRun(2), "Personal", "76561190000000001"),
  steam("b", steamRun(2), "Work", "76561190000000002"),
] as const

const cabinetFile = { name: "example.cabinet", mimeType: "application/octet-stream", text: "Scene documents in a small archive" } as const
const cabinetDetails = { passphrase: "scene passphrase", code: "scene recovery code" } as const
const cabinetDraft = { as: "import", draft: "cabinet" } as const
const cabinetPath = "/connect/static-secret/cabinet?connection_id={conn:import}&draft_retry=1"
const cabinetSourcePath = "/connect/static-secret/cabinet?connection_id={conn:import}"
const cabinetPartial = { fileUpload: { on: "import", ...cabinetFile, prefixBytes: 12 } } as const
const cabinetSaved = { fileUpload: { on: "import", ...cabinetFile, fields: cabinetDetails } } as const
const openedCabinet = { run: "import", via: "owner", script: { messages: [record("documents", "a", { id: "a" }), done(1)] } } as const

export const routeScenes = [
  defineScene({
    id: "source-file-upload-setup",
    title: "Choose the file for an import",
    pages: [
      { name: "keys", path: cabinetPath, expect: "Archive passphrase", also: ["Step 1", "Next"] },
      { name: "instructions", path: cabinetPath + "&import_step=instructions-0", expect: "Export an archive from Cabinet", also: ["Step 2", "Back"] },
      { name: "before-file", path: cabinetPath + "&import_step=file", expect: "Choose the file first.", also: ["Choose a file"] },
      { expect: "example.cabinet", also: ["Cabinet archive file", "Choose another file", "Import"], absent: ["Choose the folder", "No file chosen"],
        name: "file-upload-setup", path: cabinetPath + "&import_step=file",
        file: { name: "example.cabinet", mimeType: "application/octet-stream", text: "A small scene archive" } },
    ],
    steps: [{ as: "import", draft: "cabinet" }],
  }),
  defineScene({
    id: "source-file-upload-transfer",
    title: "Resume a file transfer with its saved progress",
    pages: [
      { name: "interrupted", path: cabinetPath, expect: "The upload of example.cabinet stopped", file: cabinetFile },
      { name: "uploading", path: cabinetPath, expect: "Uploading", also: ["Stop for now"], file: cabinetFile, press: "Go on",
        holdFileChunk: { "upload-detail-passphrase": cabinetDetails.passphrase, "upload-detail-code": cabinetDetails.code } },
    ],
    steps: [cabinetDraft, cabinetPartial],
  }),
  defineScene({
    id: "source-file-upload-reading",
    title: "Wait for a sync to read a saved file",
    pages: [{ name: "reading", path: cabinetPath, expect: "Adding your data", absent: ["No file chosen", "Choose the folder"] }],
    steps: [cabinetDraft, cabinetSaved, { run: "import", via: "setup", script: { messages: [{ type: "_hold" }] } }],
  }),
  defineScene({
    id: "source-file-upload-correct-details",
    title: "Correct the details for a file without uploading again",
    pages: [{ name: "wrong-details", path: cabinetPath, expect: "Try again", also: ["example.cabinet"], absent: ["No file chosen", "Choose the folder"] }],
    steps: [cabinetDraft, cabinetSaved, { run: "import", via: "owner", script: { messages: [{ type: "SKIP_RESULT", reason: "file_details_invalid", stream: "documents", message: "The saved file details were refused." }, done(0)] } }],
  }),
  defineScene({
    id: "source-file-upload-result",
    title: "See what was copied and choose a newer file",
    pages: [
      { name: "copied", path: cabinetPath, expect: "Import finished. 1 record saved.", also: ["See your Cabinet data", "Add extra documents"] },
      { name: "folder-row", path: "/data-sources/{conn:import}", expect: "Add extra documents" },
      { name: "replacement", path: cabinetSourcePath, expect: "january.cabinet", actions: [
        { role: "button", name: "Import a newer file" },
        { fill: "Archive passphrase", text: cabinetDetails.passphrase },
        { fill: "Recovery code", text: cabinetDetails.code },
        { role: "button", name: "Next" },
        { role: "button", name: "Next" },
      ], file: { ...cabinetFile, name: "january.cabinet" } },
    ],
    steps: [cabinetDraft, cabinetSaved, openedCabinet],
  }),
  defineScene({
    id: "source-file-upload-paused",
    title: "Save a file while its source is paused",
    pages: [{ name: "paused", path: cabinetSourcePath, expect: "Your files are uploaded. Cabinet is paused", also: ["Open Cabinet", "Delete this upload"], absent: ["No file chosen", "Choose the folder"] }],
    steps: [cabinetDraft, cabinetSaved, openedCabinet, { owner: "pause", on: "import" }, cabinetSaved],
  }),
  defineScene({
    id: "source-file-upload-history",
    title: "See, restore, and remove earlier files",
    pages: [
      { name: "earlier", path: cabinetSourcePath, expect: "Imported: latest.cabinet", also: ["Earlier files", "example.cabinet", "update.cabinet", "The uploaded files take", "Add extra documents"] },
      { name: "restored", path: cabinetSourcePath, expect: "Imported: example.cabinet", also: ["Earlier files", "latest.cabinet", "The uploaded files take 68 B on your server."],
        changesWorld: true, actions: [{ role: "button", name: "Use these again · example.cabinet" }, { role: "button", name: "Remove · update.cabinet" }] },
    ],
    steps: [cabinetDraft, cabinetSaved, openedCabinet,
      { fileUpload: { on: "import", ...cabinetFile, name: "update.cabinet", fields: cabinetDetails } }, openedCabinet,
      { fileUpload: { on: "import", ...cabinetFile, name: "latest.cabinet", fields: cabinetDetails } }, openedCabinet],
  }),
  defineScene({
    id: "source-file-upload-retry",
    title: "Try a stopped sync again with the saved files",
    pages: [{ name: "retry", path: cabinetSourcePath, expect: "The import stopped before it finished. Your files are saved.", also: ["Try again"], absent: ["Choose the folder"] }],
    steps: [cabinetDraft, cabinetSaved, { run: "import", via: "owner", script: { messages: [failedDone("upstream_unavailable", "The source was temporarily unavailable.", 0, true)] } }],
  }),
  defineScene({
    id: "source-file-upload-current-refusal",
    title: "Correct the file in use while a newer upload is interrupted",
    pages: [
      { name: "source", path: "/data-sources/{conn:import}", expect: "In use: example.cabinet.", also: ["Unfinished upload: newer.cabinet."] },
      { name: "correct-current", path: cabinetSourcePath, expect: "Try again", also: ["These details don’t open example.cabinet"],
        actions: [{ role: "button", name: "Correct details for example.cabinet" }] },
    ],
    steps: [cabinetDraft, cabinetSaved, openedCabinet,
      { run: "import", via: "setup", script: { messages: [{ type: "SKIP_RESULT", reason: "file_details_invalid", stream: "documents", message: "The saved file details were refused." }, done(0)] } },
      { fileUpload: { on: "import", ...cabinetFile, name: "newer.cabinet", prefixBytes: 12 } }],
  }),
  defineScene({
    id: "routes-technical",
    pages: [
      { expect: "Scene Assistant", name: "audit-technical", path: "/activity/technical" },
      { expect: "Technical details for connecting an app", name: "connect-technical", path: "/connect-an-app/technical" },
      { expect: "Technical details", name: "deployment-technical", path: "/server-checks/technical" },
      { expect: "Scripts and tools with full access", name: "tokens-technical", path: "/server-checks/access-for-scripts-and-tools/technical" },
      { expect: "Technical details for apps", name: "grants-technical", path: "/apps/technical" },
      { expect: "Technical details for data sources", name: "sources-history-technical", path: "/data-sources/technical/history" },
    ],
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"] } }],
    title: "Routes: the technical pages of the server, tokens, apps and history",
  }),
  defineScene({
    id: "routes-one-source-detail",
    pages: [
      { expect: "Trace information", heading: "An app: access request", name: "audit-trace", path: "/activity/{trace:g}" },
      { expect: "Scene Assistant, today", name: "audit-day", path: "/activity/day?app={grant:g}&day={date}" },
      { expect: "Technical details for Scene Assistant", name: "grant-technical", path: "/apps/{grant:g}/technical" },
      { expect: "Technical details for Steam", name: "source-technical", path: "/data-sources/{conn:a}/technical" },
      { expect: "Technical details for Your owned games", name: "stream-health", path: "/data-sources/{conn:a}/owned_games/health" },
      { expect: "Technical details for this sync", name: "sync-technical", path: "/sync-history/{run:a}/technical" },
      { expect: "Finished · copied 3 records", name: "sync-day", path: "/sync-history/day?connection_id={conn:a}&day={date}" },
    ],
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"] } }],
    title: "Routes: one Steam source and one app in detail (trace, day views, technical pages, stream health)",
  }),
  defineScene({
    id: "routes-tools",
    pages: [
      { expect: "This page is for developers.", name: "grant-packages", path: "/apps/grant-packages" },
      { expect: "Scripts and tools with full access", name: "grant-bootstrap", path: "/apps/bootstrap" },
      { expect: "This page is for developers.", name: "grant-request", path: "/apps/request" },
      { expect: "Copy details for support", name: "sources-deployment", path: "/sources/deployment" },
      { expect: "Schedules", name: "sources-schedules", path: "/sources/schedules" },
      { expect: "Foundation showcase", name: "design-system", path: "/design-system" },
    ],
    steps: [steam("a", steamRun(2))],
    title: "Routes: app packages, the developer request tool, old addresses that move on, the design system",
  }),
  defineScene({
    id: "routes-setup-pages",
    pages: [
      { expect: "Connect Steam", name: "static-secret", path: "/connect/static-secret/steam" },
      { expect: "Steam records were copied", name: "static-secret-status", path: "/connect/static-secret/steam/status/{conn:a}" },
      { expect: "Connect Strava", name: "manual-upload", path: "/connect/manual-upload/strava" },
      { expect: "Connect Amazon", name: "browser-session", path: "/connect/browser-session/amazon" },
      { expect: "Amazon", name: "browser-session-launch", path: "/connect/browser-session/amazon/launch?connection_id={conn:b}" },
    ],
    steps: [
      { catalog: [{ available: "0.1.26", connector: "steam", installed: "0.1.26" }, { available: "1.0.34", connector: "strava", installed: "1.0.34" }, { available: "0.2.28", connector: "amazon", installed: "0.2.28" }] },
      steam("a", steamRun(2)),
      { as: "b", connect: "amazon", first: "auto", secret: { password: "scene-password", username: "sam@example.com" } },
    ],
    title: "Routes: the setup page of each kind of connector (key, file upload, browser sign-in)",
  }),
  defineScene({
    id: "routes-app-request",
    pages: [
      { expect: "Scene Assistant", name: "consent", path: "/consent?request_uri={request:r}" },
      { expect: "What it can read", name: "server-review", path: "/consent?request_uri={request:reviewed}", approvalOrder: { mode: "pinned-review", sources: 1 } },
      { expect: "An app wants to read Steam", name: "approval", path: "/apps/approvals/{approval:reviewed}", approvalOrder: { mode: "pinned-review", sources: 1 } },
      { expect: "This request could not be updated", name: "approval-submit-failure", path: "/apps/approvals/{approval:reviewed}?approval_error=1", approvalOrder: { mode: "pinned-review", sources: 1 } },
      { expect: "Exact reviewed artifact", name: "approval-technical", path: "/apps/approvals/{approval:reviewed}?technical=1" },
      { expect: "An app wants to read Steam", name: "console-confirmation", path: "/apps/approvals/{approval:reviewed}?confirm=1" },
      { expect: "For how long", name: "console-picker", path: "/oauth/authorize?{picker:p}", approvalOrder: { mode: "picker", sources: 1 } },
      { expect: "This request could not be completed", name: "console-picker-submit-failure", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Steam", exact: true }, { role: "checkbox", name: "This is what I want to share." }], press: "Allow", approvalSubmitRetryable: false, also: ["DataConnect", "Go back to the app that asked and try again.", "Back to Apps"] },
      { expect: "For how long", name: "server-picker", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, approvalOrder: { mode: "picker", sources: 1 } },
      { expect: "This request could not be completed. Try again.", name: "console-picker-submit-retry", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Steam", exact: true }, { role: "checkbox", name: "This is what I want to share." }], press: "Allow", approvalSubmitRetryable: true },
    ],
    steps: [
      steam("a", steamRun(2)),
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"] } },
      { request: { as: "reviewed", client: "Scene Assistant", source: "steam", streams: ["owned_games"], review: true } },
      { picker: { as: "p", client: "Scene Assistant" } },
    ],
    title: "Routes: an app asks for Steam data and waits for the owner (the consent page and the pending approval)",
  }),
  defineScene({
    id: "approval-two-sources",
    title: "An app asks for Steam data and Amazon orders from a date",
    steps: [
      steam("a", steamRun(2)),
      { as: "b", connect: "amazon", first: { messages: [record("orders", "order-1", { id: "order-1", order_date: "2026-09-20" }), done(1)] }, secret: { password: "scene-password", username: "sam@example.com" } },
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], extra: { source: "amazon", streams: ["orders"], since: "2026-09-01" } } },
      { request: { as: "reviewed", review: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"], extra: { source: "amazon", streams: ["orders"], since: "2026-09-01" } } },
    ],
    pages: [
      { expect: "Scene Assistant", name: "server-request", path: "/consent?request_uri={request:r}" },
      { expect: "What it can read", name: "server-review", path: "/consent?request_uri={request:reviewed}", approvalOrder: { mode: "pinned-review", sources: 2 } },
      { expect: "Choose data sources", name: "console-request-entry", path: "/apps/approvals/{approval:r}" },
      { expect: "What it can read", name: "console-review-entry", path: "/apps/approvals/{approval:reviewed}", approvalOrder: { mode: "pinned-review", sources: 2 } },
    ],
  }),
  defineScene({
    id: "approval-same-account-labels",
    title: "Two accounts named Personal were added on different days",
    steps: [
      { clock: "-2d" },
      steam("a", steamRun(2), "Personal", "76561190000000001"),
      { clock: "+2d" },
      steam("b", steamRun(2), "Personal", "76561190000000002"),
      { request: { as: "reviewed", review: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"], accounts: ["a", "b"] } },
    ],
    pages: [
      { also: ["Steam · Account 2"], absent: ["Personal · Account"], expect: "Steam · Account 1", name: "server-review", path: "/consent?request_uri={request:reviewed}", approvalOrder: { mode: "pinned-review", sources: 2, reviewAccounts: ["Steam · Account 1", "Steam · Account 2"] } },
      { also: ["Steam · Account 2"], absent: ["Personal · Account"], expect: "Steam · Account 1", name: "console-review", path: "/apps/approvals/{approval:reviewed}", approvalOrder: { mode: "pinned-review", sources: 2, reviewAccounts: ["Steam · Account 1", "Steam · Account 2"] } },
      { also: ["Steam · Account 2"], expect: "Steam · Account 1", name: "sources", path: "/data-sources" },
    ],
  }),
  defineScene({
    id: "approval-picker-archived-entry",
    title: "An app asks for Steam: the chooser also lists the records saved from a removed Steam data source",
    steps: [
      steam("a", steamRun(2)),
      // A second Steam account that syncs for real, so its records are kept the way a sync keeps them.
      steam("old", steamRun(2), "Old account", "76561190000000009"),
      {
        store: "that account turned into an archived entry, as the before-invite check leaves a removed data source",
        why: "Only the before-invite check writes this shape, on a server whose data source row was lost and whose records stayed; no scene step can remove a row and run the check in one world",
        sql: [
          `UPDATE connector_instances SET status = 'paused', source_binding_key = 'removed:{conn:old}', source_binding_json = '{"kind":"historical_archive","recovery_reason":"connection_metadata_missing"}' WHERE connector_instance_id = '{conn:old}'`,
        ],
      },
      { picker: { as: "p", client: "Scene Assistant" } },
    ],
    pages: [
      { absent: ["Account 1", "Account 2"], also: ["Saved from a data source that was removed."], expect: "Scene Assistant", name: "console-picker", path: "/oauth/authorize?{picker:p}" },
      { absent: ["Account 1", "Account 2"], also: ["Saved from a data source that was removed."], expect: "Scene Assistant", name: "server-picker", pickerForm: true, path: "/oauth/authorize/mcp-package?{picker:p}" },
    ],
  }),
  defineScene({
    id: "source-detail-two-steam-accounts",
    title: "A data source: Personal, one of two Steam accounts",
    steps: twoSteamAccounts,
    pages: [{ expect: "Personal", heading: "Steam", name: "personal-source-detail", path: "/data-sources/{conn:a}" }],
  }),
  defineScene({
    id: "approval-two-accounts",
    title: "An app requests owned games from two Steam accounts",
    steps: [
      ...twoSteamAccounts,
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], accounts: ["a", "b"] } },
      { request: { as: "reviewed", review: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"], accounts: ["a", "b"] } },
      { picker: { as: "p", client: "Scene Assistant" } },
    ],
    pages: [
      { expect: "Scene Assistant", name: "server-request", path: "/consent?request_uri={request:r}" },
      { expect: "What it can read", name: "server-review", path: "/consent?request_uri={request:reviewed}" },
      { expect: "An app wants to read Steam", name: "console-review", path: "/apps/approvals/{approval:reviewed}", approvalOrder: { mode: "pinned-review", sources: 2 } },
      { expect: "Scene Assistant", name: "console-picker", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Personal" }, { role: "checkbox", name: "Work" }] },
      { expect: "Scene Assistant", name: "server-picker", pickerForm: true, path: "/oauth/authorize/mcp-package?{picker:p}", actions: [{ role: "checkbox", name: "Personal" }, { role: "checkbox", name: "Work" }] },
    ],
  }),
  defineScene({
    id: "approval-order-picker-large",
    title: "An app asks the owner to choose from 34 data sources",
    steps: [
      ...Array.from({ length: 34 }, (_, index) => steam(
        `source-${index + 1}`, steamRun(1), `Library ${index + 1}`, `765611900000000${String(index + 1).padStart(2, "0")}`,
      )),
      { picker: { as: "p", client: "Scene Assistant" } },
    ],
    pages: [
      { expect: "For how long", name: "console-picker", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Library 34" }, { role: "checkbox", name: "This is what I want to share." }], approvalOrder: { mode: "picker", sources: 34, requireAllowEnabled: true, parity: { accountPrefix: "Library", sources: 34 } } },
      { expect: "For how long", name: "server-picker", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, actions: [{ role: "checkbox", name: "Library 34" }, { role: "checkbox", name: "This is what I want to share." }], approvalOrder: { mode: "picker", sources: 34, requireAllowEnabled: true, parity: { accountPrefix: "Library", sources: 34 } } },
      { expect: "1 ticked, not shown.", name: "server-picker-filtered-selection", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, actions: [{ role: "checkbox", name: "Library 34" }, { fill: "Find a data source", text: "Library 33" }, { role: "checkbox", name: "This is what I want to share." }] },
      // "Pick a date" on both pickers: each starts from a day the server accepts, so Allow stays enabled.
      { expect: "For how long", name: "console-picker-pick-a-date", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Library 34" }, { role: "button", name: "Pick a date" }, { role: "checkbox", name: "This is what I want to share." }], approvalOrder: { mode: "picker", sources: 34, requireAllowEnabled: true, parity: { accountPrefix: "Library", sources: 34 } } },
      { expect: "For how long", name: "server-picker-pick-a-date", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, actions: [{ role: "checkbox", name: "Library 34" }, { role: "radio", name: "Pick a date" }, { role: "checkbox", name: "This is what I want to share." }], approvalOrder: { mode: "picker", sources: 34, requireAllowEnabled: true, parity: { accountPrefix: "Library", sources: 34 } } },
      { expect: "Nothing copied yet", name: "server-picker-open-details", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, actions: [{ fill: "Find a data source", text: "Library 34" }, { role: "button", name: "Show what Steam can share" }] },
      { expect: "1 ticked, not shown.", name: "console-picker-filtered-selection", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Library 34" }, { fill: "Find a data source", text: "Library 33" }, { role: "checkbox", name: "This is what I want to share." }] },
    ],
  }),
]
