// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed tables: one entry per member of each console state type. A new member
 * with no entry does not compile (`satisfies Record<…>`). An entry is the
 * scenes that show the member, or `{ none: why }` when no scene reaches it;
 * `scenes states` reports those as gaps (exit 1). Type-checked and tested by
 * apps/console/src/app/(console)/scene-coverage.test.ts.
 */

import type { FirstSyncOutcome } from "../../apps/console/src/app/(console)/connect/status/[connectionId]/first-sync-outcome.ts"
import type { SourceStatusRow } from "../../apps/console/src/app/(console)/lib/source-status-words.ts"
import type { SceneId } from "./scenes/index.ts"

type Entry = readonly SceneId[] | { readonly none: string }

export const coverage = {
  FirstSyncOutcome: {
    empty: ["first-sync-empty"],
    failed: ["first-sync-failed"],
    "needs-you": ["first-sync-needs-you"],
    partial: ["first-sync-partial-after-security-check"],
    paused: ["first-sync-paused"],
    revoked: ["first-sync-revoked"],
    running: ["first-sync-running"],
    worked: ["first-sync-worked"],
  } satisfies Record<FirstSyncOutcome["kind"], Entry>,
  SourceStatusRow: {
    1: { none: "Archived: needs a historical-archive source; no owner or runtime path makes one on a fresh server" },
    2: { none: "Never connected: a failed first sync lands in row 13 instead (see FOUND.md); setup_failed visibility not reached" },
    3: ["row-3-disconnected"],
    4: ["row-4-not-installed"],
    5: { none: "First sync without yield counts: the runtime always records counts for a scene run" },
    6: ["row-6-first-sync-zero"],
    7: { none: "Verified empty: needs trusted-empty collection facts; a DONE coverage claim was ignored (no run_coverage_version offered)" },
    8: ["row-8-waiting-for-code"],
    9: ["row-9-setup-in-progress"],
    10: ["row-10-paused"],
    11: ["row-11-syncing"],
    12: { none: "Scheduler back-off: a failed scheduled run lands in row 13; back-off needs a failure the scheduler retries" },
    13: ["row-13-count-mismatch", "row-13-first-sync-503", "row-13-key-rejected"],
    14: { none: "Missing optional data: needs a measured (non-grey) verdict; scene runs stay unmeasured (row 21)" },
    15: { none: "Some records stuck: needs pending detail gaps (DETAIL_COVERAGE lanes); not built yet" },
    16: ["row-16-some-did-not-come", "row-16-idle-ten-days"],
    17: { none: "Refresh due: ten idle days gave row 16, not 17 (see FOUND.md)" },
    18: { none: "Imported: needs a manual upload source; the upload path is not in the scene format yet" },
    19: { none: "Up to date: needs a measured Healthy verdict; scene runs stay unmeasured (row 21)" },
    20: { none: "Synced (measured): needs a measured Healthy verdict; scene runs stay unmeasured (row 21)" },
    21: ["row-21-not-compared"],
    22: { none: "Not synced yet: an active source with no success; not reached" },
    23: { none: "Status not available (no owner state): the server always sends owner_state" },
    24: { none: "Status not available (final fallback): no server answer reaches it" },
  } satisfies Record<SourceStatusRow, Entry>,
} as const
