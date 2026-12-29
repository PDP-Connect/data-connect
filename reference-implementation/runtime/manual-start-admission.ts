// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server's one answer to "would a manual start be admitted for this connection now?".
 *
 * `decideManualStart` is the one place that picks the refusal. `runNow` calls it after each fact it reads
 * (so it throws exactly what it threw before), and the controller's batch answer calls it with the same
 * facts read for many connections at once. A reader that needs to know whether "Sync now" can work reads
 * the answer and nothing else; the stop that ended the last run (its recovery hint, its retry words) is a
 * suggestion about what to do, never a refusal.
 */
export type ManualStartAdmission =
  | { readonly admitted: true }
  | {
      readonly admitted: false;
      /** The `ControllerError` code `runNow` throws: `provider_pressure_cooldown`, `run_already_active` or `connector_not_installed`. */
      readonly reason: string;
      /** When the refusal ends, if the controller knows (a provider-pressure cooldown names its next eligible time). */
      readonly until: string | null;
    };

export const MANUAL_START_ADMITTED: ManualStartAdmission = { admitted: true };

export const PROVIDER_PRESSURE_COOLDOWN_REFUSAL = "provider_pressure_cooldown";
export const RUN_ALREADY_ACTIVE_REFUSAL = "run_already_active";
export const CONNECTOR_NOT_INSTALLED_REFUSAL = "connector_not_installed";
export const CONNECTOR_INSTALL_INVALID_REFUSAL = "connector_install_invalid";
/** The codes the saved-key read refuses a start with: no key is saved, the service refused it, or it was withdrawn. */
export const SAVED_KEY_REFUSALS: ReadonlySet<string> = new Set(["credential_not_found", "credential_rejected", "credential_revoked"]);

/**
 * The facts `runNow` reads, each present only once it is known. A fact not yet known cannot refuse, which is
 * how `runNow` stops at the first refusal without reading the rest.
 */
export interface ManualStartFacts {
  /** The connection is cooling off after provider pressure; `until` is when its next try is eligible. */
  readonly cooldown?: { readonly until: string | null } | null;
  /** The code the implementation step refuses with (an install whose bytes no longer verify, a source that is invalid, an uninstalled connector). */
  readonly implementationRefusal?: string | null;
  /** A run for this connection is live (in memory or stored, and not already finished). */
  readonly activeRun?: boolean;
  /** A runnable implementation resolves for the connector. */
  readonly runnable?: boolean;
  /** The code the run's saved-key read refuses with (`SAVED_KEY_REFUSALS`). */
  readonly savedKeyRefusal?: string | null;
}

/** The first refusal, in the order `runNow` checks: provider-pressure cooldown, an implementation that cannot be used, an active run, no implementation, a saved key that cannot be used. */
export function decideManualStart(facts: ManualStartFacts): ManualStartAdmission {
  if (facts.cooldown) {
    return { admitted: false, reason: PROVIDER_PRESSURE_COOLDOWN_REFUSAL, until: facts.cooldown.until };
  }
  if (facts.implementationRefusal) {
    return { admitted: false, reason: facts.implementationRefusal, until: null };
  }
  if (facts.activeRun === true) {
    return { admitted: false, reason: RUN_ALREADY_ACTIVE_REFUSAL, until: null };
  }
  if (facts.runnable === false) {
    return { admitted: false, reason: CONNECTOR_NOT_INSTALLED_REFUSAL, until: null };
  }
  if (facts.savedKeyRefusal) {
    return { admitted: false, reason: facts.savedKeyRefusal, until: null };
  }
  return MANUAL_START_ADMITTED;
}
