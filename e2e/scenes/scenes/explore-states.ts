// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineScene, done, record } from "../scene-types.ts"
import { steam, steamGame, steamRun } from "./kit.ts"

// A single run of more than about a hundred records stops without a reason, so the kind grows by many runs.
const BATCHES = 24
const PER_BATCH = 60
const moreGames = Array.from({ length: BATCHES }, (_, batch) => ({
  run: "a", via: "owner" as const,
  script: { messages: [...Array.from({ length: PER_BATCH }, (_, i) => steamGame(PER_BATCH * (batch + 1) + i + 1)), done(PER_BATCH)] },
}))

const paragraph = "We went over the plan for the autumn market stall again, and I wrote down everything we still need before the first Saturday. "
const longBody = Array.from({ length: 8 }, (_, i) => `${i + 1}. ${paragraph}`).join("\n\n")

/** Invented mail: one very long message, a search with results and a search with none. */
export const exploreStateScenes = [defineScene({
  id: "explore-mail-long-message",
  title: "Explore: a long message at phone size, and a search with results",
  steps: [{ connect: "gmail", as: "mail", first: { messages: [
    record("messages", "mail-1", { id: "mail-1", thread_id: "thread-1", received_at: "2026-11-28T12:00:00Z", subject: "Autumn market plan", from: "alex@example.com" }),
    record("message_bodies", "body-1", { id: "body-1", message_id: "mail-1", body_text: longBody, charset: "UTF-8", body_source: "text_plain" }),
    done(2),
  ] } }],
  pages: [
    { path: "/explore?q=Autumn", name: "search-results", expect: "result" },
    { path: "/sources/{conn:mail}/message_bodies/body-1", name: "long-record", expect: "autumn market stall" },
  ],
}), defineScene({
  id: "explore-kind-thousands",
  title: "Explore: one kind with thousands of records, chosen in Explore and listed on its own page",
  steps: [steam("a", steamRun(PER_BATCH)), ...moreGames],
  pages: [
    { path: "/explore?connection={conn:a}&stream=owned_games", name: "chosen-kind", expect: "Portal" },
    { path: "/sources/{conn:a}/owned_games", name: "kind-list", expect: "Your owned games" },
    { path: "/sources/{conn:a}/owned_games/health", name: "what-arrived", expect: "Technical details" },
  ],
}), defineScene({
  id: "explore-search-nothing",
  title: "Explore: a search that finds nothing",
  steps: [{ connect: "gmail", as: "mail", first: { messages: [done(0)] } }],
  pages: [{ path: "/explore?q=zzzznothingmatches", name: "search-none", expect: "Nothing matched" }],
})] as const
