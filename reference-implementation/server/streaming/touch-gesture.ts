// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Turns the raw touches of a phone into what the remote page understands.
 *
 * Chromium makes no click from a touch sent over its debugging protocol, so a tap must be a mouse click. It also refuses
 * a touch that moves without having started, so a swipe must be a touch from its first point on. Which of the two a
 * finger means is known only after it moved, was lifted, or stayed down. Until then nothing is sent:
 *
 * - lifted at once: a click
 * - moved: a touch, which scrolls the page or drags in it
 * - held still: a mouse button that stays down until the finger is lifted ("press and hold", or drag after a hold)
 */

type PointerAction = "pointercancel" | "pointerdown" | "pointermove" | "pointerup";

export type TouchPointer = Readonly<Record<string, unknown>> & {
  readonly action: PointerAction;
  readonly pointerId?: number;
  readonly x: number;
  readonly y: number;
};

interface WaitingMove {
  event: TouchPointer;
  readonly result: Promise<void>;
}

interface TouchGesturesOptions {
  readonly clearTimer?: (timer: unknown) => void;
  /** Sends one pointer event to the remote page. */
  readonly send: (event: Record<string, unknown>) => Promise<void>;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
}

/** How far a finger may wobble and still tap. The viewer uses the same distance. */
const TAP_DISTANCE_PX = 8;
const HOLD_MS = 500;
/** Outside every page: a button that is released here clicks nothing. */
const OFF_PAGE = { x: -1, y: -1 };

export function createTouchGestures({
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  send,
  setTimer = (run, ms) => setTimeout(run, ms),
}: TouchGesturesOptions): { handle: (event: TouchPointer) => Promise<void>; stop: () => void } {
  let finger: { mode: "mouse" | "touch" | "undecided"; readonly start: TouchPointer; timer: unknown } | null = null;
  let queue: Promise<void> = Promise.resolve();
  /** The move at the end of the queue that has not started yet. A newer one of the same finger takes its place. */
  let waitingMove: WaitingMove | null = null;
  /** Fingers that were let go because another came down. Their own lift is still to come and means nothing. */
  const letGoFingers = new Set<number | undefined>();
  /** A lift that arrived before its press. */
  let earlyLift: TouchPointer | null = null;

  // Inputs arrive as separate requests. One at a time, or a move could overtake the touch that it belongs to.
  function inOrder(work: () => Promise<void>): Promise<void> {
    waitingMove = null;
    const result = queue.then(work);
    queue = result.catch(() => {
      /* The caller of `handle` gets the error. The next input goes on. */
    });
    return result;
  }

  const asMouse = (event: TouchPointer, action: PointerAction) =>
    send({
      ...event,
      action,
      button: 0,
      buttons: action === "pointerup" ? 0 : 1,
      clickCount: typeof event.clickCount === "number" && event.clickCount > 0 ? event.clickCount : 1,
      pointerType: "mouse",
    });

  const distance = (a: TouchPointer, b: TouchPointer) => Math.hypot(a.x - b.x, a.y - b.y);

  async function click(event: TouchPointer): Promise<void> {
    await asMouse(event, "pointerdown");
    await asMouse(event, "pointerup");
  }

  /** The page answers a move only after it has handled it, so a fast finger would run ahead of the page for seconds. */
  function moveInOrder(event: TouchPointer): Promise<void> {
    if (waitingMove !== null && waitingMove.event.pointerId === event.pointerId) {
      waitingMove.event = event;
      return waitingMove.result;
    }
    const slot = { event };
    const result = inOrder((): Promise<void> => {
      if (waitingMove === waiting) {
        waitingMove = null;
      }
      return move(slot.event);
    });
    const waiting: WaitingMove = Object.assign(slot, { result });
    waitingMove = waiting;
    return result;
  }

  function forget(): void {
    if (finger) {
      clearTimer(finger.timer);
    }
    finger = null;
  }

  async function letGo(event: TouchPointer): Promise<void> {
    const mode = finger?.mode;
    forget();
    if (mode === "touch") {
      await send({ ...event, action: "pointercancel" });
    } else if (mode === "mouse") {
      await asMouse({ ...event, ...OFF_PAGE }, "pointermove");
      await asMouse({ ...event, ...OFF_PAGE }, "pointerup");
    }
  }

  async function press(event: TouchPointer): Promise<void> {
    if (finger) {
      // A second finger, or a lift that never arrived.
      letGoFingers.add(finger.start.pointerId);
      await letGo(finger.start);
    }
    letGoFingers.delete(event.pointerId);
    const lifted = earlyLift;
    earlyLift = null;
    if (lifted && lifted.pointerId === event.pointerId && distance(lifted, event) < TAP_DISTANCE_PX) {
      await click(event);
      return;
    }
    const pressed = { mode: "undecided" as "mouse" | "touch" | "undecided", start: event, timer: undefined as unknown };
    pressed.timer = setTimer(() => {
      inOrder(async () => {
        if (finger === pressed && pressed.mode === "undecided") {
          pressed.mode = "mouse";
          await asMouse(event, "pointerdown");
        }
      }).catch(() => {
        /* The page is gone. The next input says so. */
      });
    }, HOLD_MS);
    finger = pressed;
  }

  async function move(event: TouchPointer): Promise<void> {
    if (!finger || finger.start.pointerId !== event.pointerId) {
      return;
    }
    if (finger.mode === "mouse") {
      await asMouse(event, "pointermove");
      return;
    }
    if (finger.mode === "undecided") {
      const { start } = finger;
      if (distance(event, start) < TAP_DISTANCE_PX) {
        return;
      }
      clearTimer(finger.timer);
      finger.mode = "touch";
      await send({ ...start });
    }
    await send({ ...event });
  }

  async function lift(event: TouchPointer): Promise<void> {
    if (!finger || finger.start.pointerId !== event.pointerId) {
      if (!letGoFingers.delete(event.pointerId)) {
        earlyLift = event;
      }
      return;
    }
    const { mode, start } = finger;
    forget();
    if (mode === "touch") {
      await send({ ...event });
      return;
    }
    if (mode === "undecided") {
      await click({ ...event, x: start.x, y: start.y });
      return;
    }
    await asMouse(event, "pointerup");
  }

  return {
    handle: (event) => {
      if (event.action === "pointermove") {
        return moveInOrder(event);
      }
      return inOrder(() => {
        switch (event.action) {
          case "pointerdown":
            return press(event);
          case "pointerup":
            return lift(event);
          default:
            return finger?.start.pointerId === event.pointerId ? letGo(event) : Promise.resolve();
        }
      });
    },
    stop: forget,
  };
}
