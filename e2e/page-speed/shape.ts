// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the made-up server holds. The proportions follow a person's real use:
 * one very large mailbox, a second mailbox, chat, coding-agent history, and
 * many small sources, several of them connected twice.
 *
 * Counts are for one million records; `fill.ts --records` scales them.
 */

export interface StreamShape {
  readonly stream: string
  readonly count: number
  /** The record belongs to the parent record with the same number (a message's body). */
  readonly oneToOne?: boolean
  /** Average characters of the record's long text field. */
  readonly text?: number
}

export interface ConnectionShape {
  readonly connector: string
  readonly name: string
  readonly kind?: "account" | "local_device" | "manual"
  /** Syncs in the history, and events in each. */
  readonly runs: number
  readonly eventsPerRun: number
  readonly years: number
  readonly streams: readonly StreamShape[]
}

const small = (connector: string, name: string, streams: Record<string, number>, runs = 200): ConnectionShape => ({
  connector,
  eventsPerRun: 12,
  name,
  runs,
  streams: Object.entries(streams).map(([stream, count]) => ({ count, stream })),
  years: 6,
})

const mailbox = (name: string, scale: number, runs: number): ConnectionShape => ({
  connector: "gmail",
  eventsPerRun: 20,
  name,
  runs,
  streams: [
    { count: Math.round(230_000 * scale), stream: "messages", text: 160 },
    { count: Math.round(230_000 * scale), oneToOne: true, stream: "message_bodies", text: 700 },
    { count: Math.round(80_000 * scale), stream: "threads" },
    { count: Math.round(30_000 * scale), stream: "attachments" },
    { count: 40, stream: "labels" },
  ],
  years: 15,
})

const workspace = (name: string, scale: number, runs: number): ConnectionShape => ({
  connector: "slack",
  eventsPerRun: 20,
  name,
  runs,
  streams: [
    { count: 1, stream: "workspace" },
    { count: Math.round(300 * scale), stream: "channels" },
    { count: Math.round(1500 * scale), stream: "users" },
    { count: Math.round(5000 * scale), stream: "channel_memberships" },
    { count: Math.round(110_000 * scale), stream: "messages", text: 180 },
    { count: Math.round(30_000 * scale), stream: "reactions" },
    { count: Math.round(3000 * scale), stream: "files" },
  ],
  years: 7,
})

const codingAgent = (name: string, scale: number): ConnectionShape => ({
  connector: "claude_code",
  eventsPerRun: 8,
  kind: "local_device",
  name,
  runs: 600,
  streams: [
    { count: Math.round(600 * scale), stream: "sessions" },
    { count: Math.round(40_000 * scale), stream: "messages", text: 500 },
    { count: Math.round(4000 * scale), stream: "attachments" },
    { count: 60, stream: "skills" },
  ],
  years: 1,
})

export const CONNECTIONS: readonly ConnectionShape[] = [
  mailbox("Personal mail", 1, 5000),
  mailbox("Work mail", 0.25, 2500),
  workspace("Work chat", 1, 3000),
  workspace("Club chat", 0.1, 600),
  codingAgent("Laptop", 0.6),
  codingAgent("Desktop", 0.3),
  codingAgent("Old laptop", 0.1),
  small("whatsapp", "Family chats", { attachments: 1500, chats: 150, messages: 30_000 }),
  small("imessage", "Phone messages", { attachments: 1000, messages: 25_000, participants: 200 }),
  small("chatgpt", "Personal chats", { conversations: 700, memories: 80, messages: 14_000 }),
  small("chatgpt", "Work chats", { conversations: 200, memories: 20, messages: 4000 }),
  small("github", "Personal code", { events: 2000, issues: 400, pull_requests: 900, repositories: 120, starred: 700, user: 1 }),
  small("github", "Work code", { events: 4000, issues: 900, pull_requests: 2500, repositories: 60, user: 1 }),
  small("spotify", "Music", { playlist_items: 4000, playlists: 60, profile: 1, saved_tracks: 2500, top_artists: 150 }),
  small("spotify", "Shared music", { playlist_items: 600, playlists: 12, profile: 1, saved_tracks: 300 }),
  small("amazon", "Orders", { order_items: 2600, orders: 1500, profile: 1 }),
  small("amazon", "Household orders", { order_items: 700, orders: 400, profile: 1 }),
  small("chase", "Bank", { accounts: 4, balances: 900, statements: 180, transactions: 9000 }),
  small("ynab", "Budget", { accounts: 12, budgets: 1, categories: 90, month_categories: 5000, months: 70, payees: 600, transactions: 7000 }),
  small("google_calendar", "Personal calendar", { calendars: 5, events: 6000 }),
  small("google_calendar", "Work calendar", { calendars: 8, events: 9000 }),
  small("reddit", "Forum", { comments: 3000, saved: 900, submitted: 120, upvoted: 1000 }),
  small("youtube", "Videos", { likes: 1200, playlists: 20, playlist_items: 800, subscriptions: 200, watch_history: 5000 }),
  small("oura", "Ring", { activity: 1500, readiness: 1500, sleep: 1700 }),
  small("strava", "Runs", { activities: 1100 }),
]

/** The stored id of a connection, from its place in the list above. */
export const connectionId = (place: number): string => `cin_made_up_${String(place + 1).padStart(2, "0")}`

/** Apps that read data, with the requests each made. */
export const APPS = [
  { connection: "Personal mail", name: "Notes helper", reads: 300, stream: "messages" },
  { connection: "Personal calendar", name: "Travel planner", reads: 3000, stream: "events" },
  { connection: "Budget", name: "Budget coach", reads: 1500, stream: "transactions" },
] as const
