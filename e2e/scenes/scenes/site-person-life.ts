// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { SamSource, SamStream } from "./site-person.ts"

const email = "sam.reyes@example.com"
const zone = "America/Los_Angeles"
const local = (day: string, time: string) =>
  new Date(`${day}T${time}:00${day < "2026-11-01" ? "-07:00" : "-08:00"}`).toISOString()

function stream(name: string, rows: readonly (Record<string, unknown> & { id: string })[]): SamStream {
  return { stream: name, records: rows.map(data => ({ key: data.id, data })) }
}

function source(connector: string, displayName: string, ...streams: SamStream[]): SamSource {
  return {
    as: connector.replaceAll("_", "-"), connector, displayName, streams,
    connectorId: `https://registry.pdpp.dev/connectors/${connector.replaceAll("_", "-")}`,
  }
}

const chatId = "maya-chen"
const messages = [
  ["2026-10-26", "16:47", "Maya Chen", "There’s a climbing gym right by your new place."],
  ["2026-10-26", "17:05", "Sam Reyes", "Is that the one with the big arch in the photos?"],
  ["2026-10-26", "17:11", "Maya Chen", "Yep! I’ll show you the routes with actual footholds."],
  ["2026-11-05", "18:10", "Sam Reyes", "Made it to Portland. Found the kettle before I found the towels."],
  ["2026-11-05", "18:16", "Maya Chen", "You have your priorities straight."],
  ["2026-11-14", "10:24", "Maya Chen", "Want to climb Sunday? I’ve got a guest pass."],
  ["2026-11-14", "11:09", "Sam Reyes", "Yes! Meet you by the front desk at two?"],
  ["2026-11-17", "08:42", "Maya Chen", "I DID IT. Portland Marathon, October!!"],
  ["2026-11-17", "09:02", "Sam Reyes", "I’m so excited for you. Post-run pancakes are on me."],
  ["2026-11-19", "17:36", "Sam Reyes", "I grabbed us a table for seven tomorrow."],
  ["2026-11-20", "13:42", "Maya Chen", "See you at seven! I’ll bring the marathon route map."],
].map(([day, time, author, content], index) => ({
  id: `maya-${index + 1}`, chat_id: chatId, author, content, has_attachment: false, sent_at: local(day!, time!),
}))

const calendarSource = "google_calendar_api"
const events = [
  ["2026-10-28", "17:30", "Goodbye drinks with Priya", "Temescal"],
  ["2026-11-03", "11:00", "Apartment walkthrough", "Riverbend"],
  ["2026-11-07", "10:00", "Library card appointment", "Central Library"],
  ["2026-11-09", "16:30", "Design review with Jordan", "Video call"],
  ["2026-11-11", "18:00", "Dinner with Dana", "Buckman"],
  ["2026-11-13", "08:30", "Coffee with Marcus", "Juniper Street Coffee"],
  ["2026-11-15", "14:00", "Climbing with Maya", "Eastside Boulders"],
  ["2026-11-17", "12:00", "Neighborhood cleanup", "Laurelhurst Park"],
  ["2026-11-19", "15:00", "Importer walkthrough", "Video call"],
  ["2026-11-20", "19:00", "Dinner with Maya", "Cedar & Salt"],
].map(([day, time, summary, location], index) => {
  const start = local(day!, time!)
  return {
    id: `sam-calendar-${index + 1}`, calendar_id: email, summary, location,
    status: "confirmed", deleted: false, start, end: new Date(Date.parse(start) + 3_600_000).toISOString(),
    all_day: false, organizer_display_name: "Sam Reyes", organizer_email: email, source: calendarSource,
  }
})

const shows = [
  ["2026-10-27", "20:18", "Derry Girls: Across the Barricade", 1410],
  ["2026-10-28", "20:33", "Derry Girls: The Concert", 1452],
  ["2026-11-04", "19:08", "The Queen’s Gambit: Openings", 3510],
  ["2026-11-05", "19:33", "The Queen’s Gambit: Exchanges", 3810],
  ["2026-11-07", "18:47", "The Queen’s Gambit: Doubled Pawns", 2820],
  ["2026-11-10", "20:02", "Somebody Feed Phil: Lisbon", 3045],
  ["2026-11-12", "19:36", "Somebody Feed Phil: Portland", 2910],
  ["2026-11-14", "17:20", "Our Planet: Forests", 2882],
  ["2026-11-16", "20:40", "Our Planet: Fresh Water", 2950],
  ["2026-11-18", "20:12", "Derry Girls: The Prom", 1480],
].map(([day, time, title, duration_seconds], index) => ({
  id: `netflix-sam-${index + 1}`, title, duration_seconds, watched_at: local(String(day), String(time)),
  watched_at_precision: "instant", source_schema: "full_export", profile_name: "Sam",
  device_type: "Living room TV", country: "US",
}))

