// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorUpdateResult } from "../lib/connector-install-contract.ts";

export async function runUpdatesSequentially(
  targets: readonly { connectorId: string; connectorKey: string }[],
  update: (connectorId: string) => Promise<ConnectorUpdateResult>
): Promise<Map<string, ConnectorUpdateResult>> {
  const results = new Map<string, ConnectorUpdateResult>();
  for (const { connectorId, connectorKey } of targets) {
    try {
      results.set(connectorKey, await update(connectorId));
    } catch {
      results.set(connectorKey, { ok: false, message: "", reason: "unknown" });
    }
  }
  return results;
}
