// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorReadiness, ConnectorReadinessReason } from "./connector-readiness-contract.ts";

export interface BrowserConnectSupport {
  /** The connector uses the browser-session flow. A bound connector keeps the routes for repair. */
  readonly browserBound: boolean;
  /** The server says the owner can add an account now. */
  readonly canAddAccount: boolean;
  /** The server's reason when it says an account cannot be added; null when it can, or when there is no verdict. */
  readonly blockedReason: ConnectorReadinessReason | null;
}

/**
 * Pure mapping from the server's verdict. The verdict decides both fields.
 *
 * Stopgap for mixed versions only: a server that predates the readiness
 * endpoint (an older server next to a newer console) returns no verdict. That
 * server applies its own rule when the enrollment route is called, so the
 * console defers to it and keeps the routes reachable (and the add action
 * open) for every connector. No connector key list is consulted. Remove this
 * branch once no supported server predates the endpoint.
 */
export function browserConnectSupportFromReadiness(
  connectorId: string,
  readiness: ConnectorReadiness | null,
  serverPredatesReadiness = false
): BrowserConnectSupport {
  const deferToOlderServer = serverPredatesReadiness;
  return {
    browserBound: readiness ? readiness.browserBound : deferToOlderServer,
    canAddAccount: readiness ? readiness.action === "connect" : deferToOlderServer,
    blockedReason: readiness && readiness.action !== "connect" ? readiness.reason : null,
  };
}
