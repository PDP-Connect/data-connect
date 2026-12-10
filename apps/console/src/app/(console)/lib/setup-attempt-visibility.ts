// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isSetupFailedSource, isSetupInProgressSource } from "@pdpp/display";
import type { RefConnectorSummary } from "./ref-client.ts";
import { sourceRecordCount } from "./source-record-count.ts";

/** Setup state does not prove an attempt can continue; require evidence of data or sign-in. */
export function setupAttemptVisibility(source: RefConnectorSummary, observedAt?: number): "ordinary" | "hide" | "show" {
  if (isSetupFailedSource(source)) return "hide";
  if (!isSetupInProgressSource(source)) return "ordinary";
  // A stream that has not reported leaves the total unconfirmed, not empty: any amount held still shows data exists.
  const total = sourceRecordCount(source);
  const hasRecords = (total.count ?? total.countHint ?? 0) > 0;
  const signedIn = source.connection_health.conditions?.some((condition) =>
    condition.type === "CredentialsValid" && condition.status === "true" && condition.current !== false &&
    (!condition.expires_at || Date.parse(condition.expires_at) > (observedAt ?? Date.now()))
  ) ?? false;
  return hasRecords || signedIn ? "show" : "hide";
}
