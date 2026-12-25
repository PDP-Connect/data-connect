// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type SourceHold, sourceHold } from "../../lib/source-hold.ts";
import type { RunRecord } from "../../runtime/scheduler-domain-types.ts";

/** The hold the real rule reads from the records a scheduler without a store completed, oldest first. */
export function holdOfRecords(records: readonly RunRecord[]): SourceHold {
  const runs = records
    .filter((record) => record.status !== "skipped")
    .reverse()
    .map((record) => ({
      askedPerson: false,
      askedUnanswered: false,
      completedAt: record.completedAt,
      connectorError: record.connectorError ?? null,
      continuation: null,
      endedBy: null,
      failureReason: record.failureReason ?? null,
      knownGaps: (record.knownGaps ?? []) as readonly Record<string, unknown>[],
      recoveryOnly: false,
      runId: record.runId ?? null,
      startedAt: record.startedAt,
      status: record.status,
      terminalReason: record.terminalReason ?? null,
    }));
  return sourceHold(runs, null, Date.now());
}

/** A source that waits for its person, whatever its runs say. */
export const WAITS_FOR_PERSON: SourceHold = { crashes: 0, reason: "asked", runId: null, start: "person" };
