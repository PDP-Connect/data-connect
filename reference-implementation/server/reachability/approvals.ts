// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type UnsupportedReason = "reach_unknown" | "provider_properties_unsupported";

export class ReachabilityError extends Error {
  readonly code: string;
  readonly reason: UnsupportedReason | null;
  /**
   * The route a failed start allocated and still owes a close for. The operation
   * journal records its exact handle, the same way it records a library error's partial route.
   */
  readonly route?: import("@tnunamak/gozar").RouteView;
  /** For `host_home_unusable`: the sentence for the owner: which folder, and what to do. */
  readonly homeProblem?: string;
  constructor(code: string, route?: import("@tnunamak/gozar").RouteView, cause?: unknown, reason: UnsupportedReason | null = null) {
    super(code, cause === undefined ? undefined : { cause });
    this.code = code;
    this.reason = reason;
    if (route) this.route = route;
  }
}

/** Only a fresh library snapshot can name the authority 0.5.12 actually digests. */
export function hasOperationalScope(scope: { operationalScope?: unknown } | null | undefined): boolean {
  return typeof scope?.operationalScope === "string" && scope.operationalScope.trim().length > 0;
}
