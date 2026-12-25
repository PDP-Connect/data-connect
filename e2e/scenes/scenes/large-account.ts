// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineScene, done, record, type SceneStep } from "../scene-types.ts"
import { failedDone, hold, steam, steamRun } from "./kit.ts"

const email = (account: string) => `${account}@example.com`
const source = (as: string, connect: string, displayName?: string): SceneStep => ({
  as, connect, displayName, fields: { account_email: email(as), username: email(as), base_url: `https://${as}.example.com`, slack_workspace: "cedar-studio" },
  secret: connect === "slack" ? JSON.stringify({
    slack_workspace: "cedar-studio",
    slack_cookie: "xoxd-fixture",
    slack_token: "xoxc-fixture",
  }) : {
    password: `scene-${as}-fixture-value`,
    secret: connect === "gmail" ? "aabbccddeeffgghh" : `scene-${as}-fixture-value`,
  },
  first: "auto",
})
const gmail = (as: string) => source(as, "gmail", `Gmail - ${email(as)}`)
const stop = (run: string, code = "scene_sync_stopped", retryable = false): SceneStep => ({
  run, via: "owner", script: { messages: [failedDone(code, "The sync stopped.", 0, retryable)] },
})
const installedLaterRemoved = [
  source("studio", "slack", "Slack - Cedar Studio"),
  source("projects", "github", "GitHub - Cedar Studio"),
  source("contacts", "apple_contacts", `Apple Contacts - ${email("avery.rivera")}`),
  source("groups", "groupme", "GroupMe"),
  source("reading", "readwise", "Readwise"),
]
const removed = ["studio", "projects", "contacts", "groups", "reading"]

function collector(as: string, connector: string, name: string, pending: number): SceneStep {
  const device = `scene-device-${as}`
  return {
    store: "collector heartbeat and prior copy",
    why: "Represent a remote collector whose outbox became blocked after a successful copy.",
    sql: [
      `UPDATE connector_instances SET source_kind = 'local_device' WHERE connector_instance_id = '{conn:${as}}'`,
      `INSERT INTO device_exporters (device_id, owner_subject_id, display_name, created_at, updated_at)
       SELECT '${device}', owner_subject_id, '${name}', created_at, updated_at FROM connector_instances WHERE connector_instance_id = '{conn:${as}}'`,
      `INSERT INTO device_source_instances
       (source_instance_id, device_id, connector_id, connector_instance_id, local_binding_id, source_kind, display_name,
        last_heartbeat_at, last_heartbeat_status, records_pending, created_at, updated_at)
       VALUES ('scene-binding-${as}', '${device}', '${connector}', '{conn:${as}}', '${as}', 'local_device', '${name}',
        datetime('now', '-1 day'), 'blocked', ${pending}, datetime('now'), datetime('now'))`,
      `INSERT INTO device_ingest_batch_outcomes
       (device_id, batch_id, body_hash, source_instance_id, connector_instance_id, connector_id, status,
        http_status, record_count, durable_prefix_count, created_at, accepted_at)
       SELECT '${device}', 'scene-batch-${as}', 'scene-body-${as}', 'scene-binding-${as}', connector_instance_id,
        connector_id, 'accepted', 200, 1, 1, completed_at, completed_at
       FROM run_history WHERE run_id = '{run:${as}}' AND status = 'succeeded' AND completed_at IS NOT NULL`,
    ],
  }
}

function retrying(as: string): SceneStep {
  const intervalSeconds = 86_400
  return {
    store: "scheduled retry",
    why: "Give the scheduler three transient failures at the daily schedule’s cadence so it is waiting on a retry.",
    sql: [
      `INSERT OR REPLACE INTO connector_schedules (connector_instance_id, connector_id, interval_seconds, enabled, created_at, updated_at)
       SELECT connector_instance_id, connector_id, ${intervalSeconds}, 1, created_at, updated_at
       FROM connector_instances WHERE connector_instance_id = '{conn:${as}}'`,
      `UPDATE run_history SET scheduler_managed = 1, trigger_kind = 'scheduled' WHERE run_id = '{run:${as}}'`,
      ...[1, 2].map(intervals => `INSERT INTO run_history (connector_instance_id, connector_id, trigger_kind, source_json, status,
        connector_error_json, failure_reason, terminal_reason, started_at, completed_at, scheduler_managed)
       SELECT connector_instance_id, connector_id, 'scheduled', source_json, status, connector_error_json, failure_reason, terminal_reason,
        strftime('%Y-%m-%dT%H:%M:%fZ', started_at, '-${intervals * intervalSeconds} seconds'),
        strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '-${intervals * intervalSeconds} seconds'), 1
       FROM run_history WHERE run_id = '{run:${as}}'`),
      `INSERT OR REPLACE INTO scheduler_last_run_times (connector_instance_id, connector_id, last_run_time_ms, updated_at)
       SELECT connector_instance_id, connector_id, unixepoch(completed_at) * 1000, completed_at
       FROM run_history WHERE run_id = '{run:${as}}'`,
    ],
  }
}