// Oura labels each night by the morning on which Sam woke up.
const sleep = [7.6, 7.9, 6.4, 7.4, 8.1, 6.7, 7.7, 7.5, 6.2, 7.8, 8.0, 6.6, 7.3, 7.9].map((hours, index) => {
  const bedtimeDay = `2026-11-${String(6 + index).padStart(2, "0")}`
  const day = `2026-11-${String(7 + index).padStart(2, "0")}`
  const bedtime_start = local(bedtimeDay, hours < 7 ? "23:42" : "22:44")
  const total_sleep_duration = Math.round(hours * 3600)
  return {
    id: `oura-sleep-${day}`, day, record_type: "sleep_session", type: "long_sleep",
    bedtime_start, bedtime_end: new Date(Date.parse(bedtime_start) + (total_sleep_duration + 1_800) * 1000).toISOString(),
    total_sleep_duration, time_in_bed: total_sleep_duration + 1_800,
    efficiency: Math.round(total_sleep_duration / (total_sleep_duration + 1_800) * 100),
  }
})

const orders = [
  ["2026-10-30", "18:52", "Brotzeit Kitchen", "Mushroom spaetzle", 1850],
  ["2026-11-04", "19:21", "Khao Niew", "Lemongrass chicken and sticky rice", 1940],
  ["2026-11-07", "18:02", "Rose City Deli", "Roasted beet sandwich", 1450],
  ["2026-11-08", "22:24", "Night Market Kitchen", "Ginger scallion noodles", 1795],
  ["2026-11-11", "22:16", "Juniper Pizza", "Fennel sausage slice and Caesar salad", 1640],
  ["2026-11-12", "18:38", "Khao Niew", "Pumpkin curry", 1825],
  ["2026-11-14", "22:41", "Moonlight Tacos", "Two mushroom tacos and black beans", 1565],
  ["2026-11-15", "19:08", "Cedar & Salt", "Farro bowl with roasted squash", 1995],
  ["2026-11-17", "22:29", "Night Market Kitchen", "Pork and chive dumplings", 1875],
  ["2026-11-20", "12:24", "Rose City Deli", "Turkey pesto on sourdough", 1575],
] as const
const orderId = (index: number) => String(80535761 + index)
const deliveries = orders.map(([day, time, restaurant_name, , subtotal_cents], index) => ({
  id: orderId(index), order_date: local(day, time), restaurant_name, status: "delivered",
  subtotal_cents, tip_cents: 400, delivery_fee_cents: 199, service_fee_cents: 149,
  tax_cents: day < "2026-11-01" ? 190 : 0, total_cents: subtotal_cents + 748 + (day < "2026-11-01" ? 190 : 0),
  item_count: 1,
}))
const dishes = orders.map(([, , , name, unit_price_cents], index) => ({
  id: `${orderId(index)}-1`, order_id: orderId(index), name, quantity: 1, unit_price_cents,
}))

const runs = [
  ["2026-10-25", "08:13", 6900, 2483], ["2026-10-28", "07:42", 5100, 1795],
  ["2026-11-05", "07:12", 4400, 1574], ["2026-11-07", "09:07", 9100, 3249],
  ["2026-11-09", "07:28", 6200, 2231], ["2026-11-11", "07:20", 5400, 1943],
  ["2026-11-14", "09:25", 11500, 4160], ["2026-11-16", "07:18", 4800, 1630],
  ["2026-11-18", "07:02", 7200, 2458], ["2026-11-20", "09:05", 6500, 2201],
] as const
const activities = runs.map(([day, time, distance_m, moving_time_s], index) => ({
  id: String(18994720511 + index), activity_type: "Run", start_date: day, start_date_local: day,
  start_time: local(day, time), start_time_basis: "utc", distance_m, moving_time_s,
  gear: "Saucony Ride 17", freshness: "snapshot", exported_at: "2026-11-20T23:05:00Z",
}))

const tracks = [
  ["2026-11-06", "09:42", "Change", "Big Thief", "Dragon New Warm Mountain I Believe in You"],
  ["2026-11-08", "19:23", "Simulation Swarm", "Big Thief", "Dragon New Warm Mountain I Believe in You"],
  ["2026-11-10", "08:10", "Anything", "Adrianne Lenker", "songs"],
  ["2026-11-13", "16:08", "Sunblind", "Fleet Foxes", "Shore"],
  ["2026-11-17", "17:12", "Kyoto", "Phoebe Bridgers", "Punisher"],
  ["2026-11-20", "14:18", "Certainty", "Big Thief", "Dragon New Warm Mountain I Believe in You"],
] as const
const savedTracks = tracks.map(([day, time, name, artist, album_name], index) => ({
  id: `4V8Q2nLm7PxH5sYcK9F0t${index}`, name, artist_names: [artist], album_name,
  identity_unresolved: false, added_at: local(day, time),
}))
const playlists = [
  { id: "alder-street-mornings", name: "Alder Street mornings", owner_name: "Sam Reyes", track_count: 22 },
  { id: "last-week-in-oakland", name: "Last week in Oakland", owner_name: "Sam Reyes", track_count: 31 },
]
// This stream is a snapshot of contexts, each with its most recent play.
const playContexts = [
  { playlist: playlists[0]!, track: savedTracks[5]!, playedAt: local("2026-11-19", "17:22") },
  { playlist: playlists[1]!, track: savedTracks[1]!, playedAt: local("2026-11-08", "19:14") },
].map(({ playlist, track, playedAt }) => {
  const uri = `spotify:playlist:${playlist.id}`
  return { id: uri, uri, last_played_time: Date.parse(playedAt), last_played_track_uri: `spotify:track:${track.id}` }
})

