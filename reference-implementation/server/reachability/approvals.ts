// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { Approval as RouteApproval, Candidate as RouteCandidate, Action as SetupAction } from "@tnunamak/gozar";

type SetupApproval = import("@tnunamak/gozar").RunSetupActionRequest["approval"];

export type UnsupportedReason = "reach_unknown" | "provider_properties_unsupported";

export class ReachabilityError extends Error {
  readonly code: string;
  readonly reason: UnsupportedReason | null;
  /**
   * The route a failed start allocated and still owes a close for. The operation
   * journal records its exact handle, the same way it records a library error's partial route.
   */
  readonly route?: import("@tnunamak/gozar").RouteView;
  /** For `host_path_too_long`: the folder, its length, the longest allowed, and the setting that changes it. */
  readonly socketPath?: { folder: string; bytes: number; limit: number; change: string };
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

// These checks reject wrong-kind input before invoking the library. Gozar must
// independently enforce the same binding across its controller boundary.
export function requireSetupApproval(action: SetupAction, input: unknown): SetupApproval {
  const approval = input as Partial<SetupApproval> | null;
  if (!approval || approval.kind !== "setup") {
    throw new ReachabilityError("consent_kind_mismatch");
  }
  if (!action.consent?.facts || action.consent.disclosures === undefined || action.consent.disclosures === null) {
    throw new ReachabilityError("consent_details_unavailable");
  }
  if (
    action.consent.scope.kind !== "setup" ||
    !hasOperationalScope(action.consent.scope) ||
    action.consent.scope.actionId !== action.id ||
    action.consent.scope.actionDigest !== action.digest ||
    action.consent.scope.disclosureRevision !== action.disclosure.revision
  ) {
    throw new ReachabilityError("consent_changed");
  }
  if (
    approval.digest !== action.digest ||
    approval.disclosureRevision !== action.disclosure.revision ||
    approval.consentFactsDigest !== action.consent.consentFactsDigest
  ) {
    throw new ReachabilityError("consent_changed");
  }
  return {
    consentFactsDigest: approval.consentFactsDigest,
    digest: approval.digest,
    disclosureRevision: approval.disclosureRevision,
    kind: "setup",
  };
}

export function requireRouteApproval(candidate: RouteCandidate, input: unknown): RouteApproval {
  const approval = input as Partial<RouteApproval> | null;
  if (!approval || approval.kind !== "route") {
    throw new ReachabilityError("consent_kind_mismatch");
  }
  if (
    !candidate.consent ||
    !candidate.consent.facts ||
    !candidate.consent.disclosures ||
    candidate.consent.scope.kind !== "route" ||
    candidate.consent.consentFactsDigest !== candidate.consentFactsDigest
  ) {
    throw new ReachabilityError("consent_details_unavailable");
  }
  if (
    !hasOperationalScope(candidate.consent.scope) ||
    !candidate.candidateToken ||
    approval.candidateToken !== candidate.candidateToken ||
    approval.disclosureRevision !== candidate.disclosure.revision ||
    approval.consentFactsDigest !== candidate.consentFactsDigest
  ) {
    throw new ReachabilityError("consent_changed");
  }
  return {
    candidateToken: approval.candidateToken,
    consentFactsDigest: approval.consentFactsDigest,
    disclosureRevision: approval.disclosureRevision,
    kind: "route",
  };
}