const readers = ["Notebook Assistant", "Cedar Research", "Archive Companion"]
const appSteps: SceneStep[] = Array.from({ length: 44 }, (_, index) => ({
  grant: {
    allConnections: true, as: `app-${index}`, client: readers[index] ?? `Reading app ${index + 1}`,
    source: index % 2 ? "steam" : "gmail", streams: [index % 2 ? "owned_games" : "messages"],
  },
}))

const additionalScopes = [
  ["amazon", "orders"], ["chase", "accounts"], ["doordash", "orders"], ["github", "user"],
  ["gmail", "messages"], ["slack", "workspace"],
  ["apple_contacts", "contacts"], ["groupme", "groups"], ["heb", "orders"], ["jellyfin", "libraries"], ["notion", "pages"],
  ["oura", "sleep"], ["spotify", "saved_tracks"], ["readwise", "books"], ["reddit", "submitted"], ["steam", "owned_games"], ["usaa", "accounts"],
  ["venmo", "profile"], ["ynab", "budgets"],
] as const
const moreAccess: SceneStep[] = readers.flatMap((client, i) =>
  additionalScopes.slice(0, additionalScopes.length - i * 2).filter(([source]) => source !== (i === 1 ? "steam" : "gmail")).map(([source, stream]) => ({
    grant: { allConnections: true, sameClient: true, as: `extra-${i}-${source}`, client, source, streams: [stream] },
  }))
)

const agedApps: SceneStep = {
  store: "older app grants",
  why: "Most of the 44 apps were allowed long ago and have not read since; the scene's clock cannot age the grants a real consent flow just wrote.",
  sql: [`UPDATE grants SET issued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-45 days')
    WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE json_extract(metadata_json, '$.client_name') GLOB 'Reading app *'
      AND CAST(substr(json_extract(metadata_json, '$.client_name'), 13) AS INTEGER) > 10)`],
}

const activity: SceneStep = {
  store: "app read history",
  why: "Show the three apps that have read recently, with distinct times.",
  sql: readers.map((name, index) => `INSERT INTO spine_events
    (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
     subject_type, subject_id, object_type, object_id, status, grant_id, client_id, source_kind, source_id, connector_instance_id, data_json, version)
    SELECT 'scene-read-${index}', 'disclosure.served', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${[29, 720, 1440][index]} minutes'),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'scn_reference_default', 'scene-read-trace-${index}', 'client', g.client_id,
      'owner', g.subject_id, 'grant', g.grant_id, 'succeeded', g.grant_id, g.client_id,
      'connector', json_extract(g.grant_json, '$.source.id'),
      '{conn:${index === 1 ? "games" : "long-inbox"}}', '{"query_shape":"record_list","record_count":12}', 'reference.spine.v1'
    FROM grants g JOIN oauth_clients c ON g.client_id = c.client_id
    WHERE json_extract(c.metadata_json, '$.client_name') = '${name}'
    ORDER BY g.issued_at, g.grant_id LIMIT 1`),
}

export const largeAccountConnections: readonly SceneStep[] = [
  { clock: "-100d" },
  source("timeline", "jellyfin", "Jellyfin - Family Video Archive and Historical Watch History"),
  ...installedLaterRemoved,
  source("household", "amazon", `Amazon - ${email("household")}`),
  gmail("weekend-inbox"),
  source("weekly-shopping", "heb", `H-E-B - ${email("weekly-shopping")}`),
  { clock: "+84d" },
  source("bank", "usaa", "USAA"),
  source("shared", "amazon", `Amazon - ${email("shared-orders")}`),
  source("payments", "venmo", "Venmo"),
  source("laptop", "doordash", "DoorDash - Travel laptop"),
  source("studio-pc", "reddit", "Reddit - Office computer"),
  source("primary", "chase", "Chase"),
  { clock: "+15d" },
  source("long-inbox", "gmail", `Gmail - ${email("avery.rivera-with-a-long-account-name")}`),
  gmail("cedar-studio"),
  gmail("home-inbox"),
  source("fresh-food", "heb", `H-E-B - ${email("fresh-food")}`),
  source("notes", "notion", "Notion - Cedar Studio"),
  source("sleep", "oura", "Oura"),
  source("music", "spotify", "Spotify - Weekend"),
  source("shared-notes", "notion", "Notion - Shared notes"),
  source("budget", "ynab", "YNAB"),
  source("travel-budget", "ynab", "YNAB - Travel budget"),
  source("backup-bank", "chase", "Chase - Household"),
  source("books", "doordash", "DoorDash - Household"),
  source("more-deliveries", "doordash", "DoorDash - School events"),
  source("family", "amazon", `Amazon - ${email("family")}`),
  steam("games", steamRun(4), "Steam - Game room"),
  steam("reading-room", steamRun(3), "Steam - Reading room", "76561190000000002"),
  source("movie-room", "jellyfin", "Jellyfin - Media room"),
  source("vacation", "amazon", `Amazon - ${email("vacation")}`),
  source("work-inbox", "gmail", `Gmail - ${email("work-inbox")}`),
  {
    store: "previously connected accounts",
    why: "The scene's small schema samples do not prove first sync coverage for every service. The represented accounts have already finished setup.",
    sql: ["UPDATE connector_instances SET status = 'active' WHERE status = 'draft'"],
  },
]

