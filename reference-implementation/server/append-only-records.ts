// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A stream declared `append_only` holds events that never change (PDPP Core, "Re-emitted append-only records"). A
// record sent again under a key that is already stored never replaces the stored one: the same data is a retry, and
// different data is a conflict that the sender is told about. Deletion is not affected.

import { isDeepStrictEqual } from "node:util";
import { canonicalConnectorKey } from "./connector-key.ts";

/**
 * Streams that a released connector version declared `append_only` although their records change: an edited message, a
 * corrected balance. A person may still run such a version, and keeping the first copy would lose the change. A
 * corrected version declares `mutable_state` and never reaches this list. A stream that is not here is taken at its
 * word. Add nothing: a new connector declares its streams correctly (PDP-Connect/data-connectors#904).
 */
const RELEASED_WITH_WRONG_SEMANTICS: Readonly<Record<string, readonly string[]>> = {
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

export function isAppendOnlyStream(stream: { readonly semantics?: unknown } | null | undefined): boolean {
  return stream?.semantics === "append_only";
}

/** Whether a stored record of this stream stays as it is when the source sends a changed copy. */
export function keepsFirstCopy(connectorId: string, streamName: string, declaredAppendOnly: boolean): boolean {
  if (!declaredAppendOnly) return false;
  const key = canonicalConnectorKey(connectorId)?.replaceAll("_", "-") ?? "";
  return !(Object.hasOwn(RELEASED_WITH_WRONG_SEMANTICS, key) && RELEASED_WITH_WRONG_SEMANTICS[key]?.includes(streamName));
}

/** Two stored record texts hold the same data as JSON values: member order and number spelling do not matter. */
export function sameRecordData(left: string | null, right: string | null): boolean {
  return left === right || isDeepStrictEqual(JSON.parse(left ?? "null"), JSON.parse(right ?? "null"));
}
