// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The timestamp used for both browsing order and the date shown on the row. */
export interface RecordPlacement {
  at: string;
  kind: "event" | "added" | "saved";
}

export function recordPlacement(at: string | null, hasEventTime: boolean, fallback: "added" | "saved" = "added"): RecordPlacement | null {
  return at ? { at, kind: hasEventTime ? "event" : fallback } : null;
}
