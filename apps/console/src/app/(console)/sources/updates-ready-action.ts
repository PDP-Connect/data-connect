// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorUpdateResult } from "../lib/connector-install-contract.ts";

/** Each target carries the release it was shown as `digest`: an update never installs a release the person did not see. */
export async function runUpdatesSequentially(
  targets: readonly { connectorId: string; connectorKey: string; digest: string }[],
  update: (connectorId: string, digest: string) => Promise<ConnectorUpdateResult>
): Promise<Map<string, ConnectorUpdateResult>> {
  const results = new Map<string, ConnectorUpdateResult>();
  for (const { connectorId, connectorKey, digest } of targets) {
    try {
      results.set(connectorKey, await update(connectorId, digest));
    } catch {
      results.set(connectorKey, { ok: false, message: "", reason: "unknown" });
    }
  }
  return results;
}
