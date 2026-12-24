// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Why this file exists: connector versions that people already run say that some of their records never change, although
// they do. Taken at their word, DataConnect would refuse every later edit of a message.
// When it goes: when no supported installation runs a version from before PDP-Connect/data-connectors#904
// (PDP-Connect/data-connect#2032).
//
// Data only. The table names no version limit, because every version released before #904 is wrong. The stream's own
// declaration is the limit: a corrected version declares `mutable_state` and is never looked up here.

/**
 * Streams that a released connector version declared `append_only` although their records change: an edited message, a
 * corrected balance. A stream that is not here is taken at its word. Add nothing: a new connector declares its
 * streams correctly.
 */
export const RELEASED_WITH_WRONG_SEMANTICS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["messages"],
  "anthropic-live": ["messages"],
  "apple-health": ["records", "workouts"],
  "apple-photos": ["photos"],
  chase: ["balances", "transactions"],
  chatgpt: ["messages"],
  "claude-code": ["attachments", "messages"],
  codex: ["function_calls", "messages"],
  facebook: ["comments", "reactions"],
  github: ["contributions", "events", "user_stats"],
  gmail: ["attachments", "message_bodies"],
  "google-maps": ["timeline_points", "timeline_segments"],
  "google-messages": ["messages"],
  "google-takeout": ["location_history", "photos", "search_history", "youtube_watch_history"],
  groupme: ["attachments", "direct_chat_messages"],
  imessage: ["attachments"],
  instinct: ["chat_events"],
  muse: ["activities", "messages"],
  "netflix-export": ["viewing_activity"],
  perplexity: ["messages"],
  signal: ["attachments"],
  slack: ["channel_stats"],
  spotify: ["recently_played"],
  tiktok: ["favorites", "likes"],
  "twitter-archive": ["direct_messages", "tweets"],
  usaa: ["account_stats", "credit_card_billing_stats"],
  whatsapp: ["attachments"],
  "whatsapp-web": ["messages"],
  ynab: ["account_stats"],
};
