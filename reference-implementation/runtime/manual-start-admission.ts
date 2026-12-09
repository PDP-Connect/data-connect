// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server's one answer to "would a manual start be admitted for this connection now?".
 *
 * It is not a second rule. The controller computes it by running the same preconditions
 * `runNow` runs before it starts anything (`validateRunNowPreconditions`), in inspect mode, and
 * turns the refusal `runNow` would throw into this shape. A reader that needs to know whether
 * "Sync now" can work reads this and nothing else; the stop that ended the last run (its
 * recovery hint, its retry words) is a suggestion about what to do, never a refusal.
 */
export type ManualStartAdmission =
  | { readonly admitted: true }
  | {
      readonly admitted: false;
      /** The `ControllerError` code `runNow` would throw: `provider_pressure_cooldown`, `run_already_active`, `connector_not_installed`, ... */
      readonly reason: string;
      /** When the refusal ends, if the controller knows (a provider-pressure cooldown names its next eligible time). */
      readonly until: string | null;
    };

export const MANUAL_START_ADMITTED: ManualStartAdmission = { admitted: true };

/** The refusal `runNow` would throw, in the shape the summary carries. */
export function manualStartRefusal(reason: string, until: string | null | undefined): ManualStartAdmission {
  return { admitted: false, reason, until: until ?? null };
}
