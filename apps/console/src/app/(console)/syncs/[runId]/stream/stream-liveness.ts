// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the picture on screen is really live. The connection status only says the stream was opened; a stream
 * that has frozen, or a phone that has lost its network, must show a not-live state within a few seconds and go
 * back to live by itself once the picture moves again. `pulse` is a counter that rises while the video plays.
 */
export const FROZEN_AFTER_MS = 4000;

export interface LivenessState {
  lastPulse: number | null;
  lastPulseAtMs: number | null;
}

export function createLiveness(): LivenessState {
  return { lastPulse: null, lastPulseAtMs: null };
}

export function observeLiveness(
  state: LivenessState,
  { atMs, online, pulse }: { atMs: number; online: boolean; pulse: number | null }
): { live: boolean; state: LivenessState } {
  if (pulse === null) {
    return { live: true, state };
  }
  const moved = state.lastPulse === null || pulse !== state.lastPulse;
  const next: LivenessState = moved ? { lastPulse: pulse, lastPulseAtMs: atMs } : state;
  const sinceMovedMs = atMs - (next.lastPulseAtMs ?? atMs);
  return { live: online && sinceMovedMs < FROZEN_AFTER_MS, state: next };
}
