// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { RefConnectorSummary } from "./ref-client.ts";
import { resolveSyncCause } from "./sync-cause.ts";

/**
 * The last sync could not run because of the connector (it needs a newer DataConnect, or its declaration is faulty),
 * so a newer version of that connector may fix it. The source page then says an update may fix it, and offers the
 * update only if one is really available: it reads that from the same catalog read the update section uses
 * (`sources/[connector]/source-update-view-model.ts`), so this holds no fact about updates itself.
 */
export function updateMayFixLastSync(source: RefConnectorSummary): boolean {
  const run = source.last_run;
  if (!run || run.status !== "failed") {
    return false;
  }
  return resolveSyncCause({ reason: run.failure_reason ?? run.terminal_reason, connector_error: run.connector_error }, "").stop?.updateMayFix === true;
}
