// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Scenes that reach the pages no other scene shows: technical detail pages, day views, the
 * setup pages of each kind of connector, the consent page and a pending approval. They exist
 * so every console route is photographed (coverage.ts, Routes). Data is invented.
 */

import { defineScene, done, record } from "../scene-types.ts"
import { steam, steamRun } from "./kit.ts"

export const routeScenes = [
  defineScene({
    id: "routes-technical",
    pages: [
      { expect: "Scene Assistant", name: "audit-technical", path: "/activity/technical" },
      { expect: "Technical details for connecting an app", name: "connect-technical", path: "/connect-an-app/technical" },
      { expect: "Technical details", name: "deployment-technical", path: "/server-checks/technical" },
      { expect: "Access for scripts and tools", name: "tokens-technical", path: "/server-checks/access-for-scripts-and-tools/technical" },
      { expect: "Technical details for apps", name: "grants-technical", path: "/apps/technical" },
      { expect: "Technical details for data sources", name: "sources-history-technical", path: "/data-sources/technical/history" },
    ],
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"] } }],
    title: "Routes: the technical pages of the server, tokens, apps and history",
  }),
  defineScene({
    id: "routes-one-source-detail",
    pages: [
      { expect: "Technical details for this activity", name: "audit-trace", path: "/activity/{trace:g}" },
      { expect: "Scene Assistant, today", name: "audit-day", path: "/activity/day?app={grant:g}&day={date}" },
      { expect: "Technical details for Scene Assistant", name: "grant-technical", path: "/apps/{grant:g}/technical" },
      { expect: "Technical details for Steam", name: "source-technical", path: "/data-sources/{conn:a}/technical" },
      { expect: "Technical details for Owned games", name: "stream-health", path: "/data-sources/{conn:a}/owned_games/health" },
      { expect: "Technical details for this sync", name: "sync-technical", path: "/sync-history/{run:a}/technical" },
      { expect: "Finished · copied 3 records", name: "sync-day", path: "/sync-history/day?connection_id={conn:a}&day={date}" },
    ],
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "Scene Assistant", source: "steam", streams: ["owned_games", "profile"] } }],
    title: "Routes: one Steam source and one app in detail (trace, day views, technical pages, stream health)",
  }),
  defineScene({
    id: "routes-tools",
    pages: [
      { expect: "No grant packages yet", name: "grant-packages", path: "/apps/grant-packages" },
      { expect: "Access for scripts and tools", name: "grant-bootstrap", path: "/apps/bootstrap" },
      { expect: "Turn on Developer mode", name: "grant-request", path: "/apps/request" },
      { expect: "Server", name: "sources-deployment", path: "/sources/deployment" },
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
      { expect: "What it can read", name: "server-review", path: "/consent?request_uri={request:reviewed}", approvalOrder: { mode: "review", sources: 1 } },
      { expect: "Scene Assistant wants to read Steam", name: "approval", path: "/apps/approvals/{approval:reviewed}", approvalOrder: { mode: "pinned-review", sources: 1 } },
      { expect: "This request could not be updated", name: "approval-submit-failure", path: "/apps/approvals/{approval:reviewed}?approval_error=1", approvalOrder: { mode: "pinned-review", sources: 1 } },
      { expect: "Exact reviewed artifact", name: "approval-technical", path: "/apps/approvals/{approval:reviewed}?technical=1" },
      { expect: "Scene Assistant wants to read Steam", name: "console-confirmation", path: "/apps/approvals/{approval:reviewed}?confirm=1" },
      { expect: "For how long", name: "console-picker", path: "/oauth/authorize?{picker:p}", approvalOrder: { mode: "picker", sources: 1 } },
      { expect: "This request could not be completed", name: "console-picker-submit-failure", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Steam" }], press: "Allow", failSubmit: true, approvalOrder: { mode: "picker", sources: 1 } },
      { expect: "For how long", name: "server-picker", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, approvalOrder: { mode: "picker", sources: 1 } },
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
    title: "An app asks for data from Steam and Amazon",
    steps: [
      steam("a", steamRun(2)),
      { as: "b", connect: "amazon", first: { messages: [record("orders", "order-1", { id: "order-1", order_date: "2026-09-20" }), done(1)] }, secret: { password: "scene-password", username: "sam@example.com" } },
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], extra: { source: "amazon", streams: ["orders"] } } },
      { request: { as: "reviewed", review: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"], extra: { source: "amazon", streams: ["orders"] } } },
    ],
    pages: [
      { expect: "Scene Assistant", name: "server-request", path: "/consent?request_uri={request:r}" },
      { expect: "What it can read", name: "server-review", path: "/consent?request_uri={request:reviewed}", approvalOrder: { mode: "review", sources: 2 } },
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
      { expect: "Personal · Account", name: "server-review", path: "/consent?request_uri={request:reviewed}" },
      { expect: "Personal · Account", name: "console-review", path: "/apps/approvals/{approval:reviewed}" },
      { expect: "Personal · Account", name: "sources", path: "/data-sources" },
    ],
  }),
  defineScene({
    id: "approval-picker-archived-entry",
    title: "An app asks for Steam: the chooser also lists the records saved from a removed Steam data source",
    steps: [
      steam("a", steamRun(2)),
      {
        store: "an archived entry: records of a removed Steam data source, given back by the before-invite check",
        why: "Only the before-invite check writes this row, on a server whose data source row was lost and whose records stayed; no scene step can remove a row that way",
        sql: [
          `INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at) SELECT 'cin_scene_archived', owner_subject_id, 'steam', 'Steam', 'paused', 'account', 'removed:cin_scene_archived', '{"kind":"historical_archive","recovery_reason":"connection_metadata_missing"}', created_at, updated_at FROM connector_instances WHERE connector_instance_id = '{conn:a}'`,
          "INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at) VALUES ('steam', 'cin_scene_archived', 'owned_games', 'archived_game_1', '{\"name\":\"Kept game\"}', '2026-01-01T00:00:00Z')",
        ],
      },
      { picker: { as: "p", client: "Scene Assistant" } },
    ],
    pages: [
      { also: ["Saved from a data source that was removed."], expect: "Scene Assistant", name: "console-picker", path: "/oauth/authorize?{picker:p}" },
      { also: ["Saved from a data source that was removed."], expect: "Scene Assistant", name: "server-picker", pickerForm: true, path: "/oauth/authorize/mcp-package?{picker:p}" },
    ],
  }),
  defineScene({
    id: "approval-two-accounts",
    title: "An app requests games played since a date from two Steam accounts",
    steps: [
      steam("a", steamRun(2), "Personal", "76561190000000001"),
      steam("b", steamRun(2), "Work", "76561190000000002"),
      { request: { as: "r", client: "Scene Assistant", source: "steam", streams: ["owned_games"], accounts: ["a", "b"], since: "2026-09-01T00:00:00Z" } },
      { request: { as: "reviewed", review: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"], accounts: ["a", "b"], since: "2026-09-01T00:00:00Z" } },
      { picker: { as: "p", client: "Scene Assistant" } },
    ],
    pages: [
      { expect: "Scene Assistant", name: "server-request", path: "/consent?request_uri={request:r}" },
      { expect: "What it can read", name: "server-review", path: "/consent?request_uri={request:reviewed}" },
      { expect: "Scene Assistant wants to read Steam", name: "console-review", path: "/apps/approvals/{approval:reviewed}", approvalOrder: { mode: "pinned-review", sources: 2 } },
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
      { expect: "For how long", name: "console-picker", path: "/oauth/authorize?{picker:p}", actions: [{ role: "checkbox", name: "Library 34" }], approvalOrder: { mode: "picker", sources: 34, requireAllowEnabled: true } },
      { expect: "For how long", name: "server-picker", path: "/oauth/authorize/mcp-package?{picker:p}", pickerForm: true, actions: [{ role: "checkbox", name: "Library 34" }], approvalOrder: { mode: "picker", sources: 34, requireAllowEnabled: true } },
    ],
  }),
]
