// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What to do with the rest of a request body after an early answer.
 *
 * A server that answers and hangs up while the sender is still sending often
 * costs the sender the answer: the next write fails first. One that reads on to
 * the end gives anybody its bandwidth and time. So a little is read and dropped,
 * and the connection stays open for a moment: a sender that listens has its
 * answer, and then the connection ends. (nginx calls this a lingering close.)
 */

export const DROPPED_BODY_MAX_BYTES = 1024 * 1024;
export const DROPPED_BODY_MAX_MS = 2000;

/**
 * Drops at most `DROPPED_BODY_MAX_BYTES` of what `next` gives, and resolves when the
 * body is over (`next` gives null or fails) or `DROPPED_BODY_MAX_MS` have passed.
 */
export async function dropUnreadBody(next: () => Promise<{ readonly byteLength: number } | null>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, DROPPED_BODY_MAX_MS, null);
    timer.unref();
  });
  try {
    for (let dropped = 0; dropped < DROPPED_BODY_MAX_BYTES; ) {
      const piece = await Promise.race([next(), late]);
      if (piece === null) {
        return;
      }
      dropped += piece.byteLength;
    }
    await late;
  } catch {
    // The sender went away.
  } finally {
    clearTimeout(timer);
  }
}
