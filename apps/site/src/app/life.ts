// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's editorial content: the life areas the sources are grouped by, the apps a visitor can use
// DataConnect with, and the moments the opening shows. Each source names a shipped connector by its key
// (reference-implementation/test/fixtures/shipped-manifests/connectors/<key>), so the page can only show a
// source the app really has; life.test.ts fails when a key is missing or a shipped source is left out.

export interface Source {
  /** The connector key the mark is drawn from. */
  readonly id: string;
  readonly name: string;
}

export interface LifeArea {
  readonly key: string;
  readonly title: string;
  /** What a person recognises in this area. */
  readonly line: string;
  readonly sources: readonly Source[];
}

const source = (id: string, name: string): Source => ({ id, name });

export const LIFE_AREAS: readonly LifeArea[] = [
  {
    key: "talk",
    line: "Every conversation, in every app you had it in.",
    sources: [
      source("imessage", "iMessage"),
      source("whatsapp", "WhatsApp"),
      source("gmail", "Gmail"),
      source("signal", "Signal"),
      source("slack", "Slack"),
      source("discord_browser", "Discord"),
      source("google_messages", "Google Messages"),
      source("groupme", "GroupMe"),
    ],
    title: "Conversations",
  },
  {
    key: "body",
    line: "Sleep, heart, runs and rides, from every wearable you have owned.",
    sources: [
      source("apple_health", "Apple Health"),
      source("oura", "Oura"),
      source("whoop", "WHOOP"),
      source("strava", "Strava"),
      source("garmin_browser", "Garmin"),
      source("fitbit", "Fitbit"),
      source("coros_browser", "COROS"),
      source("polar_flow", "Polar Flow"),
      source("mountain_project", "Mountain Project"),
    ],
    title: "Health",
  },
  {
    key: "money",
    line: "What you earned, spent, ordered and owe.",
    sources: [
      source("chase", "Chase"),
      source("usaa", "USAA"),
      source("ynab", "YNAB"),
      source("venmo", "Venmo"),
      source("amazon", "Amazon"),
      source("doordash", "DoorDash"),
      source("uber", "Uber"),
      source("wholefoods", "Whole Foods"),
      source("heb", "H-E-B"),
      source("shopify", "Shop"),
    ],
    title: "Money",
  },
  {
    key: "ai",
    line: "Everything you ever worked out with one AI, readable by the next.",
    sources: [
      source("chatgpt", "ChatGPT"),
      source("anthropic", "Claude"),
      source("perplexity", "Perplexity"),
      source("muse", "Muse"),
      source("character_ai", "Character.AI"),
      source("instinct", "Instinct"),
    ],
    title: "AI chats",
  },
  {
    key: "work",
    line: "Code, notes and the sessions where the real work happened.",
    sources: [
      source("github", "GitHub"),
      source("claude_code", "Claude Code"),
      source("codex", "Codex"),
      source("notion", "Notion"),
      source("linkedin", "LinkedIn"),
      source("loom", "Loom"),
    ],
    title: "Work",
  },
  {
    key: "play",
    line: "What you listened to, watched, read and played.",
    sources: [
      source("spotify", "Spotify"),
      source("youtube", "YouTube"),
      source("netflix_export", "Netflix"),
      source("readwise", "Readwise"),
      source("steam", "Steam"),
      source("jellyfin", "Jellyfin"),
      source("pocket", "Pocket"),
      source("tiktok", "TikTok"),
    ],
    title: "Taste",
  },
  {
    key: "social",
    line: "Posts, follows and saved things you forgot you saved.",
    sources: [source("meta", "Instagram"), source("reddit", "Reddit"), source("x_browser", "X"), source("facebook", "Facebook")],
    title: "Social",
  },
  {
    key: "days",
    line: "Where you were, who you know and what you planned.",
    sources: [
      source("google_calendar", "Google Calendar"),
      source("google_maps", "Google Maps"),
      source("apple_photos", "Apple Photos"),
      source("google_contacts", "Google Contacts"),
      source("apple_contacts", "Apple Contacts"),
      source("icloud_notes", "iCloud Notes"),
      source("ical", "Calendar"),
      source("google_takeout", "Google Takeout"),
    ],
    title: "Days",
  },
];

export const SOURCE_COUNT = LIFE_AREAS.reduce((count, area) => count + area.sources.length, 0);

/** A second way to collect the same service; the wall shows the service once. */
export const SAME_SERVICE: Readonly<Record<string, string>> = {
  anthropic_live: "anthropic",
  github_browser: "github",
  google_maps_data_portability: "google_maps",
  oura_browser: "oura",
  slack_browser: "slack",
  strava_browser: "strava",
  twitter_archive: "x_browser",
  whatsapp_web: "whatsapp",
  whoop_browser: "whoop",
  youtube_takeout: "youtube",
};

/** The tiles drifting on the opening's painting, left field then right field. */
export const STAGE_TILES: readonly string[] = [
  "whatsapp", "oura", "gmail", "chase", "spotify", "google_maps", "google_calendar", "strava", "notion", "venmo",
  "imessage", "youtube", "apple_health", "reddit", "claude_code",
  "netflix_export", "doordash", "chatgpt", "amazon", "github", "slack", "uber", "whoop", "signal", "steam",
  "meta", "ynab", "linkedin", "apple_photos", "discord_browser",
];

