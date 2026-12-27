// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { NEEDS_YOU } from "@pdpp/display/standing-words";

/**
 * The one map from a stored value (a status, a mode, a kind of actor) to the
 * capitalised label a person reads. The technical pages show the label, with
 * the stored value beside it as a labelled code. A value with no entry has no
 * label: `enumLabel` returns `null` and the page shows the code alone, never an
 * invented sentence.
 */
const ENUM_LABELS: Readonly<Record<string, string>> = Object.freeze({
  // Status of a run, a trace or an event
  succeeded: "Succeeded",
  failed: "Failed",
  rejected: "Rejected",
  started: "Started",
  completed: "Completed",
  cancelled: "Cancelled",
  running: "Running",
  pending: "Pending",
  in_progress: "In progress",
  // How a device's check-in reads
  blocked: "Blocked",
  healthy: "Healthy",
  retrying: "Trying again",
  stale: "Out of date",
  starting: "Starting",
  stopped: "Stopped",
  unknown: "Unknown",
  run_ended_without_records: "The last run stopped before it read anything new",
  saved_place_refused: "The server, or a proxy in front of it, refused a message that was too large",
  // Schedule mode
  automatic: "Automatic",
  manual: "Manual",
  paused: "Paused",
  // Where a setting came from
  absent: "Not set",
  present: "Set",
  redacted: "Hidden",
  // Yes or no
  true: "Yes",
  false: "No",
  // How loudly a health line speaks
  calm: "Nothing to do",
  advisory: "Worth a look",
  attention: NEEDS_YOU,
  // Who did something
  authorization_server: "DataConnect sign-in and access",
  client: "An app",
  device_enrollment: "A computer being set up",
  owner: "A signed-in person",
  owner_session: "A signed-in person",
  provider_callback: "A service sign-in",
  reference: "DataConnect",
  runtime: "DataConnect",
  subject: "The person the data is about",
  // Where an address can be reached from (a way's declared reach)
  internet: "The internet",
  tailnet: "Your own devices",
  lan: "Your Wi-Fi",
  "this-device": "This computer",
  // What kind of connection an address is (a way's declared transport)
  http: "A web address",
  https: "An encrypted web address",
  tcp: "A network address",
  tls: "An encrypted network connection",
  // Whether a way can run, and what it needs first
  available: "Available",
  "detect-only": "Seen, not offered",
  unsupported: "Not supported",
  ready: "Ready",
  "action-required": "Needs a step",
  missing: "Missing",
  denied: "Not allowed",
  // Whether a turned-off address is confirmed gone
  none: "Nothing to clean up",
  unconfirmed: "Not confirmed",
  confirmed: "Confirmed",
});

export function enumLabel(value: unknown): string | null {
  const key = typeof value === "boolean" ? String(value) : typeof value === "string" ? value.trim() : "";
  return key && Object.hasOwn(ENUM_LABELS, key) ? ENUM_LABELS[key]! : null;
}

/**
 * What a page shows for a stored value: its label, or for a value with no label
 * only the value as `code`, with empty `text`. The page prints `code` after the
 * text as "Code: x" in the code font, once; it writes no sentence about the missing name.
 * No value at all reads "Not recorded". `declared-value-names.test.ts` fails when a
 * value the dependency declares has no label.
 */
export function enumReading(value: unknown): { code: string | null; text: string } {
  const label = enumLabel(value);
  if (label !== null) {
    return { code: null, text: label };
  }
  const code = typeof value === "string" ? value.trim() : "";
  return code ? { code, text: "" } : { code: null, text: "Not recorded" };
}

/**
 * The value's name as one plain string, for a badge or a tag: its label, "Not recorded" for no value, or null for a
 * value with no label. It never returns the code, so a caller cannot show a raw value as if it were a name: it
 * picks its own neutral words (`OTHER_STATUS`) and shows the code once beside them with `UnknownValueCode`.
 */
export function enumText(value: unknown): string | null {
  return enumReading(value).text || null;
}

/** The neutral badge for a status that has no label yet. The code is shown beside it, once. */
export const OTHER_STATUS = "Other status";
