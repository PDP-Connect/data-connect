// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the picture on screen is really live. The connection status only says the stream was opened; a stream
 * that has frozen, or a phone that has lost its network, must show a not-live state within a few seconds and go
 * back to live by itself once the picture moves again. A frozen stream sends no event, so the Live dot waits for
 * the next frame with one timeout and asks this module whether the frames have gone quiet.
 */
export const FROZEN_AFTER_MS = 4000;

export function framesGoneQuiet({
  lastFrameAtMs,
  nowMs,
}: {
  lastFrameAtMs: number;
  nowMs: number;
}): { quiet: true } | { quiet: false; recheckInMs: number } {
  const sinceFrameMs = nowMs - lastFrameAtMs;
  return sinceFrameMs >= FROZEN_AFTER_MS ? { quiet: true } : { quiet: false, recheckInMs: FROZEN_AFTER_MS - sinceFrameMs };
}

/** Input reaches the remote page only while the stream says live and the picture is moving. */
export function remoteInputAllowed({ pictureIsLive, streamDisplay }: { pictureIsLive: boolean; streamDisplay: "connecting" | "live" | "trouble" }): boolean {
  return streamDisplay === "live" && pictureIsLive;
}