const changes = [
  ["2026-10-14", "10:08", "fieldnotes/waypoint", "Fold repeated station names in the export"],
  ["2026-10-20", "11:22", "fieldnotes/waypoint", "Remember the last export folder"],
  ["2026-10-27", "14:36", "fieldnotes/waypoint", "Show the count before writing a CSV"],
  ["2026-10-30", "15:41", "roomtone/mill", "Read track numbers from filenames"],
  ["2026-11-04", "10:12", "fieldnotes/waypoint", "Keep raw time zones in staging"],
  ["2026-11-06", "13:18", "fieldnotes/waypoint", "Show which rows were skipped"],
  ["2026-11-10", "12:31", "fieldnotes/waypoint", "Preserve leading zeroes in route numbers"],
  ["2026-11-15", "14:26", "roomtone/mill", "Keep artwork on FLAC exports"],
  ["2026-11-17", "12:11", "fieldnotes/waypoint", "Import CSV files with quoted newlines"],
  ["2026-11-19", "10:16", "fieldnotes/waypoint", "Importer: handle ISO weeks"],
] as const
const pullRequests = changes.map(([day, time, repository_full_name, title], index) => {
  const number = index + 33
  const open = number === 42
  const merged = open ? null : local(day, "17:00")
  return {
    id: String(396723520 + index), number, repository_full_name, title, state: open ? "open" : "closed",
    created_at: local(day, time), updated_at: merged ?? local(day, time), closed_at: merged, merged_at: merged,
    user_login: "samreyes", base_ref: "main", draft: false,
    html_url: `https://github.com/${repository_full_name}/pull/${number}`,
  }
})

const sessions = [
  ["2026-10-16", "09:41", "Find where station aliases get lost"],
  ["2026-10-25", "14:52", "Sketch the route export"],
  ["2026-11-04", "08:19", "Preserve offsets when staging rows"],
  ["2026-11-06", "13:32", "Make skipped rows easier to find"],
  ["2026-11-09", "10:26", "Trace the duplicate stop IDs"],
  ["2026-11-12", "14:04", "Render commas inside a station name"],
  ["2026-11-16", "11:39", "Compare the old and new import results"],
  ["2026-11-18", "11:46", "Track the missing first week of January"],
  ["2026-11-19", "13:33", "Fix the importer's date parsing"],
  ["2026-11-20", "09:28", "Document the import options"],
].map(([day, time, title], index) => {
  const started_at = local(day!, time!)
  return {
    id: `f5b6cc81-8bee-428a-ae24-0b67ccb336${String(index).padStart(2, "0")}`,
    title, kind: "session", started_at, last_event_at: new Date(Date.parse(started_at) + 1_380_000).toISOString(),
    project_path: "/home/sam/code/waypoint", cwd: "/home/sam/code/waypoint", git_branch: "importer/iso-weeks",
  }
})

export const samLifeSources = [
  source("whatsapp", "WhatsApp", stream("chats", [{
    id: chatId, title: "Maya Chen", participants: ["Maya Chen", "Sam Reyes"], message_count: messages.length,
    first_message_date: messages[0]!.sent_at, last_message_date: messages.at(-1)!.sent_at,
  }]), stream("messages", messages)),
  source("google_calendar", "Google Calendar", stream("calendars", [{
    id: email, summary: "Sam Reyes", primary: true, time_zone: zone, access_role: "owner", source: calendarSource,
  }]), stream("events", events)),
  source("netflix_export", "Netflix", stream("viewing_activity", shows)),
  source("oura", "Oura", stream("sleep", sleep)),
  source("doordash", "DoorDash", stream("orders", deliveries), stream("order_items", dishes)),
  source("strava", "Strava", stream("activities", activities)),
  source("spotify", "Spotify", stream("playlists", playlists), stream("saved_tracks", savedTracks), stream("recently_played_contexts", playContexts)),
  source("github", "GitHub", stream("pull_requests", pullRequests)),
  source("claude_code", "Claude Code", stream("sessions", sessions)),
] as const