const largeAccountSteps: readonly SceneStep[] = [
    ...largeAccountConnections,
    ...appSteps,
    ...moreAccess,
    { clock: "+1d" },
    stop("timeline"),
    stop("payments"),
    stop("bank"),
    stop("weekend-inbox", "upstream_unavailable", true),
    stop("weekly-shopping", "upstream_unavailable", true),
    stop("household"),
    stop("shared", "session_expired"),
    { on: "primary", owner: "pause" },
    ...removed.map(uninstall => ({ uninstall })),
    collector("laptop", "doordash", "Travel laptop", 1),
    collector("books", "doordash", "Household", 3),
    collector("studio-pc", "reddit", "Office computer", 2525),
    agedApps,
    activity,
    retrying("weekend-inbox"),
    retrying("weekly-shopping"),
    { clock: "-52m" },
    { run: "long-inbox", via: "owner", script: { messages: [
      ...[
        ["Shelves are ready for pickup", "Cedar Workshop"],
        ["Winter reading list", "Fern Street Library"],
        ["Studio invoice for November", "Paper Lantern Studio"],
        ["Your Saturday ferry tickets", "Harbor Ferry"],
      ].map(([subject, from_name], index) => {
        const id = `cedar-recent-mail-${index}`
        return record("messages", id, { id, thread_id: `thread-${id}`, subject, from_name,
          received_at: new Date(Date.now() - (52 + index) * 60_000).toISOString() })
      }),
      record("threads", "cedar-recent-thread", {
        id: "cedar-recent-thread", subject: "Library book drop hours",
        participant_emails: ["library@example.com"], message_count: 2,
        first_message_date: new Date(Date.now() - 54 * 60_000).toISOString(),
        last_message_date: new Date(Date.now() - 51 * 60_000).toISOString(),
      }),
      done(5),
    ] } },
    { run: "fresh-food", via: "owner", script: { messages: [
      record("orders", "cedar-recent-order", {
        id: "cedar-recent-order", order_date: new Date().toISOString().slice(0, 10),
        fulfillment_location: "Cedar Market pickup", status: "Picked up", total_cents: 6842,
      }),
      done(1),
    ] } },
    { run: "backup-bank", via: "owner", script: { messages: [
      record("transactions", "cedar-recent-payment", {
        id: "cedar-recent-payment", account_id: "household-checking", fitid: "cedar-payment-fitid",
        date: new Date().toISOString().slice(0, 10), amount: -3750, currency: "USD", type: "PAYMENT",
        name: "Willow Studio deposit", account_name: "Household checking",
      }),
      done(1),
    ] } },
    { run: "music", via: "owner", script: { messages: [
      record("saved_tracks", "cedar-recent-song", {
        id: "cedar-recent-song", identity_unresolved: false, name: "Rain on Alder Street",
        artist_names: ["Juniper Letters"], album_name: "Low Clouds",
        added_at: new Date(Date.now() - 57 * 60_000).toISOString(),
      }),
      done(1),
    ] } },
    { run: "games", via: "owner", script: { messages: [
      record("owned_games", "cedar-recent-game", {
        id: "cedar-recent-game", appid: 71024, name: "Maple Signal", steamid: "76561190000000001",
        playtime_forever: 73, rtime_last_played: Math.floor(Date.now() / 1000) - 60 * 60,
        last_played_at: new Date((Math.floor(Date.now() / 1000) - 60 * 60) * 1000).toISOString(),
      }),
      done(1),
    ] } },
    { clock: "+52m" },
    { store: "past arrival times", why: "The scripted connector runs in a child process on the wall clock. Give its records the times of their scene syncs.", sql: [
      `UPDATE records SET emitted_at = COALESCE(
        (SELECT started_at FROM run_history
         WHERE run_history.connector_instance_id = records.connector_instance_id AND status = 'succeeded'
         ORDER BY started_at LIMIT 1), emitted_at)
       WHERE record_key NOT LIKE 'cedar-recent-%'`,
      `UPDATE records SET emitted_at = (SELECT started_at FROM run_history WHERE run_id = '{run:long-inbox}')
       WHERE record_key LIKE 'cedar-recent-%'`,
    ] },
    { store: "retained totals", why: "Exercise real-size counts without inserting hundreds of thousands of records.", sql: [
      `UPDATE connector_summary_evidence SET total_records = 92 + (rowid * 1499) % 48000,
         record_snapshot_state = 'current'`,
      "UPDATE connector_summary_evidence SET total_records = 92 WHERE connector_instance_id = '{conn:fresh-food}'",
      "UPDATE connector_summary_evidence SET total_records = 394124 WHERE connector_instance_id = '{conn:long-inbox}'",
    ] },
    { store: "limited sign-ins", why: "Keep the app permissions and leave one of the scene's historical sign-ins active.", sql: [
      "UPDATE tokens SET revoked = 1 WHERE grant_id IS NOT NULL AND rowid <> (SELECT MIN(rowid) FROM tokens WHERE grant_id IS NOT NULL)",
    ] },
    { run: "games", via: "owner", script: { messages: [hold] } },
  ]

