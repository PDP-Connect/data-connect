// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether the picture on screen is really live. The connection status only says the stream was opened; a stream
 * that has frozen, or a phone that has lost its network, must show a not-live state within a few seconds and go
 * back to live by itself once the picture moves again. A frozen stream sends no event, so the Live dot waits for
 * the next frame with one timeout and asks this module whether the frames have gone quiet.
 */
export const FROZEN_AFTER_MS = 4000;

/** A callback belongs to one mounted media epoch, even if it fires after cancellation. */
export function createPictureFrameEpoch(setLive: (live: boolean) => void) {
  let epoch = 0;
  return {
    close: () => setLive(false),
    reset() {
      epoch += 1;
      setLive(false);
      const current = epoch;
      return (signal: "frame" | "stopped") => {
        if (epoch === current) {
          setLive(signal === "frame");
          return true;
        }
        return false;
      };
    },
  };
}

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

export function pictureIsStalled(
  { streamIsLive, quiet, unsupported }: { streamIsLive: boolean; quiet: boolean; unsupported: boolean }
): boolean {
  return streamIsLive && (quiet || unsupported);
}

/** Input reaches the remote page only while the stream says live and the picture is moving. */
export function remoteInputAllowed({ pictureIsLive, streamDisplay }: { pictureIsLive: boolean; streamDisplay: "connecting" | "live" | "trouble" }): boolean {
  return streamDisplay === "live" && pictureIsLive;
}
