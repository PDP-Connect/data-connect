// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { UNKNOWN_VALUE_SENTENCE } from "../lib/enum-labels.ts";

/**
 * Trace kind → human "Type" label.
 *
 * `trace.kinds` holds raw `event_type`-shaped strings (`disclosure.served`,
 * `grant.issued`, `token.issued`, …). Nowhere on the Audit list did a row say
 * what KIND of thing it represents in plain terms — a reader had to guess
 * from those raw values. This maps the first kind on a trace to a short,
 * human label, same spirit as `traceEndorseStatus` turning a raw status into
 * an `Endorse` chip.
 *
 * A kind with no entry below has no human label yet. It reads with the shared
 * unknown sentence and the page prints the kind beside it as a labelled code,
 * so an unmapped kind stays visible as a coverage gap and no label is guessed.
 * A trace with no kind at all reads "Unclassified".
 */
const TRACE_KIND_LABELS: Record<string, string> = {
  "cimd.transport_failure": "Transport error",
  "client.deleted": "App removed",
  "client.metadata_changed": "App details updated",
  "consent.approved": "Access approved",
  "consent.denied": "Access denied",
  "disclosure.served": "Data read",
  "grant.issued": "Access granted",
  "grant.revoke_rejected": "Revoke rejected",
  "grant.revoked": "Access revoked",
  "grant_package.issued": "Access granted",
  "grant_package.revoke_partial": "Access partially revoked",
  "grant_package.revoked": "Access revoked",
  "mutation.completed": "Data write",
  "mutation.rejected": "Data write rejected",
  "mutation.requested": "Data write",
  "pdpp.subscription.verify": "Device login",
  "query.received": "Data read",
  "query.rejected": "Data read rejected",
  "request.rejected": "Request rejected",
  "request.submitted": "App connection",
  "token.issued": "Credential issued",
  "token.revoked": "Credential revoked",
};


function firstKindOf(kinds: string[] | null | undefined): string | undefined {
  return (kinds ?? []).map((k) => (typeof k === "string" ? k.trim() : "")).find(Boolean);
}

/** The label for the first kind. A kind with no entry reads the shared unknown sentence; the page prints the kind beside it as a labelled code. */
export function traceKindLabel(kinds: string[] | null | undefined): string {
  const firstKind = firstKindOf(kinds);
  if (!firstKind) {
    return "Unclassified";
  }
  return (Object.hasOwn(TRACE_KIND_LABELS, firstKind) ? TRACE_KIND_LABELS[firstKind] : undefined) ?? UNKNOWN_VALUE_SENTENCE;
}
