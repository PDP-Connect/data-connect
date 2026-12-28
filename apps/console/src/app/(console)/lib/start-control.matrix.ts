// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Every state a data source that can act may be in, for the source page's and the list's tests of its start control. */

import type { RefConnectorSummary } from "./ref-client.ts";

const RESOLVERS = [
  "blocked_maintainer",
  "collecting",
  "healthy",
  "needs_owner",
  "not_measured",
  "owner_paused",
  "refresh_due",
  "retired",
  "setup_in_progress",
  "system_degraded",
] as const;
const ADMISSIONS = {
  admitted: { admitted: true },
  refused: { admitted: false, reason: "invented_refusal", until: null },
  unknown: null,
} as const;
/** The verdict codes of a source that is fine, has items missing, or has records it could not save. */
const CODES = ["healthy", "missing_data", "records_stuck"] as const;
const DONE = "2026-11-24T08:00:00.000Z";

export const RETRY_ITEMS_LABEL = "Retry the missing items";
/** The words of every control that starts a sync. */
export const START_LABELS: ReadonlySet<string> = new Set(["Sync now", "Try again", RETRY_ITEMS_LABEL]);

export interface StartCase {
  readonly name: string;
  readonly admitted: boolean;
  /** A finished sync offers no "Try again", but for the older items that ran out of tries, which it always did. */
  readonly addsNoRetry: boolean;
  readonly source: RefConnectorSummary;
}

export function startCases(base: RefConnectorSummary): StartCase[] {
  const cases: StartCase[] = [];
  for (const resolver of RESOLVERS) {
    for (const [admission, manualStart] of Object.entries(ADMISSIONS)) {
      for (const retry of ["exhausted", "pending"] as const) {
        for (const run of ["finished", "failed", "none"] as const) {
          for (const code of CODES) {
            const lastRun = run === "none" ? null : {
              event_count: 1,
              failure_reason: null,
              finished_at: DONE,
              first_at: DONE,
              last_at: DONE,
              run_id: "run-invented",
              started_at: DONE,
              status: run === "finished" ? "succeeded" : "failed",
            };
            cases.push({
              admitted: admission === "admitted",
              name: `${resolver}, ${admission}, retry ${retry}, newest run ${run}, ${code}`,
              addsNoRetry: run === "finished" && retry === "pending",
              source: {
                ...base,
                archive: null,
                collection_report: base.collection_report?.map((entry) => ({ ...entry, detail_gap_retry: retry })),
                last_run: lastRun,
                last_successful_run: run === "finished" ? lastRun : null,
                local_device_progress: null,
                manual_start: manualStart,
                next_action: null,
                owner_state: { evidence_as_of: DONE, owner_of_state: "system", posture: "observed", resolver },
                rendered_verdict: base.rendered_verdict && {
                  ...base.rendered_verdict,
                  pill: { code, label: "Missing data", tone: "amber" },
                  required_actions: [{
                    affects: ["messages"],
                    audience: "owner",
                    cta: RETRY_ITEMS_LABEL,
                    kind: "retry_gap",
                    satisfied_when: { kind: "gap_recovered" },
                    terminal: false,
                    urgency: "soon",
                  }],
                },
                revoked_at: null,
                schedule: null,
                source_kind: "account",
                source_visibility: "visible",
                status: "active",
              } as unknown as RefConnectorSummary,
            });
          }
        }
      }
    }
  }
  return cases;
}
