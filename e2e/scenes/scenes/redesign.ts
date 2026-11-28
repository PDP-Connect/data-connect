// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Real server states for the assistant handoff and the redesigned Home. */
import { defineScene, done, record } from "../scene-types.ts"
import { steam, steamRun } from "./kit.ts"

// This is a reverse proxy address forwarded by the browser, not a running tunnel.
const publicOrigin = "https://data.scene.example"
const assistantPage = (expect: string) => [{ path: "/connect?app=chatgpt", expect }]

export const redesignScenes = [
  defineScene({
    id: "assistant-address-unreachable",
    title: "Connect ChatGPT: the address works only on this computer",
    steps: [],
    pages: [{
      path: "/connect?app=chatgpt",
      expect: "Give DataConnect an address ChatGPT can reach",
      expectedConsole: [{ match: "status of 409.*\\[/api/reachability/", requireText: "background service isn't running", why: "The practice world has no desktop background service; its real reachability routes answer 409 and the page explains it." }],
    }],
  }),
  defineScene({
    id: "assistant-waiting",
    title: "Connect ChatGPT: a public address forwarded, waiting for the assistant",
    publicOrigin,
    steps: [],
    pages: assistantPage("Waiting for ChatGPT to ask"),
  }),
  defineScene({
    id: "assistant-request-pending",
    title: "Connect ChatGPT: a real request waits for review",
    publicOrigin,
    steps: [steam("a", steamRun(2)), { request: { as: "r", client: "ChatGPT", source: "steam", streams: ["owned_games"] } }],
    pages: assistantPage("Review the request"),
  }),
  defineScene({
    id: "assistant-connected-questions",
    title: "ChatGPT is connected: a question about the games it may read",
    publicOrigin,
    steps: [steam("a", steamRun(2)), { grant: { as: "g", client: "ChatGPT", source: "steam", streams: ["owned_games"] } }],
    pages: assistantPage("Which of my games have I never played?"),
  }),
  defineScene({
    id: "home-today-three-sources",
    title: "Today: records from Steam, GitHub and Chase, including balance amounts",
    steps: [
      steam("a", steamRun(2)),
      { as: "g", connect: "github", first: "auto" },
      { as: "z", connect: "chase", first: { messages: [
        record("balances", "scene-checking|2026-11-28T12:00:00Z", { id: "scene-checking|2026-11-28T12:00:00Z", account_id: "scene-checking", as_of: "2026-11-28T12:00:00Z", ledger_balance_cents: 4250, available_balance_cents: 4250 }),
        done(1),
      ] } },
      { skipSetup: true },
    ],
    pages: [{ path: "/", expect: "Today" }],
  }),
  defineScene({
    id: "home-setup-skipped",
    title: "Home: setup skip is remembered on a fresh page load",
    steps: [{ skipSetup: true }],
    pages: [{ path: "/", expect: "Today" }],
  }),
] as const
