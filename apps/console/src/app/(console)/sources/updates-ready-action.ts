// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorUpdateResult } from "../lib/connector-install-contract.ts";

export async function runUpdatesSequentially(
  targets: readonly { connectorId: string; connectorKey: string; targetDigest?: string }[],
  update: (connectorId: string, digest?: string) => Promise<ConnectorUpdateResult>
): Promise<Map<string, ConnectorUpdateResult>> {
  const results = new Map<string, ConnectorUpdateResult>();
  for (const { connectorId, connectorKey, targetDigest } of targets) {
    try {
      results.set(connectorKey, targetDigest === undefined ? await update(connectorId) : await update(connectorId, targetDigest));
    } catch {
      results.set(connectorKey, { ok: false, message: "", reason: "unknown" });
    }
  }
  return results;
}