/** Apps that accept a server the person adds themselves (MCP), by who uses them. Their marks are in client-marks.ts. */
export const CLIENT_GROUPS: readonly { readonly title: string; readonly line: string; readonly apps: readonly string[] }[] = [
  { apps: ["ChatGPT", "Claude", "Gemini", "Perplexity", "Le Chat"], line: "The assistants most people already have open.", title: "Everyday assistants" },
  { apps: ["Claude Code", "Codex", "Cursor", "Gemini CLI", "Antigravity"], line: "Your history, in the terminal and the editor.", title: "Coding agents" },
  { apps: ["Open WebUI", "LM Studio", "LibreChat", "AnythingLLM"], line: "Local models, with nothing leaving the house.", title: "Self-hosted AI" },
  { apps: ["Proton Lumo", "Maple AI"], line: "Hosted assistants built not to keep what you say.", title: "Private by design" },
];

export interface Evidence {
  readonly id: string;
  readonly source: string;
  readonly text: string;
  readonly when: string;
}

export interface StageMoment {
  readonly key: string;
  /** The tab's word. */
  readonly tab: string;
  /** Who is speaking, and what started it. */
  readonly who: string;
  /** What the person asked, when they asked. */
  readonly ask?: string;
  readonly message: string;
  /** Connector keys of every source the message drew on. */
  readonly sources: readonly Source[];
  readonly rows?: readonly Evidence[];
  /** Nights of sleep in hours, with the late-order nights marked. */
  readonly nights?: readonly { readonly hours: number; readonly late: boolean }[];
  readonly stats?: readonly { readonly figure: string; readonly unit: string; readonly source: Source }[];
}

// DESIGN PROPS: these moments are written by hand for the design. The two money and memory moments come from
// Sam's records (moments.ts); the rest move to e2e/scenes/scenes/site-person.ts, with tests, before release.
export const DESIGN_MOMENTS: readonly StageMoment[] = [
  {
    key: "friends",
    message: "Dinner with Maya at 7. She just signed up for her first marathon, you still owe her $24 for climbing, and you promised to watch Severance.",
    rows: [
      { id: "whatsapp", source: "WhatsApp", text: "Maya: I DID IT. Portland Marathon, October!!", when: "Tue" },
      { id: "venmo", source: "Venmo", text: "Maya Chen requested $24.00: climbing", when: "Nov 28" },
      { id: "netflix_export", source: "Netflix", text: "Severance: not in your viewing history", when: "" },
    ],
    sources: [source("google_calendar", "Google Calendar"), source("whatsapp", "WhatsApp"), source("venmo", "Venmo"), source("netflix_export", "Netflix")],
    tab: "Friends",
    // TRUTH GATE: a message the assistant starts needs one assistant tested end to end.
    who: "Claude, an hour before dinner",
  },
  {
    ask: "Why am I so tired lately?",
    key: "health",
    message: "You sleep 52 minutes less on nights you order dinner after 10. That has happened nine times since September.",
    nights: [
      { hours: 7.6, late: false }, { hours: 7.9, late: false }, { hours: 6.4, late: true }, { hours: 7.4, late: false },
      { hours: 8.1, late: false }, { hours: 6.7, late: true }, { hours: 7.7, late: false }, { hours: 7.5, late: false },
      { hours: 6.2, late: true }, { hours: 7.8, late: false }, { hours: 8.0, late: false }, { hours: 6.6, late: true },
      { hours: 7.3, late: false }, { hours: 7.9, late: false },
    ],
    sources: [source("oura", "Oura"), source("doordash", "DoorDash")],
    tab: "Health",
    who: "Sam asked ChatGPT",
  },
  {
    ask: "What did my year look like?",
    key: "year",
    message: "You ran 412 miles, merged 87 pull requests and played Big Thief for 61 hours. Your fastest runs and your busiest weeks of code were the same weeks.",
    sources: [source("strava", "Strava"), source("github", "GitHub"), source("spotify", "Spotify")],
    stats: [
      { figure: "412", source: source("strava", "Strava"), unit: "miles run" },
      { figure: "87", source: source("github", "GitHub"), unit: "pull requests" },
      { figure: "61", source: source("spotify", "Spotify"), unit: "hours of Big Thief" },
    ],
    tab: "Your year",
    who: "Sam asked Claude",
  },
  {
    ask: "Where did I leave off yesterday?",
    key: "work",
    message: "In Claude Code you got the importer passing, except dates. The failing test is parse_iso_week, and your open pull request still needs it.",
    rows: [
      { id: "claude_code", source: "Claude Code", text: "Fix the importer's date parsing", when: "Yesterday" },
      { id: "github", source: "GitHub", text: "#42 Importer: handle ISO weeks", when: "Open" },
    ],
    sources: [source("claude_code", "Claude Code"), source("github", "GitHub")],
    tab: "Work",
    who: "Sam asked Codex",
  },
];
