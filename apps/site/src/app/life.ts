// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page's editorial content: the life areas the sources are grouped by, the apps a visitor can use
// DataConnect with, and the moments the opening shows. Each source names a shipped connector by its key
// (reference-implementation/test/fixtures/shipped-manifests/connectors/<key>), so the page can only show a
// source the app really has; life.test.ts fails when a key is missing or a shipped source is left out.

import { cardsOnWall } from "./stage-live.ts";

export interface Source {
  /** The connector key the mark is drawn from. */
  readonly id: string;
  readonly name: string;
  /**
   * Draw this service with the letter tile (the first letter of its name), the mark every service with no logo gets, even if the app has a
   * mark for its connector. For a service that is more than that connector's brand, until the connector's own mark says the same.
   */
  readonly letterTile?: true;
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
    line: "Messages and email, from the apps you had them in.",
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
    line: "Sleep, heart, runs and rides, from your watch, ring or running app.",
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
    line: "What you worked out with one AI, readable by the next.",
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
      // Reads any calendar's .ics file or subscription feed (Apple, Google, Outlook or any other), so no brand's mark is its own. The app's
      // icon for this connector is still Apple's logo: drawn as the letter tile until the connector's own icon is no longer Apple's logo.
      // Then remove `letterTile` (the test in service-mark.test.ts holds this entry to it and says so).
      { ...source("ical", "Calendar"), letterTile: true },
      source("google_takeout", "Google Takeout"),
    ],
    title: "Days",
  },
];

/** A kind of thing a sentence on the page promises, or a service it names, with the wall services that hold it. */
export interface Kind {
  readonly words: string;
  readonly services: readonly string[];
}

/** Each service on the wall as a kind of its own, by its name there: for a sentence that names services. */
const SERVICE_KINDS: ReadonlyMap<string, Kind> = new Map(LIFE_AREAS.flatMap((area) => area.sources).map((source) => [source.id, { services: [source.id], words: source.name }] as const));

/** The services the opening paragraph names, in this order: only those a person can add today (sentences.ts). */
export const OPENING_KINDS: readonly Kind[] = ["chatgpt", "amazon", "whatsapp", "reddit", "uber"].flatMap((id) => SERVICE_KINDS.get(id) ?? []);

/** The services the sentence about exported files can name: any on the wall, in the wall's order. */
export const FILE_KINDS: readonly Kind[] = [...SERVICE_KINDS.values()];

/** The kinds of data the sentence above the wall can name, one at a time: only those of a service a person signs in to (sentences.ts). */
export const WALL_KINDS: readonly Kind[] = [
  { services: ["gmail"], words: "emails" },
  { services: ["groupme", "whatsapp", "imessage", "signal", "slack", "discord_browser", "google_messages"], words: "messages" },
  { services: ["amazon", "doordash", "uber", "wholefoods", "heb", "shopify"], words: "orders" },
  { services: ["steam"], words: "games" },
  { services: ["chatgpt", "anthropic", "perplexity", "character_ai"], words: "chats" },
];

/** The services drawn as the letter tile whatever mark the app has for their connectors (`letterTile` on their entries above). */
export const LETTER_TILE_IDS: ReadonlySet<string> = new Set(LIFE_AREAS.flatMap((area) => area.sources).filter((entry) => entry.letterTile).map((entry) => entry.id));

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
  { apps: ["ChatGPT", "Claude", "Gemini", "Perplexity", "Mistral Vibe"], line: "Assistants for everyday questions.", title: "Everyday assistants" },
  { apps: ["Claude Code", "Codex", "Cursor", "Gemini CLI", "Antigravity"], line: "Your history, in the terminal and the editor.", title: "Coding agents" },
  { apps: ["Open WebUI", "LM Studio", "LibreChat", "AnythingLLM"], line: "Apps that can run models on your own computer.", title: "Self-hosted AI" },
  { apps: ["Proton Lumo", "Maple AI"], line: "Hosted assistants whose makers say they cannot read your chats.", title: "Private by design" },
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
  /** Nights of sleep in hours, with the late-order nights marked (a card's chart). */
  readonly nights?: readonly { readonly hours: number; readonly late: boolean }[];
  readonly stats?: readonly { readonly figure: string; readonly unit: string; readonly source: Source }[];
}

/** Every service a card draws on, each once: its sources, its rows and its figures. */
export const sourcesOf = (moment: StageMoment): Source[] => [
  ...new Map(
    [...moment.sources, ...(moment.rows ?? []).map((row) => source(row.id, row.source)), ...(moment.stats ?? []).map((stat) => stat.source)].map((entry) => [entry.id, entry] as const),
  ).values(),
];
export const servicesOf = (moment: StageMoment): string[] => sourcesOf(moment).map((entry) => entry.id);

