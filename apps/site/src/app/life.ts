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

/** A kind of thing a sentence on the page promises, with the wall services that hold it. */
export interface Kind {
  readonly words: string;
  readonly services: readonly string[];
}

/**
 * The kinds of thing the opening sentence promises, each with the wall services that hold it. The page writes the
 * sentence from this list, and life.test.ts fails when none of a kind's services is offered today, so the sentence
 * cannot promise a kind of data a new person cannot get.
 */
export const OPENING_KINDS: readonly Kind[] = [
  { services: ["gmail"], words: "email" },
  { services: ["groupme", "whatsapp", "imessage", "discord_browser", "slack"], words: "group chats" },
  { services: ["ynab", "chase", "usaa"], words: "money" },
  { services: ["amazon", "doordash", "uber", "wholefoods", "heb", "shopify"], words: "orders" },
  { services: ["chatgpt", "anthropic", "perplexity"], words: "AI chats" },
];

/** The same for the sentence above the wall, which names things one at a time: the page writes it from this list, and life.test.ts holds it to the same rule. */
export const WALL_KINDS: readonly Kind[] = [
  { services: ["gmail"], words: "email" },
  { services: ["groupme", "whatsapp", "imessage", "signal", "slack", "discord_browser", "google_messages"], words: "message" },
  { services: ["amazon", "doordash", "uber", "wholefoods", "heb", "shopify"], words: "order" },
  { services: ["steam"], words: "game" },
  { services: ["chatgpt", "anthropic", "perplexity", "character_ai"], words: "chat" },
];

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
  /** A card for data sources that are not offered yet: its foot line says "in development", and it joins the rotation, after the six, only on request (see EARLY_MOMENTS). */
  readonly early?: { readonly flag: string };
}

// The two earlier cards, kept word for word. They name data sources that are not offered yet, so no mark wakes for
// them. They reach the page only in a build with SITE_EARLY_CARDS set (for pictures), each saying "in development" in its foot line.
export const EARLY_MOMENTS: readonly StageMoment[] = [
  {
    ask: "Why am I so tired lately?",
    early: { flag: "sleep" },
    key: "sleep",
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
    ask: "Where did I leave off yesterday?",
    early: { flag: "work" },
    key: "early-work",
    message: "In Claude Code you got the importer passing, except dates. The failing test is parse_iso_week, and your open pull request still needs it.",
    rows: [
      { id: "claude_code", source: "Claude Code", text: "Fix the importer's date parsing", when: "Yesterday" },
      { id: "github", source: "GitHub", text: "#42 Importer: handle ISO weeks", when: "Open" },
    ],
    sources: [source("claude_code", "Claude Code"), source("github", "GitHub")],
    tab: "Code",
    who: "Sam asked Codex",
  },
];

/**
 * The cards in the rotation. `cards` are the six drawn from the practice person's records (moments.ts). `flag` is the build's
 * SITE_EARLY_CARDS: a comma list of early cards ("sleep", "work"), which come after the six in EARLY_MOMENTS' order, whatever order the
 * list names them in, so an early card is never the first one shown. With no flag the rotation is exactly `cards`. A word that names
 * no early card is an error, so a typo cannot quietly leave a card out of a picture.
 */
export function momentsWithEarly(flag: string | undefined, cards: readonly StageMoment[]): readonly StageMoment[] {
  const wanted = (flag ?? "").split(",").map((word) => word.trim()).filter(Boolean);
  const unknown = wanted.filter((word) => !EARLY_MOMENTS.some((moment) => moment.early?.flag === word));
  if (unknown.length > 0) throw new Error(`SITE_EARLY_CARDS: no early card named ${unknown.join(", ")}`);
  return [...cards, ...EARLY_MOMENTS.filter((early) => early.early !== undefined && wanted.includes(early.early.flag))];
}
