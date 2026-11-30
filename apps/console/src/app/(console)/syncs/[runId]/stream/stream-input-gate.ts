// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * While the picture is not live, nothing a person does may reach the remote browser: a key or a tap sent to a
 * frozen picture lands on a page the person cannot see. Every input to the remote page ends in one method of the
 * n.eko control object (keys, buttons, touches, scroll, paste), so one gate over those methods covers the on-screen
 * keyboard, the typed-text path, touch, the mouse and the clipboard paste. The caller sets the gate from the same
 * state the Live dot shows; the gate has no timer and no state beyond the one flag.
 */
const REMOTE_INPUT_METHODS = [
  "buttonDown",
  "buttonPress",
  "buttonUp",
  "copy",
  "cut",
  "keyDown",
  "keyPress",
  "keyUp",
  "move",
  "paste",
  "scroll",
  "selectAll",
  "touchBegin",
  "touchEnd",
  "touchUpdate",
] as const;

type ControlMethods = Partial<Record<(typeof REMOTE_INPUT_METHODS)[number], (...args: never[]) => unknown>>;

export function createRemoteInputGate() {
  let blocked = false;
  return {
    isBlocked: () => blocked,
    setBlocked(next: boolean) {
      blocked = next;
    },
    /** Wraps the control methods in place; the returned function puts the originals back. */
    install(control: ControlMethods): () => void {
      const originals = new Map<string, (...args: never[]) => unknown>();
      for (const name of REMOTE_INPUT_METHODS) {
        const original = control[name];
        if (typeof original !== "function") {
          continue;
        }
        originals.set(name, original);
        control[name] = function gated(this: unknown, ...args: never[]) {
          return blocked ? undefined : original.apply(this, args);
        };
      }
      return () => {
        for (const [name, original] of originals) {
          (control as Record<string, unknown>)[name] = original;
        }
      };
    },
  };
}