/**
 * The cards the opening shows: those whose every service is on the wall (any tier, offered or in development), in the order given. `onWall` is
 * the services the wall shows (BUILT_SERVICES in built-catalog.tsx), the same ones the marks are drawn for. A card that draws on a service the
 * wall does not show is left out. The stage applies the same rule (cardsOnWall) in the browser when it learns of a newer catalog, which can
 * take a card away when the catalog drops a service altogether and never adds one.
 */
export function momentsOnWall(moments: readonly StageMoment[], onWall: ReadonlySet<string>): StageMoment[] {
  return cardsOnWall(moments.map(servicesOf), onWall).flatMap((index) => moments[index] ?? []);
}

/** The cards with those a person can get today first: every service offered. Within each part the order given stays. */
export const offeredFirst = (moments: readonly StageMoment[], offered: ReadonlySet<string>): StageMoment[] => {
  const today = (moment: StageMoment): boolean => servicesOf(moment).every((id) => offered.has(id));
  return [...moments.filter(today), ...moments.filter((moment) => !today(moment))];
};

/**
 * The thirty marks resting on the opening's painting, as on 9 December: fifteen in the left field, then fifteen in the right (stage-spots.ts gives
 * each its place by its position here). A mark shows when its service is on the wall; one in development has a dashed edge, like its chip on the wall.
 */
export const STAGE_TILES: readonly string[] = [
  "whatsapp", "oura", "gmail", "chase", "spotify", "google_maps", "google_calendar", "strava", "notion", "venmo",
  "imessage", "youtube", "apple_health", "reddit", "claude_code",
  "netflix_export", "doordash", "chatgpt", "amazon", "github", "slack", "uber", "whoop", "signal", "steam",
  "meta", "ynab", "linkedin", "apple_photos", "discord_browser",
];

/** Dec 9 marks left out on purpose, whatever the wall shows: their place goes to the next unused service of MARK_REPLACEMENTS. */
export const STAGE_TILES_LEFT_OUT: ReadonlySet<string> = new Set(["slack"]);

/** Who takes the place of a mark that is left out, is not on the wall or has no icon: the next one of these not already in the thirty, in this order. */
export const MARK_REPLACEMENTS: readonly string[] = ["perplexity", "x_browser", "fitbit", "garmin_browser", "readwise", "tiktok", "google_contacts", "anthropic"];

/**
 * The ids of the opening's marks, one per place of STAGE_TILES. A place keeps its Dec 9 service when that service is on the wall and has an
 * icon (`usable`); otherwise the next unused service of MARK_REPLACEMENTS that is usable takes the place. Thirty places, thirty marks
 * (fewer only if the replacements run out).
 */
export function openingMarks(usable: (id: string) => boolean): string[] {
  const keep = (id: string): boolean => !STAGE_TILES_LEFT_OUT.has(id) && usable(id);
  const used = new Set(STAGE_TILES.filter(keep));
  const spare = MARK_REPLACEMENTS.filter((id) => !used.has(id) && usable(id));
  return STAGE_TILES.flatMap((id) => {
    if (keep(id)) return [id];
    const next = spare.shift();
    return next === undefined ? [] : [next];
  });
}

// DESIGN PROPS: these four moments are written by hand for the design, as on 9 December. The money and memory moments come from the example
// person's records (moments.ts); these move to e2e/scenes/scenes/site-person.ts, with tests, before release.
export const DESIGN_MOMENTS: readonly StageMoment[] = [
  {
    ask: "What should I know before dinner tonight?",
    key: "friends",
    message: "Dinner with Maya at 7. She just signed up for her first marathon, you still owe her $24 for climbing, and you promised to watch Severance.",
    rows: [
      { id: "whatsapp", source: "WhatsApp", text: "Maya: I DID IT. Portland Marathon, October!!", when: "Tue" },
      { id: "venmo", source: "Venmo", text: "Maya Chen requested $24.00: climbing", when: "Nov 28" },
      { id: "netflix_export", source: "Netflix", text: "Severance: not in your viewing history", when: "" },
    ],
    sources: [source("google_calendar", "Google Calendar"), source("whatsapp", "WhatsApp"), source("venmo", "Venmo"), source("netflix_export", "Netflix")],
    tab: "Friends",
    // Asked, not started by the assistant: that needs one assistant tested end to end first.
    who: "Sam asked Claude",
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
