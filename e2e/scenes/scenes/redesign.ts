// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Real server states for the assistant handoff and the redesigned Home. */
import { defineScene, done, missingBackgroundReachability, record } from "../scene-types.ts"
import { steam, steamRun } from "./kit.ts"

// This is a reverse proxy address forwarded by the browser, not a running tunnel.
const publicOrigin = "https://data.scene.example"
const serviceNotRunning = "DataConnect isn’t running on this computer."
const assistantPath = "/connect-an-app?app=chatgpt"
const loopbackExplanation = "ChatGPT runs on the internet. It cannot reach an address that works only on this computer."
const healthyAssistantPage = (expect: string) => ({
  path: assistantPath,
  expect,
  healthyReachability: true,
  absent: [serviceNotRunning],
} as const)

const claudeDesktopPage = (button: string, trouble: string) => ({
  path: "/connect-an-app?app=claude-desktop",
  expect: button,
  also: ["You need the Claude app on this computer. Sign in there first.", "Claude may say that it has not verified this extension.", "Removing the extension in Claude does not end it.", "Use Claude on the web or your phone instead", trouble],
  absent: ["Get an address", "can’t check remote access"],
  healthyReachability: true,
} as const)

export const redesignScenes = [
  defineScene({
    id: "assistant-claude-desktop",
    title: "Connect the Claude desktop app: in the list, in the app's window and in a browser",
    dials: { computer: "mac" },
    steps: [],
    pages: [
      { path: "/connect-an-app", name: "list", expect: "Claude desktop app", also: ["On this computer. Needs no remote access.", "For claude.ai and your phone. Needs remote access."], expectedConsole: [missingBackgroundReachability] },
      { ...claudeDesktopPage("Add to Claude", "Claude did not open?"), name: "window", desktopWindow: true },
      { ...claudeDesktopPage("Download for Claude", "Claude did not open the file?"), name: "browser" },
    ],
  }),
  defineScene({
    id: "assistant-claude-desktop-not-a-mac",
    title: "Connect the Claude desktop app: DataConnect does not run on a Mac, so nothing offers it",
    steps: [],
    pages: [
      { path: "/connect-an-app", name: "list", expect: "Claude Code", absent: ["Claude desktop app"], expectedConsole: [missingBackgroundReachability] },
      { path: "/connect-an-app?app=claude-desktop", name: "address", expect: "Choose the assistant you use", absent: ["Claude desktop app", "Add to Claude", "Download for Claude"], expectedConsole: [missingBackgroundReachability] },
    ],
  }),
  defineScene({
    id: "assistant-claude-desktop-elsewhere",
    title: "Connect the Claude desktop app: opened on another device than the one that runs DataConnect",
    publicOrigin,
    dials: { computer: "mac" },
    steps: [],
    pages: [{
      path: "/connect-an-app?app=claude-desktop",
      expect: "This needs the DataConnect app. Open this page on the computer where that app runs. The Claude app must be there too.",
      absent: ["Add to Claude", "Download for Claude", "Waiting for Claude"],
      healthyReachability: true,
    }],
  }),
  defineScene({
    id: "assistant-address-unreachable",
    title: "Connect ChatGPT: the server address works only on this computer",
    steps: [],
    pages: [{
      ...healthyAssistantPage("No way to reach this computer is ready."),
      absent: [serviceNotRunning, "This page didn’t finish loading."],
      also: ["Get an address ChatGPT can reach", loopbackExplanation, "Add DataConnect in ChatGPT first."],
      healthyReachability: "no-ways",
    }],
  }),
  defineScene({
    id: "assistant-address-unchecked",
    title: "Connect ChatGPT: the server address, and whether you run the server, could not be read",
    steps: [],
    pages: [{
      path: assistantPath,
      expect: "check how this server is reached",
      failRead: "^/_ref/server-address$",
      expectedConsole: [{ match: "status of 409.*\\[/api/reachability/", requireText: "DataConnect isn’t running on this computer", why: "The desktop practice host has no background service." }],
    }],
  }),
  defineScene({
    id: "assistant-waiting",
    advertisedOrigin: publicOrigin,
    title: "Connect ChatGPT: a public address is ready and no app has asked yet",
    publicOrigin,
    steps: [],
    pages: [healthyAssistantPage("Waiting for ChatGPT to ask to read your data.")],
  }),
  defineScene({
    id: "assistant-forwarded-address",
    title: "Connect ChatGPT: the owner opens localhost but copies the server's advertised address",
    advertisedOrigin: publicOrigin,
    steps: [],
    pages: [
      { ...healthyAssistantPage(`${publicOrigin}/mcp`), also: ["Add custom MCP server"] },
      {
        path: "/connect-an-app/technical",
        expect: `${publicOrigin}/mcp`,
        also: ["Add custom MCP server", "Add custom connector", "If your ChatGPT does not show these names", "ChatGPT help"],
        absent: ["Connected apps"],
      },
    ],
  }),
  defineScene({
    id: "assistant-request-pending",
    title: "Connect ChatGPT: a real request waits for review",
    publicOrigin,
    steps: [steam("a", steamRun(2)), { request: { as: "r", client: "ChatGPT", source: "steam", streams: ["owned_games"] } }],
    pages: [healthyAssistantPage("See what it wants to read")],
  }),
  ...([
    ["approved", "approved", "This app can read your data now"],
    ["refused", "denied", "You did not allow this app"],
    ["expired", "expired", "The request from an app ran out"],
  ] as const).map(([name, status, expect]) => defineScene({
    id: `assistant-outcome-${name}`,
    title: `Connect: a ${name} request`,
    publicOrigin,
    // Approval goes through the real approve route, so it creates the grant the outcome page lists.
    // Refused and expired only set the status: no grant exists for them.
    steps: [steam("a", steamRun(2)), { request: { as: "r", client: "ChatGPT", source: "steam", streams: ["owned_games"] } },
      ...(status === "approved" ? [] : [{ store: "outcome", why: "Show the outcome of the scene's only request after its decision", sql: [`UPDATE pending_consents SET status = '${status}'`] }])],
    pages: [{ path: "/connect-an-app?app=chatgpt&request={approval:r}", expect, ...(status === "approved" ? { approveRequest: { as: "r" } } : {}) }],
  })),
  defineScene({
    id: "app-request-on-apps",
    title: "Apps names a waiting app and its return address",
    steps: [steam("a", steamRun(2)), { request: { as: "r", client: "Practice Notebook", source: "steam", streams: ["owned_games"] } }],
    pages: [{ path: "/apps", expect: "Practice Notebook" }],
  }),
  defineScene({
    id: "app-request-expired-review",
    title: "An expired request explains what to do from its review link",
    steps: [steam("a", steamRun(2)), { request: { as: "r", client: "Practice Notebook", source: "steam", streams: ["owned_games"] } }, { clock: "+1h" }],
    pages: [{ path: "/apps/approvals/{approval:r}", expect: "Practice Notebook’s request has run out.", also: ["Ask Practice Notebook to try again."] }],
  }),
  defineScene({
    id: "app-request-refused-on-apps",
    title: "Apps confirms a request was refused",
    steps: [steam("a", steamRun(2)), { request: { as: "r", client: "Practice Notebook", source: "steam", streams: ["owned_games"] } }],
    pages: [{ path: "/apps/approvals/{approval:r}", press: "Don’t allow", expect: "You didn’t allow Practice Notebook." }],
  }),
  defineScene({
    id: "assistant-existing-grant",
    title: "An earlier app grant is listed separately",
    publicOrigin,
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "ChatGPT", source: "steam", streams: ["owned_games"] } }],
    pages: [healthyAssistantPage("Apps that say they are ChatGPT")],
  }),
  defineScene({
    id: "assistant-connected-questions",
    title: "An app can read and has a question to copy",
    steps: [steam("a", steamRun(8)), { request: { as: "r", client: "Field Journal Assistant", source: "steam", streams: ["owned_games"] } }],
    pages: [{ path: assistantPath, expect: "This app can read your data now", expectedConsole: [missingBackgroundReachability], approveRequest: { as: "r" } }],
  }),
  // Reuse the disposable account picker and one approval; explicit accounts make these distinct readable names.
  ...([3, 4] as const).map(count => {
    const accounts = [
      { as: "studio", name: "Steam Studio", id: "76561190000000001" },
      { as: "weekend", name: "Steam Weekend", id: "76561190000000002" },
      { as: "travel", name: "Steam Travel", id: "76561190000000003" },
      { as: "family", name: "Steam Family", id: "76561190000000004" },
    ].slice(0, count)
    return defineScene({
      id: count === 3 ? "assistant-completion-three-sources" : "assistant-completion-four-sources",
      title: count === 3 ? "Connect completion names all three readable sources" : "Connect completion names two of four readable sources and counts the rest",
      advertisedOrigin: publicOrigin,
      publicOrigin,
      steps: [
        ...accounts.map(account => steam(account.as, steamRun(2), account.name, account.id)),
        { request: { as: "r", client: "Field Journal Assistant", source: "steam", streams: ["owned_games"], accounts: accounts.map(account => account.as), review: true } },
        { approveRequest: "r" },
      ],
      pages: [{
        path: `${assistantPath}&request={approval:r}`,
        expect: "This app can read your data now",
        also: ["Says it is Field Journal Assistant.", "What it can read", ...(count === 3 ? accounts.map(account => account.name) : ["and 2 more"])],
        absent: ["more data sources"],
        expectedConsole: [missingBackgroundReachability],
      }],
    })
  }),
  defineScene({
    id: "assistant-first-read",
    title: "The Connect page shows the first records an app read",
    steps: [steam("a", steamRun(8)), { request: { as: "r", client: "Field Journal Assistant", source: "steam", streams: ["owned_games"] } }],
    pages: [{ path: assistantPath, expect: "This app just read your data", expectedConsole: [missingBackgroundReachability], approveRequest: { as: "r", readStream: "owned_games" } }],
  }),
  defineScene({
    id: "app-latest-records",
    title: "The app page shows recent records above its daily reading activity",
    steps: [steam("a", steamRun(8)), { grant: { as: "g", client: "Field Journal Assistant", source: "steam", streams: ["owned_games"], readStream: "owned_games" } }],
    pages: [{ path: "/apps/{grant:g}", expect: "What it has read lately" }],
  }),
  defineScene({
    id: "home-today-three-sources",
    title: "Home: records from Steam, GitHub and Chase, including balance amounts",
    steps: [
      steam("a", steamRun(2)),
      { as: "g", connect: "github", first: "auto" },
      { as: "z", connect: "chase", first: { messages: [
        record("balances", "scene-checking|2026-11-28T12:00:00Z", { id: "scene-checking|2026-11-28T12:00:00Z", account_id: "scene-checking", as_of: "2026-11-28T12:00:00Z", ledger_balance_cents: 4250, available_balance_cents: 4250 }),
        done(1),
      ] } },
    ],
    pages: [{ path: "/", expect: "New in your data", heading: "Home" }],
  }),
  defineScene({
    id: "home-setup-skipped",
    // The one place the skip cookie is set on purpose: the skip itself is what this scene tests.
    title: "Home: setup skip is remembered on a fresh page load",
    steps: [{ skipSetup: true }],
    pages: [{ path: "/", expect: "Add a data source", heading: "Home" }],
  }),
] as const
