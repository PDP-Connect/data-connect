// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { dayOfReadTime, personDateTime, personDayHeading, readStoredTime } from "../../../reference-implementation/vendor/display/src/time/date-words.ts"
import { defineScene, done, record } from "../scene-types.ts"
import { steam, steamProfile, STEAM_ID } from "./kit.ts"

// A single run of more than about a hundred records stops without a reason, so the kind grows by many runs.
const BATCHES = 24
const PER_BATCH = 60
// Keys are zero-padded so the list's order by key is also the order the games arrived in.
const game = (n: number) => {
  const key = `${STEAM_ID}:${String(n).padStart(5, "0")}`
  return record("owned_games", key, { appid: 400 + n, id: key, name: `Portal ${n}`, playtime_forever: 60 * n, steamid: STEAM_ID })
}
const moreGames = Array.from({ length: BATCHES }, (_, batch) => ({
  run: "a", via: "owner" as const,
  script: { messages: [...Array.from({ length: PER_BATCH }, (_, i) => game(PER_BATCH * (batch + 1) + i + 1)), done(PER_BATCH)] },
}))

const paragraph = "We went over the plan for the autumn market stall again, and I wrote down everything we still need before the first Saturday. "
const longBody = Array.from({ length: 8 }, (_, i) => `${i + 1}. ${paragraph}`).join("\n\n")

const CALENDAR_DAY = "2026-11-25"
const WRITTEN_START = `${CALENDAR_DAY}T00:30:00`
const ZONED_START = `${WRITTEN_START}+00:00`
const VIEWER_ZONE = "America/Los_Angeles"
const VIEWER_LANGUAGE = "en-US"
const viewerNow = Date.now()
const viewerYear = dayOfReadTime(readStoredTime(viewerNow), VIEWER_ZONE)?.slice(0, 4) ?? CALENDAR_DAY.slice(0, 4)
const writtenDay = personDayHeading(CALENDAR_DAY, VIEWER_LANGUAGE, viewerYear)
const writtenDetail = personDateTime(WRITTEN_START, VIEWER_ZONE, VIEWER_LANGUAGE, viewerNow)
const slippedDetail = personDateTime(ZONED_START, VIEWER_ZONE, VIEWER_LANGUAGE, viewerNow)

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
    { path: "/data-sources/{conn:mail}/message_bodies/body-1", name: "long-record", expect: "autumn market stall" },
  ],
}), defineScene({
  id: "explore-declared-sender",
  title: "Explore and Home: one message you sent and one you received",
  timezoneId: "America/Chicago",
  steps: [
    { connect: "gmail", as: "mail", first: { messages: [
      record("messages", "m-self", { id: "m-self", thread_id: "thread-self", received_at: new Date().toISOString(), subject: "Saturday setup", from_name: "account-owner" }),
      record("messages", "m-other", { id: "m-other", thread_id: "thread-other", received_at: new Date().toISOString(), subject: "Workshop hours", from_name: "Cedar Workshop" }),
      done(2),
    ] } },
    {
      store: "declared message senders",
      why: "These demo messages exercise the existing self and other declarations in a disposable scene. The shipped manifest fixture stays unchanged.",
      sql: [`UPDATE connectors
        SET manifest = json_set(manifest,
          (SELECT '$.streams[' || key || '].schema.properties.from_name.x_pdpp_actor_values'
           FROM json_each(connectors.manifest, '$.streams') WHERE json_extract(value, '$.name') = 'messages'),
          json('{"self":["account-owner"],"other":["Cedar Workshop"]}'))
        WHERE connector_id = 'gmail'`],
    },
  ],
  pages: [
    { path: "/explore", name: "message-senders", expect: "Workshop hours", also: ["You ·", "Cedar Workshop ·"], absent: ["account-owner"] },
    { path: "/", name: "home-senders", expect: "Workshop hours", also: ["You ·", "Cedar Workshop ·"], absent: ["account-owner"] },
  ],
}), defineScene({
  id: "explore-kind-thousands",
  title: "Explore: one kind with thousands of records, chosen in Explore and listed on its own page",
  steps: [steam("a", { messages: [steamProfile, ...Array.from({ length: PER_BATCH }, (_, i) => game(i + 1)), done(PER_BATCH + 1)] }), ...moreGames],
  pages: [
    { path: "/explore?connection={conn:a}&stream=owned_games", name: "chosen-kind", expect: "Portal" },
    { path: "/data-sources/{conn:a}/owned_games", name: "kind-list", expect: "Your owned games" },
    { path: "/data-sources/{conn:a}/owned_games/health", name: "what-arrived", expect: "Technical details" },
  ],
}), defineScene({
  id: "explore-calendar-days",
  title: "Explore: records with a written date and a zoned event time",
  timezoneId: VIEWER_ZONE,
  steps: [{ connect: "strava", as: "ride", first: { messages: [
    record("activities", "1001", {
      id: "1001", activity_type: "Ride", start_date: CALENDAR_DAY, start_date_local: null,
      start_time: WRITTEN_START, start_time_basis: "unknown",
      freshness: "snapshot", exported_at: null, distance_m: 24800,
    }),
    record("activities", "1002", {
      id: "1002", activity_type: "Ride", start_date: CALENDAR_DAY, start_date_local: CALENDAR_DAY,
      start_time: ZONED_START, start_time_basis: "utc",
      freshness: "snapshot", exported_at: null, distance_m: 11500,
    }),
    done(2),
  ] } }],
  pages: [
    { path: "/explore?connection={conn:ride}", name: "calendar-days", expect: "Ride", also: [writtenDay] },
    { path: "/data-sources/{conn:ride}/activities/1001", name: "written-day", expect: writtenDetail, absent: [slippedDetail] },
    { path: "/data-sources/{conn:ride}/activities/1002", name: "zoned-day", expect: "Ride" },
  ],
}), defineScene({
  id: "explore-search-nothing",
  title: "Explore: a search that finds nothing",
  steps: [{ connect: "gmail", as: "mail", first: { messages: [done(0)] } }],
  pages: [{ path: "/explore?q=zzzznothingmatches", name: "search-none", expect: "Nothing matched" }],
})] as const
