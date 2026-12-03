// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one map from a stored value (a status, a mode, a kind of actor) to the
 * capitalised label a person reads. The technical pages show the label, with
 * the stored value beside it as a labelled code. A value with no entry has no
 * label: `enumLabel` returns `null`. `enumReading` turns that into what a page
 * shows: the label, or for a value with no label the one shared sentence
 * (`UNKNOWN_VALUE_SENTENCE`) with the value beside it as a labelled code, never
 * an invented meaning.
 */
export const UNKNOWN_VALUE_SENTENCE = "DataConnect doesn't have a name for this value yet.";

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
  attention: "Needs you",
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
});

export function enumLabel(value: unknown): string | null {
  const key = typeof value === "boolean" ? String(value) : typeof value === "string" ? value.trim() : "";
  return key && Object.hasOwn(ENUM_LABELS, key) ? ENUM_LABELS[key]! : null;
}

/** What a page shows for a stored value: the label, or the shared unknown sentence plus the value as a code. */
export function enumReading(value: unknown): { code: string | null; text: string } {
  const label = enumLabel(value);
  if (label !== null) {
    return { code: null, text: label };
  }
  const code = typeof value === "string" ? value.trim() : "";
  return code ? { code, text: UNKNOWN_VALUE_SENTENCE } : { code: null, text: "Not recorded" };
}