export const largeAccount = defineScene({
  id: "large-account",
  timezoneId: "America/Chicago",
  title: "Large account: 34 data sources, mixed sync failures and 44 apps",
  catalogueWithdrawn: ["github"],
  steps: largeAccountSteps,
  pages: [
    // With 34 data sources and 44 apps, Home is its usual page with apps listed; a stand-in for facts not yet read must not show setup.
    {
      path: "/", name: "home", heading: "Home", expect: "Shelves are ready for pickup",
      also: [
        { in: "Apps that can read your data", text: "Notebook Assistant" },
        { in: "Apps that can read your data", text: "All 44 apps" },
        { in: "Needs you", text: "DoorDash · Travel laptop, Reddit · Office computer, and 1 more" },
        { in: "Needs you", text: "Not synced since " },
        { in: "Needs you", text: "data sources need a repair." },
      ],
      absent: ["Set up DataConnect"],
    },
    {
      path: "/data-sources", name: "sources", heading: "Data sources",
      expect: "GitHub can’t sync in this version of DataConnect yet.",
      // The two scheduled retries don't need a person to act; everything that needs the person is in Needs you, however old.
      absent: ["Waiting more than a week"],
      also: [
        "Needs you",
        "Gmail was not available. DataConnect will try again on its own",
        "H-E-B was not available. DataConnect will try again on its own",
      ],
    },
    { path: "/apps", name: "apps", heading: "Apps", expect: "Notebook Assistant", also: ["Can read your data · 44"] },
    { path: "/schedules", name: "schedules", heading: "Schedules", expect: "Last synced ", also: ["syncing on a schedule"] },
    { path: "/activity", name: "activity", heading: "Activity", expect: "Notebook Assistant read", also: ["Notebook Assistant read Gmail · long-inbox@example.com · 1\u00a0time"] },
    { path: "/sync-history", name: "sync-history", heading: "Sync history", expect: "Amazon asked for a new sign-in.", also: ["Open Amazon to sign in again"] },
    { path: "/apps/{grant:app-0}", name: "app-many-sources", expect: "Notebook Assistant", also: ["times, last on "], absent: [" of 19)", "1 connection", "Never used"] },
    { path: "/explore", name: "explore", heading: "Explore", expect: "Explore", also: ["Library book drop hours"] },
  ],
})

/**
 * The same account with one app's request waiting. A pending request changes what Home says ("Needs you"),
 * so it lives here and `large-account`'s Home stays the shared baseline. The chat page rides along: it
 * answers from the scripted model and reads nothing from the account.
 */
export const largeAccountRequest = defineScene({
  id: "large-account-request",
  timezoneId: "America/Chicago",
  title: "Large account with an app's request waiting, and the chat page",
  catalogueWithdrawn: ["github"],
  steps: [
    ...largeAccountSteps,
    { enableEarlyFeature: "Chat" },
    { request: { as: "pics", review: true, client: "Scene Assistant", source: "steam", streams: ["owned_games"], accounts: ["games", "reading-room"] } },
  ],
  pages: [
    { path: "/apps/approvals/{approval:pics}", name: "approval-pending-unchangeable", expect: "Scene Assistant", approvalOrder: { mode: "pinned-review", sources: 2 } },
    { path: "/chat", name: "chat", expect: "Chat is new and can be wrong. Check the records under each answer.", ask: ["What did I search for about Proxmox?", "Thanks. Anything else?"] },
  ],
})
