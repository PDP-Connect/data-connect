// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RecordPlacement } from "@pdpp/display";
import { formatReadDate, readStoredTime, type PersonZone } from "@pdpp/display/date-words";

export { pickSemanticTimestamp, type SemanticTimestamp } from "./semantic-timestamp.ts";

/** Copy dates are never inferred by comparing them to happened dates: both may be the same instant. */
export function recordCopyTimestamp({ displayAt, displayIsSemantic, eventAt, placement, preview }: {
  displayAt: string;
  displayIsSemantic?: boolean | undefined;
  eventAt?: string | undefined;
  placement?: RecordPlacement | null | undefined;
  preview?: { eventAt?: string | undefined } | undefined;
}): string | undefined {
  if (placement !== undefined) return placement && placement.kind !== "event" ? placement.at : undefined;
  return displayIsSemantic === false && !eventAt && !preview?.eventAt ? displayAt : undefined;
}

/** A copy's day in the reader's zone, or its clock alone if the row is already under a day heading. */
export function formatAddedDate(value: string, zone: PersonZone, language: string, now: number, clockLabel?: string | null): string {
  const read = readStoredTime(value);
  if (read.kind === "unreadable") return "";
  const label = clockLabel === undefined ? formatReadDate(read, zone, language, now) : clockLabel;
  return label ? `added ${label}` : "";
}
