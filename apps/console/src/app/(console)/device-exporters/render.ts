// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type FreshnessState = "fresh" | "stale" | "never";

const MINUTE_MS = 60 * 1000;
const MAX_HEARTBEAT_AGE_MS = 30 * 24 * 60 * MINUTE_MS;

export function classifyHeartbeatFreshness(lastHeartbeatAt: string | null | undefined, stale: boolean, now = Date.now()): FreshnessState {
  if (!lastHeartbeatAt) {
    return "never";
  }
  const heartbeatTime = Date.parse(lastHeartbeatAt);
  return stale || !Number.isFinite(heartbeatTime) || now - heartbeatTime > MAX_HEARTBEAT_AGE_MS
    ? "stale"
    : "fresh";
}
