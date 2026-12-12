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

/**
 * The kinds of thing the opening sentence promises, each with the wall services that hold it. The page writes the
 * sentence from this list, and life.test.ts fails when none of a kind's services is offered today, so the sentence
 * cannot promise a kind of data a new person cannot get.
 */
export const OPENING_KINDS: readonly { readonly words: string; readonly services: readonly string[] }[] = [
  { services: ["gmail"], words: "email" },
  { services: ["groupme", "whatsapp", "imessage", "discord_browser", "slack"], words: "group chats" },
  { services: ["ynab", "chase", "usaa"], words: "money" },
  { services: ["amazon", "doordash", "uber", "wholefoods", "heb", "shopify"], words: "orders" },
  { services: ["chatgpt", "anthropic", "perplexity"], words: "AI chats" },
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
  /** A card for data sources that are not offered yet: it carries an "Early" tag and joins the rotation only on request (see EARLY_MOMENTS). */
  readonly early?: { readonly flag: string; readonly after: string };
}

// DESIGN PROPS: these six moments are written by hand for the design; they move to e2e/scenes/scenes/site-person.ts, with
// tests, before release. Every service a card names must be offered today and have a mark on the stage (life.test.ts).
export const DESIGN_MOMENTS: readonly StageMoment[] = [
  {
    key: "friends",
    message: "Dinner with Maya at 7. She just signed up for her first marathon, and her birthday is Saturday.",
    rows: [
      { id: "gmail", source: "Gmail", text: "Your table at Nopa, 7:00 pm", when: "Today" },
      { id: "groupme", source: "GroupMe", text: "Maya: I DID IT. Portland Marathon, October!!", when: "Tue" },
      { id: "apple_contacts", source: "Apple Contacts", text: "Maya Chen \u00B7 birthday Nov 21", when: "" },
    ],
    sources: [source("gmail", "Gmail"), source("groupme", "GroupMe"), source("apple_contacts", "Apple Contacts")],
    tab: "Friends",
    // TRUTH GATE: a message the assistant starts needs one assistant tested end to end.
    who: "Claude, an hour before dinner",
  },
  {
    ask: "What should I play next?",
    key: "play",
    message: "You put 140 hours into Hades and have never opened Hades II, which you already own. You saved four Reddit threads about it.",
    rows: [
      { id: "steam", source: "Steam", text: "Hades \u00B7 140 hours played", when: "" },
      { id: "steam", source: "Steam", text: "Hades II \u00B7 never played", when: "" },
      { id: "reddit", source: "Reddit", text: "Saved: Hades II, what to know before you start", when: "Oct 30" },
    ],
    sources: [source("steam", "Steam"), source("reddit", "Reddit")],
    tab: "Play",
    who: "Sam asked ChatGPT",
  },
  {
    ask: "What was that $412.89 Amazon charge?",
    key: "money",
    message: "The $412.89 from AMZN Mktp on Nov 4 was a queen mattress and a mattress protector.",
    rows: [
      { id: "ynab", source: "YNAB", text: "Amazon \u00B7 Checking", when: "-$412.89 \u00B7 Nov\u00A04" },
      { id: "amazon", source: "Amazon", text: "Queen Mattress, 10 Inch Medium Firm Memory Foam, Bed in a Box", when: "Nov\u00A03" },
    ],
    sources: [source("ynab", "YNAB"), source("amazon", "Amazon")],
    tab: "Money",
    who: "Sam asked ChatGPT",
  },
  {
    ask: "Which apartment did I pick, and why?",
    key: "memory",
    message: "In June you and ChatGPT picked Riverbend, for the in-unit laundry.",
    rows: [
      { id: "gmail", source: "Gmail", text: "Your lease for Riverbend", when: "Jun\u00A018" },
      { id: "chatgpt", source: "ChatGPT", text: "Comparing two Portland apartments", when: "Jun\u00A014" },
    ],
    sources: [source("chatgpt", "ChatGPT"), source("gmail", "Gmail")],
    tab: "Memory",
    who: "Sam asked Claude",
  },
  {
    ask: "What did my year look like?",
    key: "year",
    message: "You had 412 chats with ChatGPT, watched 73 films and sent 640 messages to your group chats. The weeks you asked ChatGPT most were the weeks you watched least.",
    sources: [source("chatgpt", "ChatGPT"), source("jellyfin", "Jellyfin"), source("groupme", "GroupMe")],
    stats: [
      { figure: "412", source: source("chatgpt", "ChatGPT"), unit: "chats" },
      { figure: "73", source: source("jellyfin", "Jellyfin"), unit: "films" },
      { figure: "640", source: source("groupme", "GroupMe"), unit: "messages" },
    ],
    tab: "Your year",
    who: "Sam asked Claude",
  },
  {
    ask: "Has everyone paid me for October?",
    key: "work",
    message: "Two of October\u2019s three invoices are paid. Henderson\u2019s $2,400 has not arrived; you sent it on the 14th.",
    rows: [
      { id: "gmail", source: "Gmail", text: "Invoice 1042, Henderson & Co., $2,400", when: "Oct 14" },
      { id: "ynab", source: "YNAB", text: "Brightline Studio +$1,800", when: "Oct 22" },
    ],
    sources: [source("gmail", "Gmail"), source("ynab", "YNAB")],
    tab: "Work",
    who: "Sam asked ChatGPT",
  },
];

// The two earlier cards, kept word for word. They name data sources that are not offered yet, so no mark wakes for
// them. They reach the page only in a build with SITE_EARLY_CARDS set (for pictures), each with an "Early" tag.
export const EARLY_MOMENTS: readonly StageMoment[] = [
  {
    ask: "Why am I so tired lately?",
    early: { after: "play", flag: "sleep" },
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
    early: { after: "work", flag: "work" },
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
 * The cards in the rotation. `flag` is the build's SITE_EARLY_CARDS: a comma list of early cards ("sleep", "work"), each
 * joining after the card it names. With no flag the rotation is exactly DESIGN_MOMENTS. A word that names no early card
 * is an error, so a typo cannot quietly leave a card out of a picture.
 */
export function momentsWithEarly(flag: string | undefined): readonly StageMoment[] {
  const wanted = (flag ?? "").split(",").map((word) => word.trim()).filter(Boolean);
  const unknown = wanted.filter((word) => !EARLY_MOMENTS.some((moment) => moment.early?.flag === word));
  if (unknown.length > 0) throw new Error(`SITE_EARLY_CARDS: no early card named ${unknown.join(", ")}`);
  return DESIGN_MOMENTS.flatMap((moment) => [moment, ...EARLY_MOMENTS.filter((early) => early.early?.after === moment.key && wanted.includes(early.early.flag))]);
}
