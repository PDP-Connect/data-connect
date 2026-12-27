// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const ANOTHER_RUN_NOTE =
  "Another run of this source is still at work, so this one did nothing.";

/** Said wherever a run stopped at the per-run limit, whether or not anything still waits to be sent. */
export const MORE_HISTORY_NOTE =
  "More history is still to come: this run stopped at the most it reads at one time. The next run continues from there.";

/** What `run --sample` says about the run it made. */
export function sampleRunNote({
  recordsSeen,
  sampleLimit,
  anotherRunActive,
  skippedScanForBacklog,
  stoppedAtRunLimit,
}: {
  recordsSeen: number;
  sampleLimit: number;
  anotherRunActive: boolean;
  skippedScanForBacklog: boolean;
  stoppedAtRunLimit: boolean;
}): string {
  if (recordsSeen >= sampleLimit) {
    return `Sample stopped after ${recordsSeen} record(s) (limit ${sampleLimit}). These records are durably queued but this is NOT a complete collection — the connector was stopped before finishing its scan, so no coverage checkpoint was recorded. Run \`run\` (without --sample) to collect the full source, or \`recover --apply\` to drain what was already queued.`;
  }
  if (anotherRunActive) {
    return ANOTHER_RUN_NOTE;
  }
  if (skippedScanForBacklog) {
    return "Nothing was read because earlier work must be sent or cleared first.";
  }
  if (stoppedAtRunLimit) {
    return MORE_HISTORY_NOTE;
  }
  return `The connector finished on its own after ${recordsSeen} record(s), under the ${sampleLimit} sample limit — this was a complete pass, not a truncated one.`;
}
